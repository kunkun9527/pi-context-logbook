// Compaction state lives in the details of Pi's own compaction entries, so
// /tree, fork and resume get the right state for their branch for free.
import { getLatestCompactionEntry, type CompactionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatRanges } from "./history.ts";
import { REPLAY_REJECT_REASONS, type ReplayRejectReason } from "./request-snapshot.ts";
export { REPLAY_REJECT_REASONS, type ReplayRejectReason } from "./request-snapshot.ts";

// The pre-rename package name, kept on purpose: existing sessions store it.
export const DETAILS_KIND = "pi-context-budget";

export interface Segment {
  id: number;
  /** First and last #n this segment covers. */
  from: number;
  to: number;
  text: string;
  merged?: boolean;
  /** At least one item mixed old and preserved sources and could not be separated. */
  mixedOmission?: boolean;
  /** #n the summary model saw only shortened (or not at all); shown as a note after the text. */
  shortened?: number[];
}

export const MERGE_DEFERRED_REASONS = ["provider-aborted", "no-gain", "budget", "deadline", "length", "error", "empty", "format", "tool", "transient", "window"] as const;

export const CATCH_UP_DEFERRED_REASONS = ["provider-aborted", "format", "transient", "error", "length", "tool", "empty", "budget", "deadline", "model-unavailable"] as const;
export type CatchUpDeferred = typeof CATCH_UP_DEFERRED_REASONS[number];
export function canDeferCatchUp(reason: string): reason is CatchUpDeferred {
  return (CATCH_UP_DEFERRED_REASONS as readonly string[]).includes(reason);
}

export interface BudgetDetails {
  kind: typeof DETAILS_KIND;
  v: 1;
  segments: Segment[];
  card: string;
  nextId: number;
  /** Messages older than this (ms) existed when the compaction was planned; with
   *  thinking=compaction their thinking is dropped. Absent in older entries: the entry time is used. */
  cutoff?: number;
  notesPath?: "main-cache" | "transcript" | "transcript-fallback" | "mixed";
  notesCacheRead?: number;
  usageSource?: "sdk_normalized";
  notesBreakdown?: string;
  mergeDeferred?: typeof MERGE_DEFERRED_REASONS[number];
  catchUpDeferred?: CatchUpDeferred;
  replayReject?: ReplayRejectReason;
}

const NOTES_PATHS = ["main-cache", "transcript", "transcript-fallback", "mixed"] as const;
const USAGE_SOURCES = ["sdk_normalized"] as const;

// A persisted record can come from a newer extension with additional enum
// members. Project only understood diagnostics; never alter the stored entry.
function understoodDetails(raw: unknown): BudgetDetails | undefined {
  if (isBudgetDetails(raw)) return raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const details = { ...raw } as Record<string, unknown>;
  const enums: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["notesPath", NOTES_PATHS], ["usageSource", USAGE_SOURCES],
    ["mergeDeferred", MERGE_DEFERRED_REASONS], ["catchUpDeferred", CATCH_UP_DEFERRED_REASONS],
    ["replayReject", REPLAY_REJECT_REASONS],
  ];
  for (const [key, known] of enums) {
    const value = details[key];
    if (typeof value === "string" && !known.includes(value)) delete details[key];
  }
  return isBudgetDetails(details) ? details : undefined;
}

export function isBudgetDetails(d: unknown): d is BudgetDetails {
  const x = d as Partial<BudgetDetails> | undefined;
  if (!x || x.kind !== DETAILS_KIND || x.v !== 1 || !Array.isArray(x.segments) || !x.segments.length ||
      typeof x.card !== "string" || !Number.isSafeInteger(x.nextId)) return false;
  if ((x.cutoff !== undefined && !Number.isSafeInteger(x.cutoff)) ||
      (x.notesPath !== undefined && !NOTES_PATHS.includes(x.notesPath)) ||
      (x.usageSource !== undefined && !USAGE_SOURCES.includes(x.usageSource)) ||
      (x.notesCacheRead !== undefined && (!Number.isFinite(x.notesCacheRead) || x.notesCacheRead < 0 || x.notesCacheRead > 100)) ||
      (x.notesBreakdown !== undefined && typeof x.notesBreakdown !== "string") ||
      (x.mergeDeferred !== undefined && !MERGE_DEFERRED_REASONS.includes(x.mergeDeferred)) ||
      (x.catchUpDeferred !== undefined && !canDeferCatchUp(x.catchUpDeferred)) ||
      (x.replayReject !== undefined && !REPLAY_REJECT_REASONS.includes(x.replayReject))) return false;
  // A merge can give the first segment an id > 1. All later segments and
  // source ranges are appended in order; shortened is a subset of that range.
  let prev: Segment | undefined;
  for (const s of x.segments) {
    if (!s || !Number.isSafeInteger(s.id) || s.id < 1 || !Number.isSafeInteger(s.from) || s.from < 1 ||
        !Number.isSafeInteger(s.to) || s.to < s.from || typeof s.text !== "string" || !s.text.trim() ||
        (s.mixedOmission !== undefined && typeof s.mixedOmission !== "boolean") ||
        (s.merged !== undefined && typeof s.merged !== "boolean") ||
        (prev && (s.id !== prev.id + 1 || s.from !== prev.to + 1))) return false;
    if (s.shortened !== undefined) {
      if (!Array.isArray(s.shortened)) return false;
      let last = s.from - 1;
      for (const n of s.shortened) {
        if (!Number.isSafeInteger(n) || n <= last || n > s.to) return false;
        last = n;
      }
    }
    prev = s;
  }
  return !!prev && x.nextId === prev.id + 1;
}

export interface BranchState {
  entry: CompactionEntry;
  /** Our details, or undefined when the latest compaction came from Pi itself / another extension. */
  details?: BudgetDetails;
}

export function latestState(branch: SessionEntry[]): BranchState | undefined {
  const entry = getLatestCompactionEntry(branch);
  if (!entry) return undefined;
  return { entry, details: understoodDetails(entry.details) };
}

export const SUMMARY_HEADER =
  "Notes on this session's earlier history, written by a summary model from the original messages. #n is a message number; when you need details, use the recall tool to fetch the original text by number or keyword. Where the notes conflict with the original messages that follow, the original messages win. Trust the verified facts, decisions, and working artifact paths in the task card; continue directly from Next steps without re-discovering the workspace or re-reading already-extracted files unless a concrete discrepancy appears.";
export const SEGMENT_OPEN = "<history-segment";
export const CARD_OPEN = "<task-card";

/** New bodies only: quote the delimiter of an actual reserved tag, not
 * arbitrary code or angle brackets. Never re-escape persisted notes during
 * rendering: those bytes are part of the session's replay cache prefix. */
export function quoteOuterTags(body: string): string {
  return body.replace(/<(?=\/?(?:history-segment|task-card)(?:[\s/>]))/gi, "&lt;");
}

export function segmentText(s: Segment): string {
  const note = s.shortened?.length
    ? `\n[The summary model saw these messages only shortened; recall them before relying on their exact details: ${formatRanges(s.shortened)}]`
    : "";
  const omission = s.mixedOmission
    ? `\n[A mixed item citing preserved messages was omitted. Use recall to check #${s.from}–#${s.to} for missing details.]`
    : "";
  return `${SEGMENT_OPEN} id="${s.id}" covers="#${s.from}-#${s.to}"${s.merged ? ' merged="true"' : ""}>\n${s.text.trim()}${note}${omission}\n</history-segment>`;
}

export function cardText(card: string): string {
  return `${CARD_OPEN}>\n${card.trim()}\n</task-card>`;
}

/** Text parts of the summary message, in order: header, segments, card.
 *  Deterministic, so unchanged segments stay byte-identical across requests. */
export function summaryParts(d: BudgetDetails): string[] {
  return [SUMMARY_HEADER, ...d.segments.map(segmentText), cardText(d.card)];
}

/** Plain summary stored on the compaction entry (shown in the TUI, and what Pi
 *  sends if this extension is turned off). */
export function summaryString(d: BudgetDetails): string {
  return summaryParts(d).join("\n\n");
}
