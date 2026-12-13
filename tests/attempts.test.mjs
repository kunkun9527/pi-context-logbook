import assert from "node:assert/strict";
import { test } from "node:test";
import { makeAttempt, summarize } from "../src/attempts.ts";

const counters = (input) => ({
  input, cacheRead: 0, cacheWrite: 3, cacheWrite1h: 2, output: 7, reasoning: 3, imageOutput: 1,
  totalTokens: input + 10, cost: { input: 8, output: 6, cacheRead: 0, cacheWrite: 2, total: 11, totalFromProvider: true },
});

function row(no, usage, extras = {}) {
  return makeAttempt({
    request_id: `request-${no}`, job_id: "job", attempt: no, phase: "segment", transport: "transcript",
    outcome: "ok", error_kind: null, started_ms: 100 * no, ended_ms: 100 * no + 50, ...extras,
  }, usage);
}

test("length and retry both contribute to the bill, including subsets without counting them twice", () => {
  const a = row(1, counters(100), { transport: "replay", outcome: "error", error_kind: "length" });
  const b = row(2, counters(8));
  assert.deepEqual(summarize([a, b]).usage, {
    input: 108, cacheRead: 0, cacheWrite: 6, cacheWrite1h: 4, output: 14, reasoning: 6, imageOutput: 2,
    totalTokens: 128, cost: { input: 16, output: 12, cacheRead: 0, cacheWrite: 4, total: 22, totalFromProvider: true },
  });
});

test("a missing attempt is not a zero and never becomes a complete SDK aggregate", () => {
  const unknown = row(1, undefined, { outcome: "error", error_kind: "aborted" });
  assert.equal(unknown.usage, null);
  assert.equal(unknown.presence.usage, false);
  assert.equal(unknown.presence.cost.total, false);
  const known = row(2, counters(0));
  assert.equal(known.presence.input, true);
  assert.equal(known.usage.input, 0);
  for (const ordered of [[unknown, known], [known, unknown], []]) {
    const result = summarize(ordered);
    assert.equal(result.usage, undefined);
    assert.equal(result.noteUsage, undefined);
    assert.equal(result.totals.input, null);
    assert.equal(result.totals.cost.total, null);
    assert.equal(result.totals.cost.totalFromProvider, null);
  }
  const partial = row(3, { input: 4, output: 9, cost: { total: 0 } });
  assert.equal(partial.presence.reasoning, false);
  assert.equal(partial.presence.hasCost, true);
  assert.equal(partial.presence.cost.total, true);
  assert.equal(partial.presence.cost.totalFromProvider, false);
  const result = summarize([known, partial]);
  assert.equal(result.usage, undefined);
  assert.equal(result.totals.input, 4);
  assert.equal(result.totals.output, 16);
  assert.equal(result.totals.reasoning, null);
  assert.equal(result.totals.cost.total, 11);
  assert.equal(result.totals.cost.input, null);
  assert.equal(result.totals.cost.totalFromProvider, null);
});

test("a provider total requires provider provenance on every request; optional counters stay missing", () => {
  for (const first of [true, false, undefined]) {
    for (const second of [true, false, undefined]) {
      const rows = [first, second].map((flag, i) => {
        const raw = counters(i);
        if (flag === undefined) delete raw.cost.totalFromProvider;
        else raw.cost.totalFromProvider = flag;
        if (i === 1) delete raw.reasoning;
        return row(i + 1, raw);
      });
      const { usage, totals } = summarize(rows);
      assert.equal(totals.cost.totalFromProvider, first === undefined || second === undefined ? null : first && second);
      assert.equal(usage.cost.totalFromProvider === true, first === true && second === true);
      assert.equal(usage.cost.total, 22);
      assert.equal(usage.reasoning, undefined);
      assert.equal(usage.cacheWrite1h, 4);
    }
  }
});

test("cache reads are weighted by known inputs and attributed by transport; merge affects only billing", () => {
  const replay = row(1, { ...counters(1), cacheRead: 96, totalTokens: 107 },
    { transport: "replay", outcome: "error", error_kind: "format" });
  const fallback = row(2, counters(897));
  const merge = row(3, counters(10000), { phase: "merge" });
  const partial = row(4, { input: 1, cacheRead: 99 }, { phase: "catchup", transport: "replay" });
  const all = summarize([replay, fallback, merge]);
  assert.equal(all.usage.input, 10898);
  assert.equal(all.noteUsage.input, 898);
  assert.equal(all.notesCacheRead, 10);
  assert.equal(all.notesBreakdown, "replay 96% (1/1 known), transcript 0% (1/1 known)");
  const mixed = summarize([replay, fallback, merge, partial]);
  assert.equal(mixed.notesCacheRead, 10);
  assert.equal(mixed.notesBreakdown, "replay 96% (1/2 known), transcript 0% (1/1 known)");
  assert.equal(summarize([partial]).notesBreakdown, "replay unknown (0/1 known)");
  assert.equal(summarize([replay]).notesBreakdown, undefined);
  assert.equal(summarize([merge]).notesCacheRead, undefined);
});

test("a detached, frozen allowlist prevents prompts, errors, and arbitrary usage metadata escaping", () => {
  const raw = counters(1);
  raw.headers = { Authorization: "private-token" };
  raw.reasoning = "private-output";
  raw.cost.totalFromProvider = "private-source";
  raw.cost.details = "private-key";
  raw.cost.cacheRead = NaN;
  const attempt = row(1, raw, { prompt: "private-prompt", error: "private-body" });
  assert.doesNotMatch(JSON.stringify(attempt), /private/);
  assert.equal(attempt.presence.reasoning, false);
  assert.equal(attempt.presence.cost.totalFromProvider, false);
  assert.equal(attempt.presence.cost.cacheRead, false);
  raw.cost.total = 0;
  assert.equal(attempt.usage.cost.total, 11);
  for (const value of [attempt, attempt.usage, attempt.usage.cost, attempt.presence, attempt.presence.cost]) {
    assert.ok(Object.isFrozen(value));
  }
});
