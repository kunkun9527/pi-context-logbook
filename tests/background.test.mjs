// Background compaction in index.ts, driven through a fake Pi: start at the
// trigger, switch in at a safe point, catch-up round, backstop, staleness.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import extension from "../index.ts";
import { planCompaction } from "../src/compact.ts";

const dir = mkdtempSync(join(tmpdir(), "ctxb-bg-"));
process.env.PI_CODING_AGENT_DIR = dir;
writeFileSync(join(dir, "context-logbook.json"), JSON.stringify({ triggerTokens: 20_000, hardTokens: 40_000, model: "fake/m", keepRecentTokens: 2_000, carryTokens: 1_000 }), "utf8");

let clock = Date.parse("2026-12-08T00:00:00Z");
let nextId = 0;
const iso = (t) => new Date(t).toISOString();
function msg(message) {
  const t = (clock += 1000);
  return { type: "message", id: `e${++nextId}`, parentId: null, timestamp: iso(t), message: { ...message, timestamp: t } };
}
const user = (text) => msg({ role: "user", content: [{ type: "text", text }] });
const assistant = (parts) => msg({ role: "assistant", content: parts, stopReason: "stop", usage: {}, api: "x", provider: "x", model: "x" });
const toolResult = (text) => msg({ role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text }], isError: false });
function turns(n, pad = 400) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    out.push(user(`第${i}轮问题`));
    out.push(assistant([{ type: "toolCall", id: "c", name: "bash", arguments: { command: `ls dir${i}` } }]));
    out.push(toolResult(`输出${i} `.repeat(pad)));
    out.push(assistant([{ type: "text", text: `第${i}轮完成` }]));
  }
  return out;
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

function harness({ tokens = 25_000 } = {}) {
  const handlers = {};
  const pi = {
    on: (name, fn) => (handlers[name] ??= []).push(fn),
    registerTool() {},
    registerCommand() {},
    sendUserMessage() {},
  };
  extension(pi);
  const fire = async (name, event, ctx) => {
    let out;
    for (const fn of handlers[name] ?? []) out = (await fn(event, ctx)) ?? out;
    return out;
  };
  const branch = turns(6);
  const calls = []; // summary-model calls, resolved by the test
  const state = { tokens, idle: true, compacts: 0, compactSignal: undefined };
  const model = { id: "m", provider: "fake", contextWindow: 200_000 };
  const ctx = {
    hasUI: false,
    mode: "tui",
    model: { contextWindow: 1_000_000 },
    signal: undefined,
    getContextUsage: () => ({ tokens: state.tokens }),
    isIdle: () => state.idle,
    sessionManager: { getBranch: () => branch.slice(), getSessionId: () => "s" },
    modelRegistry: {
      find: () => model,
      complete: (_m, context) =>
        new Promise((resolve) => {
          calls.push({ prompt: context.messages[0].content[0].text, reply: (text) => resolve({ content: [{ type: "text", text }], stopReason: "stop", usage: undefined }) });
        }),
    },
    // Pi's ctx.compact(): asks session_before_compact, appends the entry, emits session_compact.
    compact: (options) => {
      state.compacts++;
      void (async () => {
        const res = await fire("session_before_compact", { reason: "manual", branchEntries: branch.slice(), customInstructions: options?.customInstructions, preparation: { tokensBefore: 1 }, signal: state.compactSignal ?? new AbortController().signal }, ctx);
        if (res?.compaction) {
          branch.push({ type: "compaction", id: `c${++nextId}`, parentId: null, timestamp: iso((clock += 1000)), ...res.compaction });
          await fire("session_compact", {}, ctx);
        }
        options?.onComplete?.();
      })();
    },
  };
  return { fire, ctx, branch, calls, state };
}

const reply = (seg, card = "卡") => `<segment>${seg}</segment><card>${card}</card>`;
const lastCompaction = (branch) => [...branch].reverse().find((e) => e.type === "compaction");

test("idle: starts in the background at the trigger, switches in at once when done", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  await h.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.calls.length, 1);
  assert.equal(h.state.compacts, 0); // nothing blocks while it runs
  h.calls[0].reply(reply("后台纪要"));
  await flush();
  assert.equal(h.state.compacts, 1);
  assert.equal(h.calls.length, 1); // no new messages: no catch-up round
  const c = lastCompaction(h.branch);
  assert.match(c.summary, /后台纪要/);
  assert.equal(typeof c.details.cutoff, "number");
});

test("run: messages added meanwhile get one catch-up round; switched in at the next turn_end", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  await h.fire("agent_settled", { aborted: false }, h.ctx);
  // The user sends a message; a run adds steps while the summary model is busy.
  h.state.idle = false;
  h.branch.push(...turns(3, 1500));
  h.calls[0].reply(reply("第一轮"));
  await flush();
  assert.equal(h.calls.length, 2); // catch-up over the new messages
  assert.match(h.calls[1].prompt, /## Existing notes[\s\S]*第一轮/);
  h.calls[1].reply(reply("追赶轮", "新卡"));
  await flush();
  assert.equal(h.state.compacts, 0); // not idle: never ctx.compact() during a run
  const res = await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx);
  const entry = res.entries.at(-1);
  assert.equal(entry.type, "compaction");
  assert.deepEqual(entry.details.segments.map((s) => s.text), ["第一轮", "追赶轮"]);
  assert.match(entry.details.card, /^新卡/);
  // The kept tail is back to keepRecentTokens: the same cut as a fresh compaction now.
  assert.equal(entry.firstKeptEntryId, planCompaction(h.branch, 2_000).firstKeptEntryId);
});

test("run: at hardTokens a running background job is awaited, not duplicated", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  h.state.idle = false;
  await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx); // 25K ≥ trigger: starts
  assert.equal(h.calls.length, 1);
  h.state.tokens = 45_000;
  const pending = h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx);
  await flush();
  assert.equal(h.calls.length, 1);
  h.calls[0].reply(reply("后台"));
  const res = await pending;
  assert.equal(res.entries.at(-1).type, "compaction");
  assert.equal(h.calls.length, 1);
});

test("/compact with instructions ignores a background result and writes its own", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  h.state.idle = false;
  await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx);
  h.calls[0].reply(reply("后台"));
  await flush();
  h.ctx.compact({ customInstructions: "重点记测试结果" });
  await flush();
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1].prompt, /重点记测试结果/);
  h.calls[1].reply(reply("手动"));
  await flush();
  assert.match(lastCompaction(h.branch).summary, /手动/);
  assert.doesNotMatch(lastCompaction(h.branch).summary, /后台/);
  // The used-up background result is not applied afterwards.
  assert.equal(await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx), undefined);
});

test("a result made stale by another compaction is dropped", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  h.state.idle = false;
  await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx);
  h.calls[0].reply(reply("后台"));
  await flush();
  // Pi's own compaction (e.g. by another extension) lands first.
  h.branch.push({ type: "compaction", id: "foreign", parentId: null, timestamp: iso((clock += 1000)), summary: "别人", firstKeptEntryId: h.branch[20].id, tokensBefore: 1 });
  await h.fire("session_compact", {}, h.ctx);
  h.state.tokens = 5_000;
  assert.equal(await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx), undefined);
});

test("cancelling a compaction that waits for the background job also cancels the job", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  await h.fire("agent_settled", { aborted: false }, h.ctx);
  const ctrl = new AbortController();
  h.state.compactSignal = ctrl.signal;
  h.ctx.compact(); // e.g. /compact while the job runs: waits for it
  await flush();
  ctrl.abort(); // user presses Esc
  await flush();
  h.calls[0].reply(reply("后台"));
  await flush();
  assert.equal(lastCompaction(h.branch), undefined); // not switched in later
  h.state.idle = false;
  assert.equal(await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx), undefined);
});

test("idle: a result finishing while a prompt is in preflight waits for the run's first turn_end", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  await h.fire("agent_settled", { aborted: false }, h.ctx);
  await h.fire("input", { text: "下一步", source: "interactive" }, h.ctx); // isIdle() still true
  h.calls[0].reply(reply("后台"));
  await flush();
  assert.equal(h.state.compacts, 0); // no ctx.compact() racing the starting run
  await h.fire("agent_start", {}, h.ctx);
  h.state.idle = false;
  const res = await h.fire("turn_end", { outcome: "completed", entries: [] }, h.ctx);
  assert.equal(res.entries.at(-1).type, "compaction");
});

test("agent_settled: a stale result is dropped and a new background job starts", async () => {
  const h = harness();
  await h.fire("session_start", {}, h.ctx);
  await h.fire("agent_settled", { aborted: false }, h.ctx);
  await h.fire("input", { text: "x", source: "interactive" }, h.ctx); // keeps the result from switching in
  h.calls[0].reply(reply("后台"));
  await flush();
  assert.equal(h.state.compacts, 0);
  // The cut is no longer on the branch (e.g. the branch was rewritten).
  h.branch.splice(0, h.branch.length, ...turns(6));
  await h.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.calls.length, 2);
});
