import assert from "node:assert/strict";
import { test } from "node:test";
import { makeAttempt, summarize } from "../src/attempts.ts";

const attempt = (usage, transport = "replay", phase = "segment") => makeAttempt({
  request_id: "request", job_id: "job", phase, transport, attempt: 1,
  outcome: "ok", error_kind: null, started_ms: 1, ended_ms: 2,
}, usage);

test("raw missing cacheWrite stays unknown despite SDK-normalized zero; observed tokens remain visible", () => {
  const raw = { input: 127, cacheRead: 138112, output: 4550, totalTokens: 142789 };
  const sdk = { ...raw, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const row = attempt(raw);
  const summary = summarize([row], [attempt(sdk)]);
  assert.equal(row.presence.cacheWrite, false);
  assert.equal(summary.usage.cacheWrite, 0);
  assert.equal(summary.totals.cacheWrite, null);
  assert.equal(summary.noteUsage, undefined);
  assert.equal(summary.notesCacheRead, undefined);
  assert.equal(summary.notesBreakdown, "replay unknown (0/1 known; observed tokens: input 127, cacheRead 138112, output 4550; cacheWrite not fully observed)");
});

test("explicit zeros, missing counters, and transport-separated totals compose without imputing usage", () => {
  for (let i = 0; i < 32; i++) {
    const missing = attempt({ input: i, cacheRead: 100 + i, output: i });
    const zero = attempt({ input: 50, cacheRead: 50, output: 0, cacheWrite: 0 });
    const fallback = attempt({ input: 0, cacheRead: 0, output: 0 }, "transcript");
    const merge = attempt({ input: 9999, cacheRead: 8888, output: 7777 }, "replay", "merge");
    for (const rows of [[missing, zero, fallback, merge], [merge, fallback, zero, missing]]) {
      const summary = summarize(rows);
      assert.equal(zero.presence.cacheWrite, true);
      assert.equal(summary.notesCacheRead, 50);
      assert.equal(summary.totals.cacheWrite, null);
      assert.equal(summary.notesBreakdown, `replay 50% (1/2 known; observed tokens: input ${50 + i}, cacheRead ${150 + i}, output ${i}; cacheWrite not fully observed), transcript unknown (0/1 known; observed tokens: input 0, cacheRead 0, output 0; cacheWrite not fully observed)`);
    }
    const incomplete = summarize([missing, attempt({ input: 0, cacheRead: 0 })]);
    assert.equal(incomplete.totals.output, null);
    assert.equal(incomplete.notesBreakdown, "replay unknown (0/2 known)");
  }
});
