// Loop guard: break loops of identical tool calls. Ported from
// billion-context-pi-lean (src/tool-guardrails.ts, repetition guard, issue #308).
// At WARN consecutive identical calls (same tool, same arguments) a warning is
// appended to the result; at ABORT the call is refused with terminate (the model
// keeps the refusal text; Pi ends the run only if every call in the batch
// terminates and no message is queued); if the model keeps repeating anyway, the
// run is aborted. A different call, a new user message, or a branch switch resets the count. Calls made by other
// tools (codemode scripts, parentToolCallId set) are not counted: scripts may
// legitimately repeat a call, e.g. polling. Runs only while the extension's compaction switch is on; loopGuard turns it off alone.
import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const WARN = 3;
export const ABORT = 5;

/** JSON with sorted keys, so argument order does not matter. */
export function canonical(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

export type Action = "none" | "warn" | "abort";

export class Tracker {
  private last: string | undefined;
  count = 0;
  note(toolName: string, input: unknown): Action {
    const fp = createHash("sha1").update(`${toolName}\u0000${canonical(input ?? {})}`).digest("hex");
    this.count = fp === this.last ? this.count + 1 : 1;
    this.last = fp;
    return this.count >= ABORT ? "abort" : this.count >= WARN ? "warn" : "none";
  }
  reset(): void {
    this.last = undefined;
    this.count = 0;
  }
}

const warnText = (tool: string, n: number) =>
  `\n\n[loop-guard: you have issued ${n} CONSECUTIVE identical \`${tool}\` calls (same tool, same arguments). Re-running the exact same call will not produce a new result. STOP issuing this identical call: change your approach, change the arguments, or stop and report to the user.]`;

const abortText = (tool: string, n: number) =>
  `[loop-guard: BLOCKED. You issued ${n} consecutive identical \`${tool}\` calls (same arguments). This call was refused and NOT executed. Stop repeating it: use different arguments, a different tool, or stop and report to the user.]`;

/** `isOn` is read on every call, so switching it in the settings panel takes effect at once.
 *  Returns a reset; call it when the switch changes, so the streak starts from zero
 *  (even with no call in between) and a pending warning is dropped. */
export function registerLoopGuard(pi: ExtensionAPI, isOn: () => boolean): () => void {
  const tracker = new Tracker();
  const pendingWarn = new Map<string, number>();

  pi.on("tool_call", async (event, ctx) => {
    if (event.parentToolCallId) return;
    if (!isOn()) return;
    const action = tracker.note(event.toolName, event.input);
    if (action === "abort") {
      const reason = abortText(event.toolName, tracker.count);
      // Abort only when the model ignored an earlier block: an aborted signal makes
      // Pi record "Operation aborted" instead of the reason.
      if (tracker.count > ABORT) {
        tracker.reset();
        try {
          ctx.abort();
        } catch {
          // best effort; the block below already refuses the call
        }
      } else if (ctx.hasUI) ctx.ui.notify(reason, "warning");
      return { block: true, reason, terminate: true };
    }
    if (action === "warn") pendingWarn.set(event.toolCallId, tracker.count);
  });

  pi.on("tool_result", async (event) => {
    const n = pendingWarn.get(event.toolCallId);
    if (n === undefined) return;
    pendingWarn.delete(event.toolCallId);
    return { content: [...event.content, { type: "text" as const, text: warnText(event.toolName, n) }] };
  });

  pi.on("input", async (event) => {
    if (event.source !== "extension") tracker.reset();
  });
  const resetAll = () => {
    tracker.reset();
    pendingWarn.clear();
  };
  pi.on("session_start", async () => resetAll());
  pi.on("session_tree", async () => resetAll());
  return resetAll;
}
