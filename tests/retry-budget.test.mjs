import assert from "node:assert/strict";
import { test } from "node:test";
import { NoteFailure, NoteJob } from "../src/job.ts";

const config = { jobTimeoutMs: 180_000, maxAttempts: 8, transportRetries: 1, minRetryRemainingMs: 60_000 };

test("short remaining window rejects correction and transport retry without spending allowances", t => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const job = new NoteJob(config);
  now = job.deadline - 59_999;
  assert.equal(job.canCorrectAfterCurrent(), false);
  assert.equal(job.retry("format", false), false);
  assert.equal(job.retry("transient", false), false);
  now = job.deadline - 60_000;
  assert.equal(job.canCorrectAfterCurrent(), true);
  assert.equal(job.retry("format", false), true);
  assert.equal(job.retry("format", false), false);
  assert.equal(job.retry("transient", false), true);
  assert.equal(job.retry("transient", false), false);
});

test("retry floor does not shorten a physical request or admit an answer at the job deadline", async t => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const job = new NoteJob(config);
  assert.deepEqual(await job.request("segment", "replay", async () => {
    now = job.deadline - 1;
    return { text: "complete" };
  }, text => [text]), ["complete"]);
  await assert.rejects(job.request("segment", "transcript", async () => {
    now = job.deadline;
    return { text: "complete" };
  }, text => [text]), new NoteFailure("deadline"));
  assert.equal(job.attempts.length, 2);
});

test("repacking after a retry decision cannot sneak a dispatch under the time floor", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const events = [];
  const job = new NoteJob(config, { onAttemptStart: id => events.push(id) });
  const fail = async () => ({ text: "invalid" });
  await assert.rejects(job.request("segment", "replay", fail, () => undefined), { kind: "format" });
  now = job.deadline - 60_000;
  assert.ok(job.retry("format", false));
  now++;
  await assert.rejects(job.request("segment", "transcript", () => assert.fail("must not send"), () => []),
    { kind: "format" });
  assert.equal(events.length, 1);
  assert.equal(job.attempts.length, 1);
  assert.equal(job.attempts[0].request_id, events[0]);
});
