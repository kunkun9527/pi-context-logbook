// Pi's public events expose either a transcript or a provider-specific payload,
// not the model and effective stream options together. The Pi 1.7 SDK hands
// that tuple to the same ModelRuntime used by the registry and CacheWarmer.
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, type Api, type Context, type Message, type Model, type ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import * as piSession from "@earendil-works/pi-coding-agent";
import { convertToLlm, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateTextTokens, isNumbered, renderEntry } from "./history.ts";

type Stream = ExtensionContext["modelRegistry"]["streamSimple"];
type Runtime = { streamSimple: Stream };

export const CAPTURE_REJECT_REASONS = [
  "not-captured",
  "cache-retention-none",
  "unsupported-api",
  "model-mismatch",
  "outbound-image",
  "raw-image-in-scope",
  "clone-error",
  "payload-shape",
] as const;
export type CaptureRejectReason = typeof CAPTURE_REJECT_REASONS[number];

export const REPLAY_REJECT_REASONS = [
  "overflow",
  "no-snapshot",
  "snapshot:not-captured",
  "snapshot:cache-retention-none",
  "snapshot:unsupported-api",
  "snapshot:model-mismatch",
  "snapshot:outbound-image",
  "snapshot:raw-image-in-scope",
  "snapshot:clone-error",
  "snapshot:payload-shape",
  "no-stream-simple",
  "not-current",
  "model-mismatch",
  "session-mismatch",
  "expired",
  "cache-retention-none",
  "unsupported-api",
  "prefix-mismatch",
  "appended-structural",
  "appended-image",
  "source-map-missing",
  "source-map-ambiguous",
  "source-map-order",
  "window-fit",
  "payload-drift",
  "live-drift",
] as const;
export type ReplayRejectReason = typeof REPLAY_REJECT_REASONS[number];

export interface PreparedReplay {
  context: Context;
  table: string;
  tailHash: string;
}

export type PrepareReplayResult =
  | { ok: true; replay: PreparedReplay }
  | { ok: false; reason: ReplayRejectReason };

export interface RequestSnapshot {
  model: Model<Api>;
  context: Context;
  options: ModelsSimpleStreamOptions;
  time: number;
  session: string;
  prefix: string[];
  anchor?: number;
  /** Invalidated by a new request, changed settings or session teardown. */
  isCurrent?: () => boolean;
  /** Validate the final, provider-specific body before a replay can be sent. */
  matchesPayload?: (payload: unknown) => boolean;
}

function entryHash(entry: SessionEntry): string {
  return createHash("sha256").update(JSON.stringify(entry)).digest("base64");
}

export function sameModel(a: Model<Api> | undefined, b: Model<Api>): boolean {
  return !!a && a.provider === b.provider && a.id === b.id && a.api === b.api && a.baseUrl === b.baseUrl &&
    a.contextWindow === b.contextWindow && a.maxTokens === b.maxTokens && a.reasoning === b.reasoning;
}

// Preserve order: Pi can encode tool declarations in *any* system message.
// The message bodies are already covered by the branch receipt below; do not
// re-serialize the entire conversation for this structural check.
function shape(model: Model<Api>, context: Context, o: ModelsSimpleStreamOptions, host: unknown): string {
  const system: unknown[] = [];
  context.messages.forEach((m, i) => { if (m.role === "system") system.push([i, m]); });
  return createHash("sha256").update(JSON.stringify([host, context.systemPrompt, context.tools, system,
    model.compat, model.thinkingLevelMap, model.promptCache, model.samplingParams, model.samplingParamsByThinkingLevel,
    o.sessionId, o.cacheRetention, o.reasoning, o.thinkingBudgets, o.toolChoice, o.samplingParams, o.temperature,
    o.transport, o.maxTokens])).digest("base64");
}

/** Cache breakpoints are not prompt content. Anthropic-style adapters mark the
 * last message, which is no longer last once a note request appends to it, and
 * turn a string `content` into one text block to carry the marker. Neither
 * changes the cached prefix, so neither may count as drift. */
function withoutCacheMarkers(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    const items = value.map(v => withoutCacheMarkers(v));
    const only = items.length === 1 ? items[0] as Record<string, unknown> | undefined : undefined;
    if (key === "content" && only && Object.getPrototypeOf(only) === Object.prototype && only.type === "text" &&
        typeof only.text === "string" && Object.keys(only).length === 2) return only.text;
    return items;
  }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "cache_control")
    .map(([k, v]) => [k, withoutCacheMarkers(v, k)]));
}

/** Provider bodies use one of these ordered conversation arrays. Compare all
 * non-transport fields and only the old conversation prefix, not the note's
 * appended transcript/instruction. Ambiguous or opaque bodies cannot replay. */
function effectiveShape(payload: unknown, prefix?: number) {
  if (!payload || Object.getPrototypeOf(payload) !== Object.prototype) return;
  const body = payload as Record<string, unknown>;
  const keys = ["messages", "input", "contents"].filter(k => Array.isArray(body[k]));
  if (keys.length !== 1) return;
  const key = keys[0]!;
  const messages = body[key] as unknown[];
  if (body.previous_response_id != null || !messages.length || (prefix !== undefined && messages.length <= prefix)) return;
  const stable = { ...body, [key]: messages.slice(0, prefix ?? messages.length) };
  // These output limits are chosen independently for the note, after the
  // context window fit check. Everything else is part of the receipt.
  delete stable.max_tokens;
  delete stable.max_completion_tokens;
  delete stable.max_output_tokens;
  if (stable.generationConfig && Object.getPrototypeOf(stable.generationConfig) === Object.prototype) {
    const { maxOutputTokens: _, ...generationConfig } = stable.generationConfig as Record<string, unknown>;
    stable.generationConfig = generationConfig;
  }
  return { size: messages.length, hash: createHash("sha256").update(JSON.stringify(withoutCacheMarkers(stable))).digest("base64") };
}

export function captureRequests(live?: () => unknown, imagePolicy?: () => unknown) {
  let pending: { ctx: ExtensionContext; session: string; anchor?: number } | undefined;
  let latest: RequestSnapshot | undefined;
  let lastReject: CaptureRejectReason = "not-captured";
  let generation = 0;
  let uninstall: (() => void) | undefined;
  const clear = () => { pending = undefined; latest = undefined; lastReject = "not-captured"; generation++; };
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
        if (!candidate || options?.sessionId !== candidate.session || !options.onPayload || options.disableContinuation) {
          return stream.call(this, model, context, options);
        }
        pending = undefined;
        latest = undefined;
        lastReject = "not-captured";
        const id = ++generation;
        // Consume the mark but skip even the branch read and structuredClone.
        if (options.cacheRetention === "none") {
          lastReject = "cache-retention-none";
          return stream.call(this, model, context, options);
        }
        if (model.api === "mistral-conversations") {
          lastReject = "unsupported-api";
          return stream.call(this, model, context, options);
        }
        if (!sameModel(candidate.ctx.model, model)) {
          lastReject = "model-mismatch";
          return stream.call(this, model, context, options);
        }
        const onPayload = options.onPayload;
        let snapshot: Omit<RequestSnapshot, "time"> | undefined;
        let bypass = false;
        try {
          const { signal: _signal, ...rest } = options;
          // Keep callbacks as functions; copy all data options (not just the
          // currently known reasoning/cache fields).
          const copied = Object.fromEntries(Object.entries(rest).map(([k, v]) =>
            [k, typeof v === "function" ? v : structuredClone(v)])) as ModelsSimpleStreamOptions;
          const host = () => [candidate.ctx.getSystemPrompt?.(), candidate.ctx.thinkingLevel, live?.(), imagePolicy?.()];
          const branch = candidate.ctx.sessionManager.getBranch();
          // Outbound transforms may hide images from still-live raw entries.
          // Ignore earlier history only if the SDK proves the compaction cut.
          const policy = imagePolicy?.();
          if (policy !== false && context.messages.some(hasImage)) {
            lastReject = "outbound-image";
            bypass = true;
          } else if (typeof policy !== "boolean" && rawImageInScope(branch)) {
            lastReject = "raw-image-in-scope";
            bypass = true;
          } else {
            const signature = shape(model, context, options, host());
            snapshot = {
              isCurrent: () => {
                try {
                  const active = candidate.ctx.model;
                  if (id !== generation || !latest || !active || !sameModel(active, latest.model) ||
                      !sameModel(model, latest.model) || candidate.ctx.sessionManager.getSessionId() !== candidate.session) return false;
                  const current = host();
                  return signature === shape(active, context, options, current) &&
                    signature === shape(latest.model, latest.context, latest.options, current);
                } catch { return false; } // A disposed host must not break transcript fallback.
              },
              model: structuredClone(model),
              context: structuredClone(context),
              options: copied,
              session: candidate.session,
              prefix: branch.map(entryHash),
              anchor: candidate.anchor,
            };
          }
        } catch { lastReject = "clone-error"; /* exotic context/options must not prevent a main request */ }
        if (bypass) return stream.call(this, model, context, options);
        return stream.call(this, model, context, {
          ...options,
          onPayload: async (payload, resolved) => {
            const result = await onPayload(payload, resolved);
            if (snapshot && generation === id && sameModel(resolved, snapshot.model)) {
              try {
                const receipt = effectiveShape(result === undefined ? payload : result);
                if (receipt) latest = { ...snapshot, time: Date.now(),
                  matchesPayload: body => effectiveShape(body, receipt.size)?.hash === receipt.hash };
                else lastReject = "payload-shape";
              } catch { lastReject = "payload-shape"; /* Unknown body: keep the main request, not a replay snapshot. */ }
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
      lastReject = "not-captured";
      generation++;
    },
    clear,
    close,
    latest: () => latest,
    rejectReason: () => lastReject,
  };
}

function hasImage(message: { content?: unknown }): boolean {
  return Array.isArray(message.content) && message.content.some(p => p?.type === "image");
}

/** Restrict the raw image check only to a proven SDK projection. */
function rawImageInScope(branch: SessionEntry[]): boolean {
  const image = (e: SessionEntry) => {
    const raw = e.type === "message" ? e.message : e.type === "custom_message" ? e :
      e.type === "context_edit" ? e.replacement : undefined;
    return raw != null && hasImage(raw as { content?: unknown });
  };
  let cut = branch.length - 1;
  while (cut >= 0 && branch[cut]!.type !== "compaction") cut--;
  const checkpoint = branch[cut];
  const getEntries = (piSession as { buildContextEntries?: (entries: SessionEntry[], leafId?: string) => SessionEntry[] }).buildContextEntries;
  if (checkpoint?.type !== "compaction" || typeof getEntries !== "function") return branch.some(image);
  const ids = new Set<string>();
  for (const [i, entry] of branch.entries()) {
    if (!entry.id || ids.has(entry.id) || entry.parentId !== (branch[i - 1]?.id ?? null)) return branch.some(image);
    ids.add(entry.id);
  }
  const first = branch.findIndex(e => e.id === checkpoint.firstKeptEntryId);
  if (first < 0 || first >= cut) return branch.some(image);
  // Scan the SDK's raw context entries, before context_edit or provider transforms.
  // Cross-check all retained sources; if a future SDK changes projection, fail closed.
  const expected = [checkpoint, ...branch.slice(first, cut).filter(e => !(e.type === "message" && e.message.role === "system")), ...branch.slice(cut + 1)];
  try {
    const projected = getEntries(branch, branch.at(-1)?.id);
    if (projected.length === expected.length && projected.every((e, i) => e === expected[i])) return projected.some(image);
  } catch { /* Unknown SDK projection. */ }
  return branch.some(image);
}

function entryMessage(entry: SessionEntry): Message | undefined {
  let message: AgentMessage;
  if (entry.type === "message") message = entry.message;
  else if (entry.type === "custom_message") message = { role: "custom", customType: entry.customType, display: entry.display, content: entry.content, timestamp: Date.parse(entry.timestamp) };
  else if (entry.type === "branch_summary") message = { role: "branchSummary", summary: entry.summary, fromId: entry.fromId, timestamp: Date.parse(entry.timestamp) };
  else return;
  return convertToLlm([message])[0];
}

function contentBlocks(message: Message): unknown[] | undefined {
  if (!Array.isArray(message.content)) return undefined;
  return message.role === "assistant" ? message.content.filter((p) => p.type !== "thinking") : message.content;
}

function messageKey(message: Message): string {
  // Identity of source material, not of incidental assistant usage/details. Our
  // outbound view can drop whole signed thinking blocks from finished turns.
  const content = message.role === "assistant" ? message.content.filter((p) => p.type !== "thinking") : message.content;
  return JSON.stringify([message.role, message.timestamp, content, message.role === "toolResult" ? message.toolCallId : null]);
}

function imageIdentityKey(message: Message): string {
  if (message.role === "toolResult") {
    return JSON.stringify([message.role, message.timestamp, message.toolCallId, message.toolName, Boolean(message.isError)]);
  }
  return JSON.stringify([message.role, message.timestamp, null, null, null]);
}

/** Match an outbound message whose only difference from the raw session entry
 *  is that image blocks were substituted in-place by text placeholders (e.g.
 *  an image-windowing extension) or omitted while all non-image blocks stayed
 *  byte-identical. Never matches text-only edits or mutated non-image blocks. */
function imageSubstitutedMatch(raw: Message, outbound: Message): boolean {
  if (!hasImage(raw) || raw.role !== outbound.role || raw.timestamp !== outbound.timestamp) return false;
  if (raw.role === "toolResult" && outbound.role === "toolResult") {
    if (raw.toolCallId !== outbound.toolCallId || raw.toolName !== outbound.toolName || Boolean(raw.isError) !== Boolean(outbound.isError)) {
      return false;
    }
  }
  const rawBlocks = contentBlocks(raw);
  const outBlocks = contentBlocks(outbound);
  if (!rawBlocks || !outBlocks) return false;
  // Case 1: in-place replacement of image blocks by text placeholders (same length & non-image indices).
  if (rawBlocks.length === outBlocks.length) {
    let aligned = true;
    for (let i = 0; i < rawBlocks.length; i++) {
      const r = rawBlocks[i] as { type?: unknown } | undefined;
      const o = outBlocks[i] as { type?: unknown; text?: unknown } | undefined;
      if (r?.type === "image") {
        if (!o || (o.type !== "image" && !(o.type === "text" && typeof o.text === "string"))) {
          aligned = false;
          break;
        }
      } else if (JSON.stringify(r) !== JSON.stringify(o)) {
        aligned = false;
        break;
      }
    }
    if (aligned) return true;
  }
  // Case 2: pure omission of image blocks while keeping every non-image block byte-identical.
  const nonImages = rawBlocks.filter((p) => (p as { type?: unknown } | undefined)?.type !== "image");
  return outBlocks.length === nonImages.length && JSON.stringify(outBlocks) === JSON.stringify(nonImages);
}

export function prepareReplayWithReason(snapshot: RequestSnapshot, model: Model<Api>, session: string, branch: SessionEntry[],
  entries: SessionEntry[], kept: SessionEntry[], seq: Map<string, number>, now = Date.now()): PrepareReplayResult {
  const { options, context, prefix } = snapshot;
  const age = now - snapshot.time;
  if (snapshot.isCurrent && !snapshot.isCurrent()) return { ok: false, reason: "not-current" };
  if (!sameModel(snapshot.model, model)) return { ok: false, reason: "model-mismatch" };
  if (snapshot.session !== session) return { ok: false, reason: "session-mismatch" };
  if (age < 0 || age > (options.cacheRetention === "long" ? 55 : 4) * 60_000) return { ok: false, reason: "expired" };
  if (options.cacheRetention === "none") return { ok: false, reason: "cache-retention-none" };
  if (snapshot.model.api === "mistral-conversations") return { ok: false, reason: "unsupported-api" };
  if (prefix.length > branch.length || !prefix.every((hash, i) => hash === entryHash(branch[i]!))) {
    return { ok: false, reason: "prefix-mismatch" };
  }
  const appended = branch.slice(prefix.length);
  if (appended.some((e) => e.type === "compaction" || e.type === "branch_summary" ||
      e.type === "model_change" || e.type === "thinking_level_change" || e.type === "context_edit" ||
      (e.type === "message" && e.message.role === "system"))) {
    return { ok: false, reason: "appended-structural" };
  }
  const suffix = appended.flatMap((e) => entryMessage(e) ?? []);
  // The SDK applies the user's blockImages policy after convertToLlm. Do not
  // guess that policy or let appended raw images bypass it.
  if (suffix.some(hasImage)) return { ok: false, reason: "appended-image" };
  const messages = [...context.messages, ...suffix];
  const positions = new Map<string, number>();
  const imageCandidates = new Map<string, { pos: number; message: Message } | "ambiguous">();
  for (const [i, message] of messages.entries()) {
    if (message.role === "system") continue;
    const key = messageKey(message);
    positions.set(key, positions.has(key) ? -1 : i + 1);
    const idKey = imageIdentityKey(message);
    imageCandidates.set(idKey, imageCandidates.has(idKey) ? "ambiguous" : { pos: i + 1, message });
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
    if (n === undefined || !message) return { ok: false, reason: "source-map-missing" };
    let position = positions.get(messageKey(message));
    if (position === -1) return { ok: false, reason: "source-map-ambiguous" };
    if (position === undefined && hasImage(message)) {
      const candidate = imageCandidates.get(imageIdentityKey(message));
      if (candidate === "ambiguous") return { ok: false, reason: "source-map-ambiguous" };
      if (candidate && imageSubstitutedMatch(message, candidate.message)) position = candidate.pos;
    }
    if (position === undefined) return { ok: false, reason: "source-map-missing" };
    if (position <= previous) return { ok: false, reason: "source-map-order" };
    previous = position;
    const [header, ...body] = renderEntry(e, n, { literalToolCut: true, tool: 44, args: 24, thinking: 0, text: 44 }).split("\n");
    const role = header?.match(/^\[#\d+ ([^\]]+)\]/)?.[1] ?? message.role;
    rows.push(`#${n} @${position} ${role} ${JSON.stringify(Array.from(body.join(" ").replace(/\s+/g, " ")).slice(0, 36).join(""))}`);
  }
  // The source map contains previews only. Bind appended entries too, so a
  // same-id edit outside the preview cannot slip through on a format retry.
  const tailHash = appended.length ? createHash("sha256").update(JSON.stringify(appended)).digest("hex") : "";
  return { ok: true, replay: { context: { ...context, messages }, table: rows.join("\n"), tailHash } };
}

export function prepareReplay(snapshot: RequestSnapshot, model: Model<Api>, session: string, branch: SessionEntry[],
  entries: SessionEntry[], kept: SessionEntry[], seq: Map<string, number>, now = Date.now()): PreparedReplay | undefined {
  const result = prepareReplayWithReason(snapshot, model, session, branch, entries, kept, seq, now);
  return result.ok ? result.replay : undefined;
}

const IMAGE_BLOCK_TOKENS = 1_600;

/** Estimate tokens of a serialized Pi Context without counting raw base64 image
 *  payload bytes as text tokens (which would inflate a single PNG by ~100x). */
function estimateContextTokens(context: Context): number {
  let images = 0;
  const serialized = JSON.stringify(context, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value) &&
        (value as { type?: unknown }).type === "image" && typeof (value as { data?: unknown }).data === "string") {
      images++;
      return { type: "image" };
    }
    return value;
  });
  return estimateTextTokens(serialized) + images * IMAGE_BLOCK_TOKENS;
}

/** Single fit and send decision for replay (extra instruction), transcript and merge.
 *  Pi's tokenizer is provider-specific; keep a packing margin on the serialized request. */
export function sendOptions(model: Model<Api>, context: Context, options: ModelsSimpleStreamOptions,
  instruction: string, defaultOutput: number): ModelsSimpleStreamOptions | undefined {
  const room = Math.floor(model.contextWindow * 0.9) - 1024 -
    estimateContextTokens(context) - estimateTextTokens(instruction);
  const limit = Math.floor(Math.min(room, defaultOutput, options.maxTokens ?? Infinity, model.maxTokens ?? Infinity));
  // Responses adapters round max_output_tokens up to 16 even when the room is smaller.
  const minimum = ["openai-responses", "azure-openai-responses", "openai-codex-responses"].includes(model.api) ? 16 : 1;
  if (!Number.isSafeInteger(limit) || limit < minimum || (instruction && limit < Math.min(defaultOutput, 1024))) return;

  const result = { ...options };
  let maxTokens = limit;
  if (options.reasoning) {
    const level = options.reasoning === "max" || options.reasoning === "xhigh" ? "high" : options.reasoning;
    const budget = options.thinkingBudgets?.[level];
    // Pi 1.7 streamSimple adds this budget to maxTokens for budget-based
    // Claude models, capping the sum at the physical (not our local) limit.
    const adaptive = model.compat && "forceAdaptiveThinking" in model.compat && model.compat.forceAdaptiveThinking;
    const adds = (model.api === "anthropic-messages" && !adaptive) || model.api === "bedrock-converse-stream";
    const requested = budget ?? (adds ? { minimal: 1024, low: 2048, medium: 8192, high: 16384 }[level] : undefined);
    if (requested !== undefined) {
      const thinking = Math.min(requested, limit - 1024);
      if (!Number.isSafeInteger(thinking) || thinking < (adds ? 1024 : 0)) return;
      // An explicit undefined would override the SDK's own default when it spreads the object.
      if (thinking !== requested || (budget === undefined && options.thinkingBudgets && level in options.thinkingBudgets)) {
        result.thinkingBudgets = { ...options.thinkingBudgets, [level]: thinking };
      }
      if (adds && limit !== model.maxTokens) maxTokens -= thinking;
    }
  }
  // OpenAI-compatible adapters merge sampling fields *after* named options.
  // Match the SDK's actual tier, e.g. an unsupported xhigh may resolve to high.
  const tier = clampThinkingLevel(model, options.reasoning ?? "off");
  const sampling = { ...model.samplingParams, ...model.samplingParamsByThinkingLevel?.[tier], ...options.samplingParams };
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (!(key in sampling)) continue;
    const n = sampling[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < minimum) return;
    if (n > maxTokens) result.samplingParams = { ...result.samplingParams, [key]: maxTokens };
  }
  // Preserve Anthropic replay's exact options when Pi 1.7 defaults already
  // mean the same thing (buildBaseOptions + retryProviderRequest).
  const unchanged = instruction && model.api === "anthropic-messages" && maxTokens === model.maxTokens;
  if (!unchanged || options.maxTokens !== undefined) result.maxTokens = maxTokens;
  if (!unchanged || options.maxRetries !== undefined) result.maxRetries = 0;
  return result;
}

export function fitsReplay(model: Model<Api>, context: Context, options: ModelsSimpleStreamOptions, instruction: string, defaultOutput: number): boolean {
  return sendOptions(model, context, options, instruction, defaultOutput) !== undefined;
}
