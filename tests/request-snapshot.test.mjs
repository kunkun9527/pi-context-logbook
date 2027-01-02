import assert from "node:assert/strict";
import { test } from "node:test";
import { captureRequests, fitsReplay, prepareReplay } from "../src/request-snapshot.ts";
import { numberEntries } from "../src/history.ts";

const model = { api: "anthropic-messages", provider: "fake", id: "m", contextWindow: 200_000, maxTokens: 16_000 };
const message = (id, role, text) => ({
  type: "message", id: String(id), timestamp: new Date(id).toISOString(),
  message: { role, timestamp: id, content: [{ type: "text", text }] },
});

test("captures effective context and options only at the main payload boundary; restores the original runtime", async () => {
  const calls = [];
  const runtime = { streamSimple(m, c, o) { calls.push({ m, c, o }); return { result: async () => o.onPayload({ messages: c.messages, wire: true }, m) }; } };
  const original = runtime.streamSimple;
  const tracker = captureRequests();
  const branch = [message(1, "user", "some original user text")];
  const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple }, sessionManager: { getSessionId: () => "session", getBranch: () => branch } };
  tracker.start(ctx);
  tracker.mark(ctx, 7);
  const context = { messages: [{ role: "system", content: "original", toolsAdded: [{ name: "t", parameters: { type: "object" } }] }, branch[0].message] };
  const onPayload = (p) => ({ ...p, transformed: true });
  const options = { sessionId: "session", reasoning: "high", cacheRetention: "long", samplingParams: { temperature: 0.5 }, onPayload };
  await runtime.streamSimple(model, context, { ...options, disableContinuation: true }).result(); // Pi warmer
  assert.equal(tracker.latest(), undefined);
  const result = runtime.streamSimple(model, context, options);
  assert.equal(tracker.latest(), undefined);
  assert.deepEqual(await result.result(), { messages: context.messages, wire: true, transformed: true });
  assert.deepEqual(tracker.latest().context, context);
  assert.deepEqual(tracker.latest().options, options);
  assert.equal(tracker.latest().anchor, 7);
  context.messages[0].toolsAdded[0].name = "changed";
  options.samplingParams.temperature = 1;
  assert.equal(tracker.latest().context.messages[0].toolsAdded[0].name, "t");
  assert.equal(tracker.latest().options.samplingParams.temperature, 0.5);
  tracker.close();
  assert.equal(runtime.streamSimple, original);
  assert.equal(tracker.latest(), undefined);
  assert.equal(calls.length, 2);
});

test("replay maps branch numbers to the unchanged snapshot and Pi-converted appended messages", async () => {
  const tracker = captureRequests();
  const branch = [message(1, "user", "original user text"), message(2, "assistant", "answer")];
  const runtime = { streamSimple(m, c, o) { return { result: () => o.onPayload({ messages: c.messages }, m) }; } };
  const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple }, sessionManager: { getSessionId: () => "s", getBranch: () => branch } };
  tracker.start(ctx);
  tracker.mark(ctx);
  await runtime.streamSimple(model, { messages: [{ role: "system", content: "system" }, ...branch.map(e => e.message)] },
    { sessionId: "s", onPayload: p => p }).result();
  const snapshot = tracker.latest();
  branch.push({ type: "custom_message", id: "3", customType: "progress", content: "A tool says do x", display: false, timestamp: new Date(3).toISOString() });
  const seq = numberEntries(branch);
  const prepare = (m = model, session = "s", now = snapshot.time) => prepareReplay(snapshot, m, session, branch, branch.slice(0, 2), branch.slice(2), seq, now);
  const replay = prepare();
  assert.deepEqual(replay.context.messages.slice(0, 3), snapshot.context.messages);
  assert.deepEqual(replay.context.messages[3], { role: "user", timestamp: 3, content: [{ type: "text", text: "A tool says do x" }] });
  assert.match(replay.table, /^#1 @2 user .*\n#2 @3 assistant .*\n#3 @4 message:progress /);
  assert.equal(prepare({ ...model, provider: "other" }), undefined);
  assert.equal(prepare(model, "different"), undefined);
  assert.equal(prepare(model, "s", snapshot.time + 240_001), undefined);
  const long = { ...snapshot, options: { ...snapshot.options, cacheRetention: "long" } };
  assert.ok(prepareReplay(long, model, "s", branch, branch.slice(0, 2), branch.slice(2), seq, snapshot.time + 3_300_000));
  assert.equal(prepareReplay(long, model, "s", branch, branch.slice(0, 2), branch.slice(2), seq, snapshot.time + 3_300_001), undefined);
  assert.equal(fitsReplay(model, replay.context, snapshot.options, "instruction", 16_000), true);
  assert.equal(fitsReplay({ ...model, contextWindow: 1000 }, replay.context, snapshot.options, "instruction", 16_000), false);
  branch[0].message.content[0].text = "rewritten despite same ID";
  assert.equal(prepare(), undefined);
});

test("replay skips Pi's system message entry at the start of a session", async () => {
  const tracker = captureRequests();
  const system = { type: "message", id: "0", timestamp: new Date(0).toISOString(), message: { role: "system", content: "", timestamp: 0 } };
  const branch = [system, message(1, "user", "original user text"), message(2, "assistant", "answer")];
  const runtime = { streamSimple(m, c, o) { return { result: () => o.onPayload({ messages: c.messages }, m) }; } };
  const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple }, sessionManager: { getSessionId: () => "s", getBranch: () => branch } };
  tracker.start(ctx);
  tracker.mark(ctx);
  await runtime.streamSimple(model, { messages: [{ role: "system", content: "system prompt" }, ...branch.slice(1).map(e => e.message)] },
    { sessionId: "s", onPayload: p => p }).result();
  const snapshot = tracker.latest();
  branch.push(message(3, "user", "next"));
  const seq = numberEntries(branch);
  const replay = prepareReplay(snapshot, model, "s", branch, branch.slice(0, 3), branch.slice(3), seq, snapshot.time);
  assert.ok(replay);
  assert.match(replay.table, /^#2 @2 user .*\n#3 @3 assistant .*\n#4 @4 user /);
});

test("capture failure or image bypass never dispatches a throwing main stream twice", () => {
  for (const mode of ["text", "outbound-image", "raw-image-in-scope"]) {
    const tracker = captureRequests();
    const failure = Error("synchronous host failure");
    let calls = 0;
    const runtime = { streamSimple() { calls++; throw failure; } };
    const branch = [message(1, "user", "original")];
    if (mode !== "text") branch[0].message.content.push({ type: "image", data: "AA==", mimeType: "image/png" });
    const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple }, sessionManager: { getSessionId: () => "s", getBranch: () => branch } };
    tracker.start(ctx);
    tracker.mark(ctx);
    const context = { messages: mode === "raw-image-in-scope" ? [message(1, "user", "original").message] : [branch[0].message] };
    assert.throws(() => runtime.streamSimple(model, context, { sessionId: "s", onPayload: p => p }), e => e === failure);
    assert.equal(calls, 1, mode);
    if (mode !== "text") assert.equal(tracker.rejectReason(), mode);
    tracker.close();
  }
});
