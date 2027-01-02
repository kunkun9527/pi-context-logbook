// recall: search the current branch's original messages, or fetch #from–#to verbatim.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import MiniSearch from "minisearch";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateTextTokens, FULL_CAPS, isNumbered, numberEntries, renderEntry, type RenderCaps } from "./history.ts";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

/** Word tokens for BM25: Intl word segmentation (handles CJK), lowercased. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const s of segmenter.segment(text)) if (s.isWordLike) out.push(s.segment.toLowerCase());
  return out;
}

// Large caps so keywords in the middle of long outputs are still found; the
// head/tail cut only guards against pathological multi-MB entries.
const INDEX_CAPS: RenderCaps = { literalToolCut: true, tool: 200_000, args: 50_000, thinking: 50_000, text: 200_000 };

interface Doc {
  id: number;
  text: string;
}

export function createRecallIndex() {
  let cache: { session?: string; ids: string[]; index: MiniSearch<Doc>; docs: Map<number, string> } | undefined;

  function clear(): void {
    cache = undefined;
  }

  function buildIndex(branch: SessionEntry[], session?: string) {
    const seq = numberEntries(branch);
    const docs = new Map<number, string>();
    for (const e of branch) {
      if (!isNumbered(e)) continue;
      const n = seq.get(e.id)!;
      const text = renderEntry(e, n, INDEX_CAPS);
      if (text) docs.set(n, text);
    }
    // Branches can share endpoints, and an edit can reuse entry IDs. Validate
    // the searchable text itself before reusing the much costlier BM25 index.
    const prior = cache;
    if (prior && prior.session === session && prior.ids.length === branch.length && prior.docs.size === docs.size &&
        branch.every((e, i) => prior.ids[i] === e.id) && [...docs].every(([n, text]) => prior.docs.get(n) === text)) return prior;
    const index = new MiniSearch<Doc>({ fields: ["text"], tokenize, searchOptions: { tokenize, prefix: true, fuzzy: 0.1 } });
    index.addAll([...docs].map(([id, text]) => ({ id, text })));
    cache = { session, ids: branch.map((e) => e.id), index, docs };
    return cache;
  }

  function search(branch: SessionEntry[], query: string, limit: number, session?: string): string {
    const { index, docs } = buildIndex(branch, session);
    const hits = index.search(query, { combineWith: "OR" }).slice(0, limit);
    if (hits.length === 0) return `No messages match "${query}" (${docs.size} messages total). Try other keywords, or fetch by number with from/to.`;
    const lines = hits.map((h) => snippet(docs.get(h.id as number)!, h.terms));
    return `${hits.length} matches, by relevance (${docs.size} messages total). Use recall({from, to}) for the full original text.\n\n${lines.join("\n\n")}`;
  }

  return { clear, search };
}

/** Compatibility helper for standalone callers; no process-wide index to clear. */
export function clearRecall(): void {}
export function search(branch: SessionEntry[], query: string, limit: number, session?: string): string {
  return createRecallIndex().search(branch, query, limit, session);
}

function snippet(text: string, terms: string[], width = 320): string {
  const header = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
  const body = text.slice(header.length + 1);
  // Locate terms in the body only: a term that also matches the header
  // ("bash", "error", "user") must not pin the snippet to the body's start.
  const lower = body.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start = Math.max(0, at - width / 3);
  const piece = body.slice(start, start + width).replace(/\s+/g, " ").trim();
  return `${header} ${start > 0 ? "…" : ""}${piece}${start + width < body.length ? "…" : ""}`;
}

const INLINE_TOKENS = 12_000;
const MAX_ENTRIES = 300;
// Default per-message preview (chars): one long tool output
// costs ~1.5K tokens of English instead of its full size; full: true lifts it.
const FULL_HINT = "call recall again with full: true for the complete text";
const RECALL_CAPS: RenderCaps = { tool: 6_000, args: 3_000, thinking: 3_000, text: 6_000, note: FULL_HINT };

export function fetchRange(branch: SessionEntry[], from: number, to: number, _sessionId: string, full = false, onRendered?: (n: number) => void): string {
  const seq = numberEntries(branch);
  const total = seq.size;
  if (total === 0) return "The current branch has no messages.";
  const a = Math.max(1, Math.min(from, to));
  const b = Math.min(total, Math.max(from, to), a + MAX_ENTRIES - 1);
  if (a > total) return `Out of range: the current branch has #1–#${total}.`;
  const parts: string[] = [];
  for (const e of branch) {
    const n = seq.get(e.id);
    if (n === undefined || n < a || n > b) continue;
    const text = renderEntry(e, n, full ? FULL_CAPS : RECALL_CAPS);
    if (text) { parts.push(text); onRendered?.(n); }
  }
  const body = parts.join("\n\n");
  const clipped = b < Math.max(from, to) ? `\n\n(Returned up to #${b} only: at most ${MAX_ENTRIES} messages per call, or end of branch #${total}.)` : "";
  if (estimateTextTokens(body) <= INLINE_TOKENS) return `#${a}–#${b} original text:\n\n${body}${clipped}`;
  let dir: string | undefined;
  try {
    // mkdtemp creates an exclusive owner-only directory on POSIX. On Windows
    // the files inherit the current user's temp directory ACL.
    dir = mkdtempSync(join(tmpdir(), "pi-context-logbook-"));
    const file = join(dir, "recall.txt").replace(/\\/g, "/");
    writeFileSync(file, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return `#${a}–#${b} original text is ~${estimateTextTokens(body)} tokens, over the inline limit; written to ${file}. Read it in chunks with the read tool, or narrow the range.${clipped}`;
  } catch {
    // Never publish a path to an incomplete file. Clean only our own directory.
    if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    return `#${a}–#${b} is over the inline limit and could not be exported. Narrow the range or omit full:true to retrieve a preview.`;
  }
}
