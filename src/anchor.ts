// Cache breakpoint on the last summary segment. Proxies place breakpoints only
// on the system prompt and the latest message; marking the last segment lets
// the next requests (and the next compaction, which only appends) read the
// whole summary prefix from cache. Works on Responses (`input[].content[]`
// input_text parts) and Anthropic Messages (`messages[].content[]` text blocks).
import { SEGMENT_OPEN } from "./state.ts";

export interface AnchorResult {
  payload?: unknown;
  reason?: string;
}

/** Anthropic accepts at most 4 cache breakpoints per request. */
const MAX_BREAKPOINTS = 4;

/** Existing cache_control markers anywhere in the payload, and whether any uses a 1h TTL. */
function scanBreakpoints(value: unknown, acc = { count: 0, longTtl: false }): { count: number; longTtl: boolean } {
  if (Array.isArray(value)) for (const v of value) scanBreakpoints(v, acc);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "cache_control" && v && typeof v === "object") {
        acc.count++;
        if ((v as { ttl?: unknown }).ttl === "1h") acc.longTtl = true;
      } else if (typeof v === "object") scanBreakpoints(v, acc);
    }
  }
  return acc;
}

export function applyAnchor(payload: unknown, segmentId: number): AnchorResult {
  if (!payload || typeof payload !== "object") return { reason: "no-payload" };
  const p = payload as Record<string, unknown>;
  // Pi with an Anthropic OAuth token already uses all 4 (two system blocks, tools, last message).
  const existing = scanBreakpoints(p);
  if (existing.count >= MAX_BREAKPOINTS) return { reason: "breakpoint-limit" };
  const key = Array.isArray(p.input) ? "input" : Array.isArray(p.messages) ? "messages" : undefined;
  if (!key) return { reason: "no-items" };
  const items = p[key] as unknown[];
  const prefix = `${SEGMENT_OPEN} id="${segmentId}" `;
  for (let i = 0; i < items.length; i++) {
    const content = (items[i] as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    const j = content.findIndex((part) => typeof (part as { text?: unknown })?.text === "string" && ((part as { text: string }).text).startsWith(prefix));
    if (j < 0) continue;
    const part = content[j] as Record<string, unknown>;
    if (part.cache_control) return { reason: "already-marked" };
    const nextContent = content.slice();
    // A 5m breakpoint may not precede a 1h one (Pi marks the last message 1h with long retention).
    nextContent[j] = { ...part, cache_control: existing.longTtl ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" } };
    const nextItems = items.slice();
    nextItems[i] = { ...(items[i] as object), content: nextContent };
    return { payload: { ...p, [key]: nextItems } };
  }
  return { reason: "not-found" };
}
