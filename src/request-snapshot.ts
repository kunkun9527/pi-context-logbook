// Pi's public events expose either a transcript or a provider-specific payload,
// not the model and effective stream options together. The Pi 1.7 SDK hands
// that tuple to the same ModelRuntime used by the registry and CacheWarmer.
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Context, Message, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateTextTokens, isNumbered, renderEntry } from "./history.ts";

type Stream = ExtensionContext["modelRegistry"]["streamSimple"];
type Runtime = { streamSimple: Stream };

export interface RequestSnapshot {
  model: Model<Api>;
  context: Context;
  options: ModelsSimpleStreamOptions;
  time: number;
  session: string;
  prefix: string[];
  anchor?: number;
}

function entryHash(entry: SessionEntry): string {
  return createHash("sha256").update(JSON.stringify(entry)).digest("base64");
}

export const sameModel = (a: Model<Api> | undefined, b: Model<Api>) => a?.provider === b.provider && a.id === b.id;

export function captureRequests() {
  let pending: { ctx: ExtensionContext; session: string; anchor?: number } | undefined;
  let latest: RequestSnapshot | undefined;
  let generation = 0;
  let uninstall: (() => void) | undefined;
  const clear = () => { pending = undefined; latest = undefined; generation++; };
  const close = () => { clear(); uninstall?.(); uninstall = undefined; };

  return {
    start(ctx: ExtensionContext) {
      close();
      // Deliberately instance-local and feature-detected. Older Pi and changed
      // runtime layouts keep using the existing transcript path.
      const runtime = (ctx.modelRegistry as unknown as { runtime?: Runtime }).runtime;
      const stream = runtime?.streamSimple;
      if (!runtime || typeof stream !== "function" || typeof ctx.modelRegistry.streamSimple !== "function" || typeof convertToLlm !== "function") return;
      const own = Object.getOwnPropertyDescriptor(runtime, "streamSimple");
      const wrapped: Stream = function (this: Runtime, model, context, options) {
        const candidate = pending;
        if (!candidate || options?.sessionId !== candidate.session || !options.onPayload ||
            options.disableContinuation || !sameModel(candidate.ctx.model, model)) {
          return stream.call(this, model, context, options);
        }
        pending = undefined;
        latest = undefined;
        const id = ++generation;
        const onPayload = options.onPayload;
        let snapshot: Omit<RequestSnapshot, "time"> | undefined;
        try {
          const { signal: _signal, ...rest } = options;
          // Keep callbacks as functions; copy all data options (not just the
          // currently known reasoning/cache fields).
          const copied = Object.fromEntries(Object.entries(rest).map(([k, v]) =>
            [k, typeof v === "function" ? v : structuredClone(v)])) as ModelsSimpleStreamOptions;
          snapshot = {
            model: structuredClone(model),
            context: structuredClone(context),
            options: copied,
            session: candidate.session,
            prefix: candidate.ctx.sessionManager.getBranch().map(entryHash),
            anchor: candidate.anchor,
          };
        } catch { /* exotic context/options must not prevent a main request */ }
        return stream.call(this, model, context, {
          ...options,
          onPayload: async (payload, resolved) => {
            const result = await onPayload(payload, resolved);
            if (snapshot && generation === id && sameModel(resolved, model)) {
              latest = { ...snapshot, time: Date.now() };
              snapshot = undefined;
            }
            return result;
          },
        });
      };
      try {
        Object.defineProperty(runtime, "streamSimple", { value: wrapped, writable: true, configurable: true });
        uninstall = () => {
          if (runtime.streamSimple !== wrapped) return;
          if (own) Object.defineProperty(runtime, "streamSimple", own);
          else Reflect.deleteProperty(runtime, "streamSimple");
        };
      } catch { /* Pi does not expose a replaceable runtime on this version */ }
    },
    mark(ctx: ExtensionContext, anchor?: number) {
      if (!uninstall) return;
      pending = { ctx, session: ctx.sessionManager.getSessionId(), anchor };
      // No older snapshot should be reused for a request that is being rewritten.
      latest = undefined;
      generation++;
    },
    clear,
    close,
    latest: () => latest,
  };
}

function entryMessage(entry: SessionEntry): Message | undefined {
  let message: AgentMessage;
  if (entry.type === "message") message = entry.message;
  else if (entry.type === "custom_message") message = { role: "custom", customType: entry.customType, display: entry.display, content: entry.content, timestamp: Date.parse(entry.timestamp) };
  else if (entry.type === "branch_summary") message = { role: "branchSummary", summary: entry.summary, fromId: entry.fromId, timestamp: Date.parse(entry.timestamp) };
  else return;
  return convertToLlm([message])[0];
}

function messageKey(message: Message): string {
  // Identity of source material, not of incidental assistant usage/details. Our
  // outbound view can drop whole signed thinking blocks from finished turns.
  const content = message.role === "assistant" ? message.content.filter((p) => p.type !== "thinking") : message.content;
  return JSON.stringify([message.role, message.timestamp, content, message.role === "toolResult" ? message.toolCallId : null]);
}

export function prepareReplay(snapshot: RequestSnapshot, model: Model<Api>, session: string, branch: SessionEntry[],
  entries: SessionEntry[], kept: SessionEntry[], seq: Map<string, number>, now = Date.now()) {
  const { options, context, prefix } = snapshot;
  const age = now - snapshot.time;
  if (!sameModel(snapshot.model, model) || snapshot.session !== session || age < 0 ||
      age > (options.cacheRetention === "long" ? 55 : 4) * 60_000 ||
      options.cacheRetention === "none" || snapshot.model.api === "mistral-conversations" ||
      prefix.length > branch.length || !prefix.every((hash, i) => hash === entryHash(branch[i]!))) return;
  const appended = branch.slice(prefix.length);
  if (appended.some((e) => e.type === "compaction" || e.type === "branch_summary")) return;
  const suffix = appended.flatMap((e) => entryMessage(e) ?? []);
  // The SDK applies the user's blockImages policy after convertToLlm. Do not
  // guess that policy or let appended raw images bypass it.
  if (suffix.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image"))) return;
  const messages = [...context.messages, ...suffix];
  const positions = new Map<string, number>();
  for (const [i, message] of messages.entries()) {
    if (message.role === "system") continue;
    const key = messageKey(message);
    positions.set(key, positions.has(key) ? -1 : i + 1);
  }
  const rows = [];
  let previous = 0;
  for (const e of [...entries, ...kept]) {
    if (!isNumbered(e)) continue;
    const message = entryMessage(e);
    // An explicitly out-of-context !! command is omitted by both paths.
    if (!message && e.type === "message" && e.message.role === "bashExecution" && e.message.excludeFromContext) continue;
    // System entries (Pi's opening system message, tool changes) are not transcript
    // material on either path and are not located among the positions above.
    if (message?.role === "system") continue;
    const n = seq.get(e.id);
    const position = message ? positions.get(messageKey(message)) : undefined;
    if (n === undefined || position === undefined || position <= previous) return;
    previous = position;
    const [header, ...body] = renderEntry(e, n, { tool: 44, args: 24, thinking: 0, text: 44 }).split("\n");
    const role = header?.match(/^\[#\d+ ([^\]]+)\]/)?.[1] ?? message!.role;
    rows.push(`#${n} @${position} ${role} ${JSON.stringify(Array.from(body.join(" ").replace(/\s+/g, " ")).slice(0, 36).join(""))}`);
  }
  return { context: { ...context, messages }, table: rows.join("\n") };
}

export function fitsReplay(model: Model<Api>, context: Context, options: ModelsSimpleStreamOptions, instruction: string, defaultOutput: number): boolean {
  // Model-specific tokenization lives at the provider. Count serialized tools
  // and messages with Pi-logbook's CJK-aware estimate and leave packing margin.
  const output = Math.min(options.maxTokens ?? model.maxTokens ?? defaultOutput, model.maxTokens || Infinity);
  return model.contextWindow > 0 && output > 0 &&
    estimateTextTokens(JSON.stringify(context)) + estimateTextTokens(instruction) + output + 1024 <= model.contextWindow * 0.9;
}
