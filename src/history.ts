// Message numbering (#n), rough token estimates and plain-text rendering of
// session entries for the summary model and for recall.
import { quoteHeaders, toolPreview } from "./tool-preview.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Entries that carry a conversation message and get a #n number. */
export type NumberedEntry = Extract<SessionEntry, { type: "message" | "custom_message" | "branch_summary" }>;

export function isNumbered(entry: SessionEntry): entry is NumberedEntry {
  return entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary";
}

/** #n for every numbered entry on the branch: 1-based position among numbered
 *  entries. Entries are append-only, so a number never changes on its branch. */
export function numberEntries(branch: SessionEntry[]): Map<string, number> {
  const seq = new Map<string, number>();
  let n = 0;
  for (const e of branch) if (isNumbered(e)) seq.set(e.id, ++n);
  return seq;
}

const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/g;

/** Rough token count: CJK characters ~1 token each, other text ~4 chars per token. */
export function estimateTextTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

/** Keep the head and tail of a long text, marking the cut. */
export function headTail(text: string, max: number, note = "recall can fetch the original"): string {
  if (text.length <= max) return text;
  let head = Math.floor(max * 0.7);
  let tail = Math.max(0, max - head);
  if (/[\uDC00-\uDFFF]/.test(text[head] ?? "")) head--;
  if (/[\uDC00-\uDFFF]/.test(text[text.length - tail] ?? "")) tail--;
  return `${text.slice(0, head)}\n…[${text.length - head - tail} chars omitted; ${note}]…\n${text.slice(text.length - tail)}`;
}

export interface RenderCaps {
  /** Per tool result / bash output. */
  tool: number;
  /** Per tool call's JSON arguments. */
  args: number;
  /** Per assistant visible thinking. 0 drops thinking. */
  thinking: number;
  /** Per user / assistant text. */
  text: number;
  /** Hint in the omission marker; defaults to pointing at recall. */
  note?: string;
  /** Search indexes and replay locators keep their historical literal excerpt. */
  literalToolCut?: boolean;
}

export const FULL_CAPS: RenderCaps = { tool: Infinity, args: Infinity, thinking: Infinity, text: Infinity };
/** Smallest rendering the summary model gets; a transcript that does not fit even at this size is split. */
const MIN_CAPS: RenderCaps = { tool: 150, args: 120, thinking: 0, text: 1500 };

type Part = { type: string; text?: string; thinking?: string; name?: string; arguments?: unknown };

const UNREADABLE = "[unreadable content block]";

function validPart(value: unknown): value is Part {
  return !!value && typeof value === "object" && typeof (value as Part).type === "string";
}

function partsText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return UNREADABLE;
  return content.map((p: unknown) => {
    if (!validPart(p)) return UNREADABLE;
    if (p.type === "text") return typeof p.text === "string" ? p.text : UNREADABLE;
    if (p.type === "image") return "[image]";
    return UNREADABLE;
  }).filter(Boolean).join("\n");
}

/** One numbered entry as plain text, or "" for entries with nothing to show. */
export function renderEntry(entry: SessionEntry, n: number, caps: RenderCaps): string {
  const body = (text: string, max: number) => quoteHeaders(headTail(text, max, caps.note));
  const toolBody = (text: string) => caps.literalToolCut ? body(text, caps.tool) : toolPreview(text, caps.tool, caps.note);
  if (entry.type === "custom_message") return `[#${n} message:${entry.customType}]\n${body(partsText(entry.content), caps.text)}`;
  if (entry.type === "branch_summary") return `[#${n} branch summary]\n${body(entry.summary, caps.text)}`;
  if (entry.type !== "message") return "";
  const m = entry.message as unknown as Record<string, unknown> & { role: string };
  switch (m.role) {
    case "user":
      return `[#${n} user]\n${body(partsText(m.content), caps.text)}`;
    case "assistant": {
      const out: string[] = [];
      if (!Array.isArray(m.content)) return `[#${n} assistant]\n${UNREADABLE}`;
      for (const p of m.content as unknown[]) {
        if (!validPart(p)) { out.push(UNREADABLE); continue; }
        if (p.type === "thinking") {
          if (caps.thinking > 0 && typeof p.thinking === "string" && p.thinking.trim()) out.push(`(thinking) ${body(p.thinking.trim(), caps.thinking)}`);
          else if (typeof p.thinking !== "string") out.push(UNREADABLE);
        } else if (p.type === "text") {
          if (typeof p.text !== "string") out.push(UNREADABLE);
          else if (p.text.trim()) out.push(body(p.text.trim(), caps.text));
        } else if (p.type === "toolCall") {
          if (typeof p.name !== "string" || (p.arguments != null && typeof p.arguments !== "object")) out.push(UNREADABLE);
          else out.push(`→ call ${p.name}(${headTail(JSON.stringify(p.arguments ?? {}), caps.args, caps.note)})`);
        } else out.push(UNREADABLE);
      }
      return out.length ? `[#${n} assistant]\n${out.join("\n")}` : "";
    }
    case "toolResult": {
      const err = m.isError ? " error" : "";
      return `[#${n} tool result:${String(m.toolName)}${err}]\n${toolBody(partsText(m.content))}`;
    }
    case "bashExecution":
      // `!!cmd`: the user kept this output out of the model's context; keep it from the summary model and recall too.
      if (m.excludeFromContext) return "";
      return `[#${n} user command]\n$ ${String(m.command)}\n${toolBody(String(m.output ?? ""))}`;
    case "custom":
      return `[#${n} message:${String(m.customType)}]\n${body(partsText(m.content), caps.text)}`;
    default:
      return "";
  }
}

/** Render numbered entries, joined by blank lines. */
export function renderEntries(entries: SessionEntry[], seq: Map<string, number>, caps: RenderCaps): string {
  const out: string[] = [];
  for (const e of entries) {
    const n = seq.get(e.id);
    if (n === undefined) continue;
    const text = renderEntry(e, n, caps);
    if (text) out.push(text);
  }
  return out.join("\n\n");
}

export interface Rendered {
  text: string;
  /** #n of messages the reader sees shortened beyond `base` (thinking cuts not counted) or not at all. */
  shortened: number[];
}

/** #n of entries whose rendering at `caps` loses content against `base`, ignoring thinking. */
function shortenedAt(entries: SessionEntry[], seq: Map<string, number>, caps: RenderCaps, base: RenderCaps): number[] {
  const ref = { ...base, thinking: caps.thinking };
  const out: number[] = [];
  for (const e of entries) {
    const n = seq.get(e.id);
    if (n !== undefined && renderEntry(e, n, caps) !== renderEntry(e, n, ref)) out.push(n);
  }
  return out;
}

/** Render with the largest caps that fit `maxTokens`, shrinking tool output first. */
export function renderWithin(entries: SessionEntry[], seq: Map<string, number>, maxTokens: number, base: RenderCaps): Rendered {
  const rung = (tool: number, args: number, thinking: number, text: number): RenderCaps => ({
    ...base, tool: Math.min(tool, base.tool), args: Math.min(args, base.args),
    thinking: Math.min(thinking, base.thinking), text: Math.min(text, base.text),
  });
  const min = rung(MIN_CAPS.tool, MIN_CAPS.args, MIN_CAPS.thinking, MIN_CAPS.text);
  const ladder = [base, rung(1200, 400, 800, Infinity), rung(400, 200, 300, 4000), min];
  let text = "";
  for (const caps of ladder) {
    text = renderEntries(entries, seq, caps);
    if (estimateTextTokens(text) <= maxTokens) return { text, shortened: caps === base ? [] : shortenedAt(entries, seq, caps, base) };
  }
  // Still too long: keep the newest part, which matters most for continuity.
  // Walk the minimum-cap render in order to identify exactly which sources
  // were shortened by the caps or cut by the final suffix selection.
  // Keep the same token estimator as the fit check, including the marker.
  // A fixed two-characters-per-token cut can be nearly 2x too big for CJK.
  const marker = "…[earlier content too long, omitted; recall can fetch it]…\n";
  const room = Math.floor(maxTokens) - estimateTextTokens(marker);
  let start = text.length;
  if (room > 0) {
    let lo = Math.max(0, text.length - 4 * room);
    while (lo < start) {
      const mid = Math.floor((lo + start) / 2);
      if (estimateTextTokens(text.slice(mid)) <= room) start = mid;
      else lo = mid + 1;
    }
    if (/[\uDC00-\uDFFF]/.test(text[start] ?? "")) start++;
  }
  // The suffix starts on a fresh line. Do not promote a quoted or mid-line
  // "[#n …]" in untrusted output into a source header at that new boundary.
  if (start > 0 && !/[\r\n\u2028\u2029]/.test(text[start - 1]!) && /^\[#\d/.test(text.slice(start, start + 3))) start++;
  let offset = 0;
  const shortened = new Set(shortenedAt(entries, seq, min, base));
  for (const e of entries) {
    const n = seq.get(e.id);
    if (n === undefined) continue;
    const rendered = renderEntry(e, n, min);
    if (!rendered) continue;
    if (offset < start) shortened.add(n);
    offset += rendered.length + 2; // renderEntries joins nonempty bodies with two LFs.
  }
  return {
    text: room < 0 ? "" : marker + text.slice(start),
    shortened: [...shortened].sort((a, b) => a - b),
  };
}

/** "#3–#5, #9": sorted numbers as ranges, at most `maxRanges` shown. */
export function formatRanges(nums: number[], maxRanges = 12): string {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    ranges.push(i === j ? `#${sorted[i]}` : `#${sorted[i]}–#${sorted[j]}`);
    i = j + 1;
  }
  const shown = ranges.slice(0, maxRanges).join(", ");
  return ranges.length > maxRanges ? `${shown} (+${ranges.length - maxRanges} more ranges)` : shown;
}

/** Split entries, in order, into chunks that each fit `maxTokens` at the smallest caps. */
export function splitToFit(entries: SessionEntry[], seq: Map<string, number>, maxTokens: number): SessionEntry[][] {
  const chunks: SessionEntry[][] = [];
  let cur: SessionEntry[] = [];
  let size = 0;
  for (const e of entries) {
    const n = seq.get(e.id);
    const t = n === undefined ? 0 : estimateTextTokens(renderEntry(e, n, MIN_CAPS)) + 1;
    if (cur.length && size + t > maxTokens) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(e);
    size += t;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/** Text of the last user message among the entries, verbatim. */
export function lastUserText(entries: SessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type === "message" && (e.message as { role: string }).role === "user") return partsText((e.message as { content: unknown }).content);
  }
  return undefined;
}
