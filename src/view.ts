// Outbound view (Pi `context` event): split our compaction summary into
// separate text parts (header, segments, card) so the last segment can carry
// a cache breakpoint, and drop closed-turn thinking per the configured mode.
// Never touches the current turn (after the last user message): a tool loop
// must send its thinking back unchanged.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ThinkingMode } from "./config.ts";
import { latestState, summaryParts } from "./state.ts";

// The pre-rename package name, kept on purpose: existing sessions store it.
export const SUMMARY_CUSTOM_TYPE = "pi-context-budget";

// Fixed opening exchange placed before the summary. Some Claude proxies
// move the client system prompt to after the content of the FIRST user
// message and cache that message. With the summary first, every compaction
// changed that message, so the whole system prompt was re-sent uncached
// (measured: 11.4K of 55.4K cached vs 45.4K of 57.9K with this opening).
// The opening never changes, so the system prompt stays cached. ~20 tokens.
export const OPENING_USER = "(Earlier history of this session was compacted; the notes are in the next message.)";
export const OPENING_ASSISTANT = "OK.";

type Msg = AgentMessage & { role: string; content?: unknown; timestamp?: number };

export interface ViewResult {
  messages: AgentMessage[];
  replacedSummary: boolean;
  strippedThinking: number;
  droppedMessages: number;
}

export function buildView(messages: AgentMessage[], branch: SessionEntry[], thinking: ThinkingMode): ViewResult | undefined {
  const state = latestState(branch);
  let out = messages as Msg[];
  let replacedSummary = false;

  if (state?.details) {
    const i = out.findIndex((m) => m.role === "compactionSummary");
    if (i >= 0) {
      const timestamp = out[i]!.timestamp ?? 0;
      const opening = [
        { role: "user", content: [{ type: "text", text: OPENING_USER }], timestamp },
        {
          role: "assistant",
          content: [{ type: "text", text: OPENING_ASSISTANT }],
          api: "",
          provider: "",
          model: "",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp,
        },
      ] as unknown as Msg[];
      const summary: Msg = {
        role: "custom",
        customType: SUMMARY_CUSTOM_TYPE,
        content: summaryParts(state.details).map((text) => ({ type: "text", text })),
        display: false,
        timestamp,
      } as unknown as Msg;
      out = [...out.slice(0, i), ...opening, summary, ...out.slice(i + 1)];
      replacedSummary = true;
    }
  }

  let strippedThinking = 0;
  let droppedMessages = 0;
  if (thinking !== "keep") {
    let lastUser = -1;
    for (let i = out.length - 1; i >= 0; i--) if (out[i]!.role === "user") { lastUser = i; break; }
    // "compaction": only messages that existed when the latest compaction was planned
    // (a background compaction is written later; messages from meanwhile keep theirs).
    const cutoff = thinking === "turn" ? Infinity : state ? (state.details?.cutoff ?? Date.parse(state.entry.timestamp)) : -Infinity;
    const next: Msg[] = [];
    for (let i = 0; i < out.length; i++) {
      const m = out[i]!;
      if (i >= lastUser || m.role !== "assistant" || !((m.timestamp ?? 0) < cutoff) || !Array.isArray(m.content)) {
        next.push(m);
        continue;
      }
      const parts = m.content as Array<{ type: string }>;
      const kept = parts.filter((p) => p.type !== "thinking");
      if (kept.length === parts.length) {
        next.push(m);
        continue;
      }
      strippedThinking += parts.length - kept.length;
      if (kept.length === 0) {
        droppedMessages++;
        continue;
      }
      next.push({ ...m, content: kept } as Msg);
    }
    if (strippedThinking > 0) out = next;
  }

  if (!replacedSummary && strippedThinking === 0) return undefined;
  return { messages: out as AgentMessage[], replacedSummary, strippedThinking, droppedMessages };
}
