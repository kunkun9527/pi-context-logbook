import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { effectiveWindow, windowPolicy } from "../src/window-budget.ts";

const main = { provider: "fake", id: "group/model", contextWindow: 128_000 };
const reserve = 16_384;
function dirs(t) {
  const root = mkdtempSync(join(tmpdir(), "logbook-window-"));
  const global = join(root, "agent"), project = join(root, "project");
  mkdirSync(global);
  mkdirSync(join(project, ".pi"), { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = global;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const write = (dir, compaction) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction }));
  return { global, project, writeGlobal: value => write(global, value), writeProject: value => write(join(project, ".pi"), value) };
}

test("window matrix keeps large-window defaults and a real async lead below Pi's reserve", () => {
  for (const [window, trigger, hard] of [
    [128_000, 64_000, 96_000], [200_000, 100_000, 150_000], [256_000, 128_000, 192_000],
    [272_000, 136_000, 204_000], [400_000, 200_000, 300_000], [1_000_000, 200_000, 500_000],
  ]) {
    const b = effectiveWindow(DEFAULT_CONFIG, window, reserve);
    assert.deepEqual([b.trigger, b.hard, b.usableWindow], [trigger, hard, window - reserve]);
    for (const r of [0, 32_768, window / 2, window - 2, Number.MAX_SAFE_INTEGER]) {
      const s = effectiveWindow(DEFAULT_CONFIG, window, r);
      assert.ok(0 < s.trigger && s.trigger < s.hard && s.hard < s.usableWindow);
      assert.equal(s.hostUsableWindow, Math.max(0, window - r));
    }
  }
  const tiny = effectiveWindow(DEFAULT_CONFIG, 8192, reserve);
  assert.equal(tiny.hostUsableWindow, 0);
  assert.deepEqual([tiny.reserve, tiny.usableWindow, tiny.hard, tiny.trigger], [2048, 6144, 5376, 3584]);
  assert.equal(effectiveWindow(DEFAULT_CONFIG, 1_000_000, reserve).nearWindow, 750_000);
  const low = effectiveWindow({ triggerTokens: 22_500, hardTokens: 30_000 }, 128_000, reserve);
  assert.deepEqual([low.trigger, low.hard], [22_500, 30_000]);
  const unavailable = effectiveWindow(DEFAULT_CONFIG, undefined, reserve);
  assert.deepEqual([unavailable.trigger, unavailable.hard, unavailable.usableWindow], [200_000, 500_000, 0]);
});

test("legacy deep-merged reserve agrees with pinned Pi, exact model match, and session invalidation", t => {
  const d = dirs(t);
  d.writeGlobal({ reserveTokens: 40_000, modelOverrides: { "fake/group/model": { reserveTokens: 88_000 } } });
  d.writeProject({ reserveTokens: 50_000, modelOverrides: { "fake/group/model": { keepRecentTokens: 2048 } } });
  const legacy = windowPolicy(() => { throw Error("uninitialized"); });
  const pi = SettingsManager.create(d.project, d.global);
  for (const model of [main, { ...main, provider: "other" }, { ...main, id: "model" }]) {
    assert.equal(legacy.budget(DEFAULT_CONFIG, model, d.project).reserve, pi.getCompactionReserveTokens(model));
  }
  const read = () => legacy.budget(DEFAULT_CONFIG, main, d.project).reserve;
  assert.equal(read(), 88_000);
  d.writeProject({ modelOverrides: { "fake/group/model": { reserveTokens: 0 } } });
  assert.equal(read(), 88_000, "legacy settings are not re-read in a turn loop");
  legacy.reset();
  assert.equal(read(), 0, "project override of the same field");
  assert.equal(legacy.budget(DEFAULT_CONFIG, main, d.global).reserve, 88_000, "new project does not inherit old project settings");
  writeFileSync(join(d.global, "settings.json"), "{");
  d.writeProject({ reserveTokens: -9, modelOverrides: { "fake/group/model": { reserveTokens: "5" } } });
  legacy.reset();
  assert.equal(read(), reserve);
});

test("live host settings win, including an intentionally empty effective/trusted projection", t => {
  const d = dirs(t);
  d.writeProject({ modelOverrides: { "fake/group/model": { reserveTokens: 110_000 } } });
  const untrusted = SettingsManager.create(d.project, d.global, { projectTrusted: false });
  let live = untrusted.getSettings();
  const policy = windowPolicy(() => live);
  const read = () => policy.budget(DEFAULT_CONFIG, main, d.project);
  assert.equal(read().reserve, untrusted.getCompactionReserveTokens(main));
  assert.equal(read().reserve, reserve);
  live = { compaction: { reserveTokens: 0, modelOverrides: { "fake/group/model": { reserveTokens: 100_000 } } } };
  assert.deepEqual([read().usableWindow, read().hard, read().trigger], [28_000, 24_500, 16_333]);
  live = { compaction: { reserveTokens: 0 } };
  assert.equal(read().reserve, 0, "mid-session host updates are visible");
});

test("actual extension starts an async note at the effective threshold before its hard backstop; status reports it", async t => {
  const { project } = dirs(t);
  const handlers = new Map(), commands = new Map();
  extension({
    on(n, f) { handlers.set(n, [...(handlers.get(n) ?? []), f]); },
    registerTool() {}, registerCommand(n, c) { commands.set(n, c); },
    getSettings: () => ({ compaction: { reserveTokens: reserve } }),
  });
  const branch = Array.from({ length: 12 }, (_, i) => ({ type: "message", id: String(i), parentId: i ? String(i-1) : null,
    timestamp: new Date(1000 + i).toISOString(), message: { role: "user", content: " source".repeat(1000), timestamp: 1000+i } }));
  const answer = Promise.withResolvers();
  let calls = 0, usage = 63_999, notice = "";
  const model = { ...main, api: "openai-completions", maxTokens: 8192 };
  const ctx = {
    cwd: project, model, mode: "print", hasUI: false, isIdle: () => false,
    sessionManager: { getBranch: () => branch.slice(), getSessionId: () => "s" },
    getContextUsage: () => ({ tokens: usage }),
    modelRegistry: { find: () => model, complete() { calls++; return answer.promise; } },
    ui: { notify: s => { notice = s; } },
  };
  const fire = async (n, e = {}) => {
    let out; for (const f of handlers.get(n) ?? []) out = (await f(e, ctx)) ?? out; return out;
  };
  await fire("session_start");
  await commands.get("ctx-status").handler("", ctx);
  assert.match(notice, /trigger 64000 · hard 96000 \(narrowed from 200000\/500000; usable 111616, reserve 16384\)/);
  await fire("turn_end", { outcome: "completed", entries: [] });
  assert.equal(calls, 0);
  usage++;
  await fire("turn_end", { outcome: "completed", entries: [] });
  assert.equal(calls, 1, "nonblocking background job already dispatched at 64K");
  usage = 96_000;
  const hard = fire("turn_end", { outcome: "completed", entries: [] });
  answer.resolve({ stopReason: "stop", content: [{ type: "text", text: "<segment>note</segment><card>card</card>" }] });
  assert.equal((await hard)?.entries.at(-1)?.type, "compaction");
  assert.equal(calls, 1, "hard backstop waited for the same job");
  ctx.model = { ...model, contextWindow: 8192 };
  await commands.get("ctx-status").handler("", ctx);
  assert.match(notice, /Pi reserve 16384 leaves no schedulable window, local reserve 2048/);
  await fire("session_shutdown");
});
