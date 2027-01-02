import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { failureKind, NoteFailure, NoteJob, NotSent, publicFailureReason } from "../src/job.ts";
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
test("abort and deadline bound even noncooperative transports; no signal listener left", async t => {
  for (const abort of [true, false]) {
    await t.test(abort ? "caller abort" : "job deadline", async t => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
      const ctrl = new AbortController();
      const job = new NoteJob({ ...DEFAULT_CONFIG, jobTimeoutMs: 60 });
      let requestSignal;
      const pending = job.request("segment", "transcript", signal => {
        requestSignal = signal;
        return new Promise(() => {});
      }, parse, ctrl.signal);
      assert.ok(requestSignal, "start the physical request before advancing the deadline");
      if (abort) {
        ctrl.abort("secret");
      } else {
        t.mock.timers.tick(59);
        assert.equal(requestSignal.aborted, false);
        assert.equal(job.attempts.length, 0);
        t.mock.timers.tick(1);
        assert.equal(requestSignal.aborted, true);
      }
      await assert.rejects(pending, abort ? /aborted/ : /deadline/);
      assert.equal(getEventListeners(ctrl.signal, "abort").length, 0);
      assert.equal(getEventListeners(requestSignal, "abort").length, 0);
      assert.equal(job.attempts.length, 1);
      assert.equal(job.attempts[0].usage, null);
      await assert.rejects(job.request("segment", "replay", () => assert.fail("late send"), parse, ctrl.signal));
      assert.equal(job.attempts.length, 1);
    });
  }
});

test("a deadline already reached before dispatch does not start or charge a request", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const job = new NoteJob({ ...DEFAULT_CONFIG, jobTimeoutMs: 60 });
  const ctrl = new AbortController();
  t.mock.timers.tick(60);
  await assert.rejects(job.request("segment", "transcript",
    () => assert.fail("deadline reached: do not send"), parse, ctrl.signal), { kind: "deadline" });
  assert.equal(job.attempts.length, 0);
  assert.equal(getEventListeners(ctrl.signal, "abort").length, 0);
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

test("premature stream termination is transient, not a generic stream error", () => {
  const disconnect = "stream disconnected before completion: stream closed before response.completed";
  for (const error of [
    disconnect, `stream error: ${disconnect}`,
    `Error Code stream_error: ${disconnect}`, `Error Code undefined: ${disconnect}`,
    "stream error: stream closed before response.completed", "WebSocket stream closed before response.completed",
    "OpenAI Responses stream ended before a terminal response event",
    new Error(disconnect), { status: 200, message: disconnect },
  ]) assert.equal(failureKind(error), "transient", String(error));

  for (const error of [
    "stream error: unable to authenticate",
    "stream closed after response.completed",
    `Error Code invalid_api_key: ${disconnect}`,
    `Error Code insufficient_quota: ${disconnect}`,
    `The configuration contains the text "${disconnect}"`,
    { status: 401, message: disconnect }, "",
  ]) assert.equal(failureKind(error), "error", String(error));
  assert.equal(failureKind(Object.assign(new Error(disconnect), { name: "AbortError" })), "aborted");
  assert.equal(failureKind(`context_length_exceeded: ${disconnect}`), "window");
});

test("the SDK carries stream termination as an error message without an HTTP status", async () => {
  const { stream } = await import("@earendil-works/pi-ai/api/openai-responses");
  const model = {
    api: "openai-responses", id: "example", provider: "openai", baseUrl: "https://example.invalid/v1",
    reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 4096,
  };
  const context = { messages: [{ role: "user", content: "Make a note.", timestamp: 1 }] };
  const cutoff = "stream disconnected before completion: stream closed before response.completed";
  for (const [frame, expected] of [
    [{ type: "error", message: cutoff }, `Error Code undefined: ${cutoff}`],
    [{ type: "error", code: "stream_error", message: cutoff }, `Error Code stream_error: ${cutoff}`],
    [undefined, "OpenAI Responses stream ended before a terminal response event"],
  ]) {
    let sends = 0;
    const result = await stream(model, context, {
      apiKey: "synthetic-test-credential",
      maxRetries: 0,
      fetch: async () => {
        sends++;
        return new Response(frame ? `data: ${JSON.stringify(frame)}\n\n` : "", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    }).result();
    assert.equal(sends, 1);
    assert.equal(result.stopReason, "error");
    assert.equal(result.errorMessage, expected);
    assert.equal(result.status, undefined);
    assert.equal(failureKind(result.errorMessage), "transient");
  }
});

test("explicit authentication failures take precedence over status-like body text", () => {
  assert.equal(failureKind({ status: 401, message: "login timed out" }), "error");
  assert.equal(failureKind({ status: 403, message: "denied: 429" }), "error");
  assert.equal(failureKind({ status: 403, message: "context window" }), "error");
  assert.equal(failureKind({ status: 400, message: "context length exceeded" }), "window");
  assert.equal(failureKind({ status: 429, message: "denied" }), "transient");
  assert.equal(failureKind({ status: 200, message: "stream disconnected before completion" }), "transient");
});
