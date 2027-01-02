import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";
import { registryCaller } from "../src/compact.ts";
import { DEFAULT_CONFIG, MODEL_THINKING_LEVELS, loadConfig, parseConfig } from "../src/config.ts";
import { NotSent } from "../src/job.ts";
import { openPanel } from "../src/panel.ts";

const dir = mkdtempSync(join(tmpdir(), "logbook-model-thinking-"));
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

const okReply = () => ({ stopReason: "stop", content: [{ type: "text", text: "<segment>ok</segment>" }] });

function model(overrides = {}) {
  return {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    api: "anthropic-messages",
    contextWindow: 200_000,
    maxTokens: 64_000,
    reasoning: true,
    ...overrides,
  };
}

test("config parses every valid modelThinking level and rejects invalid values", () => {
  assert.equal(DEFAULT_CONFIG.modelThinking, "default");
  for (const level of MODEL_THINKING_LEVELS) {
    const { config, warnings } = parseConfig({ modelThinking: level });
    assert.equal(config.modelThinking, level);
    assert.deepEqual(warnings, []);
  }
  const bad = parseConfig({ modelThinking: "turbo" });
  assert.equal(bad.config.modelThinking, "default");
  assert.match(bad.warnings.join(" "), /modelThinking/);
});

test("registryCaller keeps legacy complete() for default and uses streamSimple() for explicit levels", async () => {
  const m = model();
  const calls = [];
  const ctx = {
    model: m,
    sessionManager: { getBranch: () => [] },
    modelRegistry: {
      find: () => m,
      async complete(_m, _c, opts) { calls.push(["complete", opts]); return okReply(); },
      streamSimple(_m, _c, opts) { calls.push(["streamSimple", opts]); return { async result() { return okReply(); } }; },
    },
  };

  await registryCaller(ctx, m, undefined, "default")("sys", "usr", 16_000);
  await registryCaller(ctx, m, undefined, "off")("sys", "usr", 16_000);
  await registryCaller(ctx, m, undefined, "low")("sys", "usr", 16_000);
  await registryCaller(ctx, m, undefined, "high")("sys", "usr", 16_000);

  assert.equal(calls.length, 4);
  assert.equal(calls[0][0], "complete");
  assert.equal(calls[0][1].reasoning, undefined);
  assert.equal(calls[0][1].cacheRetention, "none");

  assert.equal(calls[1][0], "streamSimple");
  assert.equal(calls[1][1].reasoning, undefined);
  assert.equal(calls[1][1].cacheRetention, "none");
  assert.equal(calls[1][1].disableContinuation, true);

  assert.equal(calls[2][0], "streamSimple");
  assert.equal(calls[2][1].reasoning, "low");
  assert.equal(calls[2][1].cacheRetention, "none");
  assert.equal(calls[2][1].disableContinuation, true);

  assert.equal(calls[3][0], "streamSimple");
  assert.equal(calls[3][1].reasoning, "high");
  assert.equal(calls[3][1].cacheRetention, "none");
  assert.equal(calls[3][1].disableContinuation, true);
});

test("registryCaller omits reasoning on non-reasoning models, enforces thinking window fit, and falls back without streamSimple", async () => {
  const plain = model({ id: "plain-fast", reasoning: false });
  const simpleCalls = [];
  const plainCtx = {
    model: plain,
    sessionManager: { getBranch: () => [] },
    modelRegistry: {
      find: () => plain,
      streamSimple(_m, _c, opts) { simpleCalls.push(opts); return { async result() { return okReply(); } }; },
    },
  };
  await registryCaller(plainCtx, plain, undefined, "high")("sys", "usr", 16_000);
  assert.equal(simpleCalls.length, 1);
  assert.equal(simpleCalls[0].reasoning, undefined);

  const tight = model({ maxTokens: 1500 });
  let sentTight = false;
  const tightCtx = {
    model: tight,
    sessionManager: { getBranch: () => [] },
    modelRegistry: {
      find: () => tight,
      streamSimple() { sentTight = true; return { async result() { return okReply(); } }; },
    },
  };
  await assert.rejects(() => registryCaller(tightCtx, tight, undefined, "high")("sys", "usr", 16_000),
    err => err instanceof NotSent && err.kind === "window");
  assert.equal(sentTight, false);

  const m = model();
  const completeCalls = [];
  const legacyCtx = {
    model: m,
    sessionManager: { getBranch: () => [] },
    modelRegistry: {
      find: () => m,
      async complete(_m, _c, opts) { completeCalls.push(opts); return okReply(); },
    },
  };
  await registryCaller(legacyCtx, m, undefined, "low")("sys", "usr", 16_000);
  assert.equal(completeCalls.length, 1);
  assert.equal(completeCalls[0].reasoning, undefined);
  assert.equal(completeCalls[0].thinkingBudgets, undefined);
  assert.equal(completeCalls[0].cacheRetention, "none");
});

test("/ctx-status reports non-default modelThinking and /ctx-settings panel exposes and persists it", async () => {
  const cfgFile = join(dir, "context-logbook.json");
  writeFileSync(cfgFile, JSON.stringify({ model: "anthropic/claude-haiku-4-5", modelThinking: "low" }));
  const commands = {};
  const notices = [];
  extension({
    on() {},
    registerTool() {},
    registerCommand(name, def) { commands[name] = def; },
  });
  await commands["ctx-status"].handler("", {
    hasUI: true,
    model: model(),
    getContextUsage: () => ({ tokens: 12_000 }),
    sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
    modelRegistry: { find: () => model(), getAll: () => [model()] },
    ui: { notify: text => notices.push(text), setStatus() {} },
  });
  assert.match(notices[0], /model anthropic\/claude-haiku-4-5 \(thinking: low\)/);

  initTheme();
  let savedCfg;
  let capturedItems;
  await openPanel({
    modelRegistry: { getAll: () => [model()] },
    ui: {
      notify() {},
      async custom(factory) {
        const comp = factory({ requestRender() {} }, { fg: (_c, t) => t, bold: t => t }, {}, () => {});
        const rendered = comp.render(120).join("\n");
        assert.match(rendered, /Summary thinking/);
        // Navigate to Summary thinking (index 14: after Summary model at 13) and cycle low -> medium.
        for (let i = 0; i < 14; i++) comp.handleInput("\x1b[B");
        comp.handleInput("\r");
        capturedItems = rendered;
      },
    },
  }, next => { savedCfg = next; });
  assert.ok(capturedItems);
  assert.equal(savedCfg?.modelThinking, "medium");
  assert.equal(loadConfig(cfgFile).config.modelThinking, "medium");
  assert.equal(JSON.parse(readFileSync(cfgFile, "utf8")).modelThinking, "medium");
});

test("number editor uses minutes for idle timing and the real settings command changes live state", async () => {
  const cfgFile = join(dir, "context-logbook.json");
  writeFileSync(cfgFile, JSON.stringify({ idleMinutes: 29, compaction: true }));
  initTheme();
  const commands = {}, events = {}, notices = [], statuses = [];
  extension({
    on(name, cb) { (events[name] ??= []).push(cb); },
    registerTool() {},
    registerCommand(name, def) { commands[name] = def; },
  });
  const ctx = {
    hasUI: true, model: model(),
    getContextUsage: () => ({ tokens: 0 }),
    sessionManager: { getBranch: () => [], getSessionId: () => "s" },
    modelRegistry: { find: () => model(), getAll: () => [model()] },
    ui: {
      notify: text => notices.push(text), setStatus: (_key, text) => statuses.push(text),
      async custom(factory) {
        const comp = factory({ requestRender() {} }, { fg: (_c, t) => t, bold: t => t }, {}, () => {});
        // Idle minutes is the sixth row (index 5).
        for (let i = 0; i < 5; i++) comp.handleInput("\x1b[B");
        comp.handleInput("\r");
        assert.match(comp.render(120).join("\n"), /Minutes \(1–240\)/);
        comp.handleInput("\x1b"); // close numeric editor
        for (let i = 0; i < 5; i++) comp.handleInput("\x1b[A");
        comp.handleInput("\r"); // toggle live compaction
      },
    },
  };
  await commands["ctx-settings"].handler("", ctx);
  assert.equal(loadConfig(cfgFile).config.compaction, false);
  assert.equal(statuses.at(-1), "compaction off");
  const { parseTokens } = await import("../src/panel.ts");
  assert.deepEqual(parseTokens(" 20k ", "triggerTokens"), { value: 20000 });
  assert.deepEqual(parseTokens("2.5K", "keepRecentTokens"), { value: 2500 });
  assert.match(parseTokens("bad", "idleMinutes").error, /minutes/i);
  assert.match(parseTokens("241", "idleMinutes").error, /Range/);
  assert.deepEqual(parseTokens("29", "idleMinutes"), { value: 29 });
});
