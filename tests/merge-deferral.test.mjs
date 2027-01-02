import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const modules = {
  "@earendil-works/pi-ai": "export const clampThinkingLevel = (_, level) => level;",
  "@earendil-works/pi-coding-agent": "export const convertToLlm = xs => xs, getLatestCompactionEntry = () => undefined, findCutPoint = () => null, findTurnStartIndex = () => -1, estimateTokens = () => 0;",
};
const hook = registerHooks({ resolve(name, ctx, next) {
  if (Object.hasOwn(modules, name)) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(modules[name]) };
  return next(name, ctx);
} });
const { runCompaction } = await import("../src/compact.ts");
const { NoteFailure, NoteJob } = await import("../src/job.ts");
hook.deregister();

const cfg = { segmentTokens: 1280, cardTokens: 1000, maxAttempts: 8, jobTimeoutMs: 180000, minRetryRemainingMs: 60000, transportRetries: 0, mergeAtTokens: 100, mergeTargetTokens: 100 };
const prior = { id: 1, from: 1, to: 1, text: "#1 " + "previous ".repeat(500) };
const entry = { type: "message", id: "2", timestamp: new Date(2).toISOString(), message: { role: "user", content: "new request", timestamp: 2 } };
const plan = { prev: { segments: [prior], nextId: 2, card: "old" }, entries: [entry], kept: [], seq: new Map([["2", 2]]), from: 2, to: 2, splitTurn: false, cutoff: 999 };
const segment = { text: "<segment>#2 new note</segment><card>new card</card>" };
const merged = { text: "<segment>#1–#2 " + "merged ".repeat(500) + "</segment>" };

for (const scenario of ["floor", "budget", "deadline", "malformed", "second-fails", "external-abort", "stale", "provider-abort"]) {
  test("optional merge: " + scenario, async t => {
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    const ctrl = new AbortController();
    const conf = { ...cfg, maxAttempts: scenario === "budget" ? 1 : 8 };
    const job = new NoteJob(conf);
    let calls = 0;
    const run = runCompaction(plan, conf, async () => {
      calls++;
      if (calls === 1) {
        if (scenario === "floor") now = job.deadline - 59999;
        return segment;
      }
      if (scenario === "deadline") now = job.deadline;
      if (scenario === "stale") throw new NoteFailure("stale");
      if (scenario === "external-abort") ctrl.abort();
      if (scenario === "provider-abort") return { text: "", failure: "aborted" };
      if (scenario === "second-fails" && calls === 2) return merged;
      return { text: "<segment>#999 outside</segment>" };
    }, 100000, ctrl.signal, undefined, job);
    if (scenario === "external-abort" || scenario === "stale") {
      await assert.rejects(run, { kind: scenario === "stale" ? "stale" : "aborted" });
      return;
    }
    const out = await run;
    assert.equal(out.details.card, "new card");
    assert.equal(job.attempts.length, calls);
    assert.equal(out.details.mergeDeferred, ({ floor: "deadline", budget: "budget", deadline: "deadline", "provider-abort": "provider-aborted" })[scenario] ?? "format");
    if (scenario === "second-fails") {
      assert.equal(out.merged, true);
      assert.equal(out.details.segments.length, 1);
      assert.match(out.details.segments[0].text, /merged/);
    } else {
      assert.equal(out.merged, false);
      assert.deepEqual(out.details.segments.map(s => s.text), [prior.text, "#2 new note"]);
    }
    if (scenario === "floor" || scenario === "budget") assert.equal(calls, 1);
    else assert.equal(job.attempts.at(-1).phase, "merge");
  });
}

test("ordinary merge shares the deadline and keeps segment and merge ledger rows", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const job = new NoteJob(cfg);
  let calls = 0;
  const out = await runCompaction(plan, cfg, async () => {
    if (++calls === 1) { now += 81000; return segment; }
    now += 90000;
    return { text: "<segment>#1–#2 merged valid notes</segment>" };
  }, 100000, undefined, undefined, job);
  assert.equal(out.merged, true);
  assert.equal(out.details.mergeDeferred, undefined);
  assert.equal(out.details.segments.length, 1);
  assert.deepEqual(job.attempts.map(a => [a.phase, a.outcome, a.ended_ms - a.started_ms]), [
    ["segment", "ok", 81000], ["merge", "ok", 90000],
  ]);
});

const { estimateTextTokens } = await import("../src/history.ts");
const { isBudgetDetails } = await import("../src/state.ts");
const baseline = estimateTextTokens(prior.text) + estimateTextTokens("#2 new note");
const candidate = (tokens, ch) => ch.repeat(tokens * 4);
for (const [label, a, b, winner] of [
  ["first beats a larger refinement", 500, 600, 0],
  ["tie keeps first", 500, 500, 0],
  ["smaller refinement wins", 600, 500, 1],
  ["first has no gain but refinement gains", baseline + 1, baseline - 1, 1],
  ["strict gain excludes ties with original", baseline + 2, baseline, null],
  ["two expanding candidates preserve original", baseline + 10, baseline + 1, null],
]) {
  test("net merge gain: " + label, async () => {
    const texts = [candidate(a, "a"), candidate(b, "b")];
    const job = new NoteJob(cfg);
    let index = -1;
    const out = await runCompaction(plan, cfg, async () => {
      if (++index === 0) return segment;
      return { text: "<segment>" + texts[index - 1] + "</segment>" };
    }, 100000, undefined, undefined, job);
    assert.deepEqual(job.attempts.map(row => [row.phase, row.outcome]), [
      ["segment", "ok"], ["merge", "ok"], ["merge", "ok"],
    ]);
    assert.equal(isBudgetDetails(out.details), true);
    assert.equal(out.merged, winner !== null);
    if (winner !== null) {
      assert.equal(out.details.mergeDeferred, undefined);
      assert.deepEqual(out.details.segments, [{ id: 3, from: 1, to: 2, merged: true, text: texts[winner] }]);
      assert.equal(out.details.nextId, 4);
    } else {
      assert.equal(out.details.mergeDeferred, "no-gain");
      assert.equal(out.details.segments[0], prior);
      assert.deepEqual(out.details.segments[1], { id: 2, from: 2, to: 2, text: "#2 new note" });
      assert.equal(out.details.nextId, 3);
    }
  });
}
