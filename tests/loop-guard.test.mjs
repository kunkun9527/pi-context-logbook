import { test } from "node:test";
import assert from "node:assert/strict";
import { registerLoopGuard as ext, Tracker, canonical, WARN, ABORT } from "../src/loop-guard.ts";

test("canonical ignores key order and undefined", () => {
  assert.equal(canonical({ b: 1, a: [1, { d: 2, c: undefined }] }), canonical({ a: [1, { d: 2 }], b: 1 }));
});

test("tracker: warn at 3, abort at 5, reset on a different call", () => {
  const t = new Tracker();
  const seq = [1, 2, 3, 4, 5].map(() => t.note("bash", { command: "ls" }));
  assert.deepEqual(seq, ["none", "none", "warn", "warn", "abort"]);
  assert.equal(t.note("bash", { command: "pwd" }), "none");
  assert.equal(t.count, 1);
});

function harness() {
  const handlers = {};
  let on = true;
  const reset = ext({ on: (name, fn) => (handlers[name] = fn) }, () => on);
  let aborted = 0;
  const ctx = { hasUI: false, abort: () => aborted++ };
  return { handlers, ctx, aborted: () => aborted, // Like the settings panel in index.ts: reset when the switch changes.
    setOn: (v) => {
      if (v !== on) reset();
      on = v;
    },
  };
}

test("extension: switched off, no warning and no block; the streak restarts when switched back on", async () => {
  const { handlers, ctx, aborted, setOn } = harness();
  const call = (id) => handlers.tool_call({ toolName: "bash", toolCallId: id, input: {} }, ctx);
  const result = (id) => handlers.tool_result({ toolName: "bash", toolCallId: id, content: [{ type: "text", text: "x" }] });
  for (let i = 0; i < 4; i++) await call(`a${i}`);
  setOn(false);
  for (let i = 0; i < ABORT + 2; i++) {
    assert.equal(await call(`o${i}`), undefined);
    assert.equal(await result(`o${i}`), undefined);
  }
  assert.equal(aborted(), 0);
  setOn(true);
  // 4 before + 1 would be the 5th; switching off reset the streak, so this is the 1st.
  assert.equal(await call("b0"), undefined);
  assert.equal(await result("b0"), undefined);
});

test("extension: switched off and back on with no call in between, the streak still restarts", async () => {
  const { handlers, ctx, setOn } = harness();
  const call = (id) => handlers.tool_call({ toolName: "bash", toolCallId: id, input: {} }, ctx);
  for (let i = 0; i < ABORT - 1; i++) await call(`a${i}`);
  setOn(false);
  setOn(true);
  assert.equal(await call("b0"), undefined);
});

test("extension: switched off while a warned call runs, no warning is appended", async () => {
  const { handlers, ctx, setOn } = harness();
  const call = (id) => handlers.tool_call({ toolName: "bash", toolCallId: id, input: {} }, ctx);
  for (let i = 0; i < WARN; i++) await call(`a${i}`);
  setOn(false);
  assert.equal(await handlers.tool_result({ toolName: "bash", toolCallId: `a${WARN - 1}`, content: [{ type: "text", text: "x" }] }), undefined);
});

test("extension: warning at WARN; at ABORT refused with reason and terminate; abort only if repeated again", async () => {
  const { handlers, ctx, aborted } = harness();
  const results = [];
  for (let i = 1; i <= ABORT; i++) {
    const r = await handlers.tool_call({ toolName: "read", toolCallId: `c${i}`, input: { path: "a.txt" } }, ctx);
    results.push(r);
    if (!r) {
      const out = await handlers.tool_result({ toolName: "read", toolCallId: `c${i}`, content: [{ type: "text", text: "x" }] });
      if (i >= WARN) assert.match(out.content.at(-1).text, /CONSECUTIVE identical `read`/);
      else assert.equal(out, undefined);
    }
  }
  assert.equal(results.at(-1).block, true);
  assert.equal(results.at(-1).terminate, true);
  assert.match(results.at(-1).reason, /BLOCKED/);
  // No abort yet: an aborted signal would replace the reason with "Operation aborted".
  assert.equal(aborted(), 0);
  const again = await handlers.tool_call({ toolName: "read", toolCallId: "c6", input: { path: "a.txt" } }, ctx);
  assert.equal(again.block, true);
  assert.equal(aborted(), 1);
  // Count restarts after the hard abort.
  assert.equal(await handlers.tool_call({ toolName: "read", toolCallId: "c7", input: { path: "a.txt" } }, ctx), undefined);
});

test("extension: switching branch (/tree) resets the count", async () => {
  const { handlers, ctx } = harness();
  for (let i = 0; i < 4; i++) await handlers.tool_call({ toolName: "bash", toolCallId: `t${i}`, input: {} }, ctx);
  await handlers.session_tree({}, ctx);
  assert.equal(await handlers.tool_call({ toolName: "bash", toolCallId: "t9", input: {} }, ctx), undefined);
});

test("extension: nested calls are not counted; user input resets", async () => {
  const { handlers, ctx } = harness();
  for (let i = 0; i < 10; i++) {
    assert.equal(await handlers.tool_call({ toolName: "bash", toolCallId: `n${i}`, parentToolCallId: "p", input: {} }, ctx), undefined);
  }
  for (let i = 0; i < 4; i++) await handlers.tool_call({ toolName: "bash", toolCallId: `t${i}`, input: {} }, ctx);
  await handlers.input({ source: "interactive", text: "继续" }, ctx);
  assert.equal(await handlers.tool_call({ toolName: "bash", toolCallId: "t9", input: {} }, ctx), undefined);
});
