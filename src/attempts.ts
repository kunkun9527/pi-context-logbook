// Each row describes one physical model request, including failed attempts.
// Only SDK counters may cross this boundary; a response or exception never does.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isFormatIssue, type FormatIssue } from "./sections.ts";

type Usage = AssistantMessage["usage"];
const counters = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "reasoning", "imageOutput", "cacheWrite1h"] as const;
const costs = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
type Counter = typeof counters[number];
type Cost = typeof costs[number];

export type AttemptUsage = Partial<Record<Counter, number>> & { cost?: Partial<Usage["cost"]> };

export type Failure = "length" | "error" | "aborted" | "empty" | "format" | "tool" | "transient" | "window" | "deadline" | "budget" | "stale";

export interface Attempt {
  request_id: string;
  job_id: string;
  phase: "segment" | "merge" | "catchup";
  transport: "replay" | "transcript";
  attempt: number;
  outcome: "ok" | "error";
  error_kind: Failure | null;
  format_issue?: FormatIssue;
  started_ms: number;
  ended_ms: number;
  usage: AttemptUsage | null;
  presence: Record<Counter, boolean> & {
    usage: boolean;
    hasCost: boolean;
    cost: Record<Cost | "totalFromProvider", boolean>;
  };
}

function read<K extends string>(source: Partial<Record<K, number>> | undefined, keys: readonly K[]) {
  const values: Partial<Record<K, number>> = {};
  const present = {} as Record<K, boolean>;
  for (const key of keys) {
    const n = source?.[key];
    present[key] = typeof n === "number" && Number.isFinite(n);
    if (present[key]) values[key] = n;
  }
  return { values, present };
}

/** Detach the record both from mutable SDK responses and from host observers. */
export function makeAttempt(fields: Omit<Attempt, "usage" | "presence">, raw?: AttemptUsage): Attempt {
  const { request_id, job_id, phase, transport, attempt, outcome, error_kind, started_ms, ended_ms } = fields;
  const tokens = read(raw, counters);
  const prices = read(raw?.cost, costs);
  const billed = raw?.cost?.totalFromProvider;
  const cost = raw?.cost == null ? undefined : Object.freeze({
    ...prices.values, ...(typeof billed === "boolean" && { totalFromProvider: billed }),
  });
  return Object.freeze({
    request_id, job_id, phase, transport, attempt, outcome, error_kind, started_ms, ended_ms,
    ...(error_kind === "format" && isFormatIssue(fields.format_issue) ? { format_issue: fields.format_issue } : {}),
    usage: raw == null ? null : Object.freeze({ ...tokens.values, ...(cost && { cost }) }),
    presence: Object.freeze({
      ...tokens.present, usage: raw != null, hasCost: !!cost,
      cost: Object.freeze({ ...prices.present, totalFromProvider: typeof billed === "boolean" }),
    }),
  });
}

// Sum a field only if *every* contributing attempt reported it. Subsets
// (reasoning, imageOutput, cacheWrite1h) never enter the parent counters again.
function sums<K extends string>(rows: readonly Attempt[], keys: readonly K[], get: (row: Attempt, key: K) => number | undefined) {
  const out = {} as Record<K, number | null>;
  for (const key of keys) {
    let total = 0;
    for (const row of rows) {
      const n = get(row, key);
      if (n === undefined) { total = NaN; break; }
      total += n;
    }
    out[key] = rows.length && Number.isFinite(total) ? total : null;
  }
  return out;
}

function rollup(rows: readonly Attempt[]) {
  const tokens = sums(rows, counters, (row, k) => row.usage?.[k]);
  const prices = sums(rows, costs, (row, k) => row.usage?.cost?.[k]);
  const totalFromProvider = prices.total === null || rows.some(r => !r.presence.cost.totalFromProvider)
    ? null : rows.every(r => r.usage?.cost?.totalFromProvider === true);
  const totals = { ...tokens, cost: { ...prices, totalFromProvider } };

  // Pi's Usage requires all core counters and all five cost fields. Partial
  // evidence is available in totals, not a misleadingly complete Pi usage.
  const { input, output, cacheRead, cacheWrite, totalTokens, reasoning, imageOutput, cacheWrite1h } = tokens;
  let usage: Usage | undefined;
  if (input !== null && output !== null && cacheRead !== null && cacheWrite !== null && totalTokens !== null &&
      prices.input !== null && prices.output !== null && prices.cacheRead !== null && prices.cacheWrite !== null && prices.total !== null) {
    usage = {
      input, output, cacheRead, cacheWrite, totalTokens,
      ...(reasoning !== null && { reasoning }),
      ...(imageOutput !== null && { imageOutput }),
      ...(cacheWrite1h !== null && { cacheWrite1h }),
      cost: {
        input: prices.input, output: prices.output, cacheRead: prices.cacheRead, cacheWrite: prices.cacheWrite, total: prices.total,
        ...(totalFromProvider !== null && { totalFromProvider }),
      },
    };
  }
  return { totals, usage };
}

function cacheShare(rows: readonly Attempt[]) {
  let hit = 0, total = 0, known = 0;
  for (const { usage } of rows) {
    if (usage?.input === undefined || usage.cacheRead === undefined || usage.cacheWrite === undefined) continue;
    known++;
    hit += usage.cacheRead;
    total += usage.input + usage.cacheRead + usage.cacheWrite;
  }
  return { known, percent: total > 0 ? Math.round(100 * hit / total) : undefined };
}

export function summarize(attempts: readonly Attempt[], sdkAttempts: readonly Attempt[] = attempts) {
  const all = rollup(attempts);
  // When a host observes provider fields, keep the SDK-normalized usage
  // separately for Pi's compaction entry compatibility. Never use it for the
  // observed totals or cache hit rate.
  const sdkUsage = sdkAttempts === attempts ? all.usage : rollup(sdkAttempts).usage;
  // A merge counts towards the bill but is not an attempt to reuse the main prefix.
  const notes = attempts.filter(r => r.phase !== "merge");
  const noteUsage = notes.length === attempts.length ? all.usage : rollup(notes).usage;
  const { known, percent: notesCacheRead } = cacheShare(notes);
  let notesBreakdown: string | undefined;
  if (known < notes.length || notes.some(r => r.transport !== notes[0]?.transport)) {
    const parts = [];
    for (const path of ["replay", "transcript"]) {
      const rows = notes.filter(r => r.transport === path);
      if (!rows.length) continue;
      const share = cacheShare(rows);
      const rate = share.percent === undefined ? "unknown" : `${share.percent}%`;
      // Show measured counts without treating a missing cacheWrite as a zero,
      // or mixing SDK-normalized counters into the observed percentage.
      const observed = sums(rows, ["input", "cacheRead", "output", "cacheWrite"] as const, (row, key) => row.usage?.[key]);
      const evidence =
        observed.cacheWrite === null && observed.input !== null && observed.cacheRead !== null && observed.output !== null
          ? `; observed tokens: input ${observed.input}, cacheRead ${observed.cacheRead}, output ${observed.output}; cacheWrite not fully observed`
          : "";
      parts.push(`${path} ${rate} (${share.known}/${rows.length} known${evidence})`);
    }
    notesBreakdown = parts.join(", ");
  }
  return { ...all, usage: sdkUsage, noteUsage, notesCacheRead, notesBreakdown };
}
