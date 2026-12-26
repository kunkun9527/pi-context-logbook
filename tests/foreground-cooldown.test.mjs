import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const peers = new Map([
  ["@earendil-works/pi-coding-agent", `
    export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;
    export const convertToLlm = xs => xs;
    export const getLatestCompactionEntry = xs => xs.findLast(e => e.type === "compaction");
    export const estimateTokens = m => Math.ceil(m.content.length / 4);
    export const findCutPoint = xs => ({ firstKeptEntryIndex: xs.length - 1 });
    export const findTurnStartIndex = (_, i) => i;
    export const getSelectListTheme = null, getSettingsListTheme = null;
  `],
  ["@earendil-works/pi-ai", "export const clampThinkingLevel = (_, level) => level;"],
  ["typebox", "export const Type = new Proxy({}, { get: () => x => x });"],
  ["minisearch", "export default class MiniSearch {}"],
  ["@earendil-works/pi-tui", `
    export const Container=null, Input=null, SelectList=null, SettingsList=null,
      Text=null, fuzzyFilter=null, getKeybindings=null;
  `],
]);
const loader = registerHooks({
  resolve(name, ctx, next) {
    if (peers.has(name)) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(peers.get(name)) };
    return next(name, ctx);
  },
});
const { default: logbook } = await import("../index.ts");
loader.deregister();

test("foreground failure cools down growing branches without affecting live overflow", async t => {
  const dir = mkdtempSync(join(tmpdir(), "logbook-cooldown-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "context-logbook.json"), JSON.stringify({
    triggerTokens: 150000, hardTokens: 150000, model: "mock/m",
  }));
  const timers = [];
  const hooks = { onAttempt: row => timers.push(row) };
  const events = new Map();
  let now = 0, calls = 0, success = false;
  logbook({ on(k, f) { events.set(k, [...(events.get(k) ?? []), f]); },
    registerCommand() {}, registerTool() {} }, hooks, () => now);
  const model = { api: "openai-completions", provider: "mock", id: "m",
    maxTokens: 4096, contextWindow: 250000 };
  const branch = [];
  function grow() {
    const i = branch.length;
    branch.push({ type: "message", id: String(i), parentId: i ? String(i - 1) : null,
      timestamp: new Date(1000 + i).toISOString(),
      message: { role: "user", content: "source-".repeat(500), timestamp: 1000 + i } });
  }
  for (let i = 0; i < 8; i++) grow();
  const ctx = { model, hasUI: false, mode: "print", isIdle: () => false,
    modelRegistry: { find: () => model, async complete() {
      calls++;
      return { stopReason: success ? "stop" : "error",
        content: [{ type: "text", text: "<segment>#1 note</segment><card>task</card>" }] };
    } },
    getContextUsage: () => ({ tokens: 150000 }),
    sessionManager: { getSessionId: () => "pi", getBranch: () => branch.slice() } };
  async function fire(name, e = {}) {
    let result;
    for (const f of events.get(name) ?? []) result = await f(e, ctx) ?? result;
    return result;
  }
  const turn = () => fire("turn_end", { outcome: "completed", entries: [] });
  await fire("session_start");
  assert.equal(await turn(), undefined);
  const first = calls;
  assert.ok(first > 0);
  for (const ms of [1, 100, 5000, 10000, 20000, 30000, 40000, 50000, 59000, 59999]) {
    now = ms;
    grow();
    await fire("agent_settled", { aborted: false });
    assert.equal(await turn(), undefined);
    assert.equal(calls, first);
  }
  grow();
  assert.equal(await fire("session_before_compact", { reason: "overflow", branchEntries: branch.slice(),
    preparation: { tokensBefore: 150000 }, signal: new AbortController().signal }), undefined);
  assert.ok(calls > first, "real native overflow bypasses automatic cooldown and may fall back");
  const overflow = calls;
  grow();
  assert.equal((await fire("session_before_compact", { reason: "manual", branchEntries: branch.slice(),
    preparation: { tokensBefore: 150000 }, signal: new AbortController().signal }))?.cancel, true);
  assert.ok(calls > overflow, "manual runs may attempt even during the automatic cooldown");
  const manual = calls;
  grow();
  now = 60000;
  success = true;
  assert.equal((await turn())?.entries?.at(-1)?.type, "compaction");
  assert.ok(calls > overflow, "hard threshold retries at expiry");
  assert.ok(calls > manual, "another hard-triggered attempt actually ran");
  assert.equal(calls, timers.length, "one terminal accounting event per model call");
  await fire("session_shutdown");
});

test("foreground NotSent failures (e.g. window overflow on summary model) enter cooldown instead of spinning every turn", async t => {
  const dir = mkdtempSync(join(tmpdir(), "logbook-notsent-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "context-logbook.json"), JSON.stringify({
    triggerTokens: 150000, hardTokens: 150000, model: "mock/m",
  }));
  const notices = [];
  const events = new Map();
  let now = 0, findCalls = 0;
  logbook({ on(k, f) { events.set(k, [...(events.get(k) ?? []), f]); },
    registerCommand() {}, registerTool() {} }, undefined, () => now);
  const model = { api: "openai-completions", provider: "mock", id: "m",
    maxTokens: 4096, contextWindow: 250000 };
  const branch = [];
  function grow() {
    const i = branch.length;
    branch.push({ type: "message", id: String(i), parentId: i ? String(i - 1) : null,
      timestamp: new Date(1000 + i).toISOString(),
      message: { role: "user", content: "source-".repeat(500), timestamp: 1000 + i } });
  }
  for (let i = 0; i < 8; i++) grow();
  // Omitting modelRegistry.complete triggers NotSent("error") inside compact.ts.
  const ctx = { model, hasUI: true, ui: { notify(text, level) { notices.push({ text, level }); }, setStatus() {} },
    mode: "print", isIdle: () => false,
    modelRegistry: { find() { findCalls++; return model; } },
    getContextUsage: () => ({ tokens: 150000 }),
    sessionManager: { getSessionId: () => "pi-ns", getBranch: () => branch.slice() } };
  async function fire(name, e = {}) {
    let result;
    for (const f of events.get(name) ?? []) result = await f(e, ctx) ?? result;
    return result;
  }
  const turn = () => fire("turn_end", { outcome: "completed", entries: [] });
  await fire("session_start");
  assert.equal(await turn(), undefined);
  const firstFinds = findCalls;
  assert.ok(firstFinds > 0);
  assert.match(notices.at(-1)?.text ?? "", /\(error\)/);
  // Within the 60s cooldown window, growing turns must not spin-retry compaction.
  for (const ms of [1000, 10000, 30000, 59999]) {
    now = ms;
    grow();
    assert.equal(await turn(), undefined);
    assert.equal(findCalls, firstFinds);
  }
  // At 60s expiry, foreground retries once and doubles the cooldown to 120s.
  now = 60000;
  grow();
  assert.equal(await turn(), undefined);
  assert.ok(findCalls > firstFinds, "retries after first cooldown expires");
  const secondFinds = findCalls;
  now = 179999;
  grow();
  assert.equal(await turn(), undefined);
  assert.equal(findCalls, secondFinds, "second failure doubles cooldown to 120s");
  await fire("session_shutdown");
});
