import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { NoteFailure, NoteJob, NotSent, publicFailureReason } from "../src/job.ts";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.ts";

const parse = text => text === "yes" ? [text] : undefined;
test("single budget and ordinal across phases; no suppressed or double-charged attempts", async () => {
  const rows = [];
  const job = new NoteJob({ ...DEFAULT_CONFIG, maxAttempts: 3 }, {
    onAttempt: r => { rows.push(r); if (rows.length === 2) throw Error("observer"); return Promise.reject(Error("listener")); },
  });
  const send = (phase, transport, invoke) => job.request(phase, transport, invoke, parse);
  await assert.rejects(send("segment", "replay", () => {throw new NotSent("window");}), /window/);
  assert.equal(rows.length, 0);
  await assert.rejects(send("segment", "replay", async () => ({ text:"SECRET" })), /format/);
  await assert.rejects(send("catchup", "transcript", () => {throw Error("secret 503");}), /transient/);
  let retained;
  await send("merge", "transcript", async signal => { retained = signal; return { text: "yes" }; });
  assert.equal(getEventListeners(retained, "abort").length, 0);
  await assert.rejects(send("merge", "transcript", async () => ({ text:"yes" })), /budget/);
  assert.deepEqual(rows.map(r => r.attempt), [1,2,3]);
  assert.deepEqual(rows.map(r => r.error_kind), ["format","transient",null]);
  assert.equal(new Set(rows.map(r => r.request_id)).size, 3);
  assert.equal(new Set(rows.map(r => r.job_id)).size, 1);
  assert.doesNotMatch(JSON.stringify(rows), /secret/i);
});
test("one correction, one recovery and bounded job-wide transport retries", () => {
  for (const n of [0,1,2,3]) {
    const job = new NoteJob({ ...DEFAULT_CONFIG, transportRetries:n });
    assert.equal(job.retry("format", false), true);
    assert.equal(job.retry("format", true), false);
    assert.equal(job.retry("length", true), true);
    assert.equal(job.retry("empty", true), false);
    assert.equal(job.retry("aborted", true), false);
    assert.equal(Array.from({length:10}, () => job.retry("transient", true)).filter(Boolean).length, n);
  }
  for (const transportRetries of [-1, 4, Infinity, "1"]) assert.equal(parseConfig({ transportRetries }).warnings.length, 1);
});
test("abort and deadline bound even noncooperative transports; no signal listener left", async () => {
  for (const abort of [true, false]) {
    const ctrl = new AbortController();
    const job = new NoteJob({ ...DEFAULT_CONFIG, jobTimeoutMs: 60 });
    const pending = job.request("segment", "transcript", () => new Promise(() => {}), parse, ctrl.signal);
    if (abort) ctrl.abort("secret");
    const host = setTimeout(() => {}, 1000);
    try { await assert.rejects(pending, abort ? /aborted/ : /deadline/); }
    finally { clearTimeout(host); }
    assert.equal(getEventListeners(ctrl.signal, "abort").length, 0);
    assert.equal(job.attempts.length, 1);
    assert.equal(job.attempts[0].usage, null);
    await assert.rejects(job.request("segment", "replay", () => assert.fail("late send"), parse, ctrl.signal));
    assert.equal(job.attempts.length, 1);
  }
});

test("compaction notifications accept only fixed failure categories", () => {
  const format = new NoteFailure("format");
  format.message = "synthetic private payload";
  assert.equal(publicFailureReason(format), "format");
  assert.equal(publicFailureReason(new NotSent("window")), "window");
  assert.equal(publicFailureReason(new Error("synthetic private payload")), "internal");
  assert.equal(publicFailureReason({ kind: "format" }), "internal");
  assert.equal(publicFailureReason(new NoteFailure("synthetic private payload")), "internal");
});
