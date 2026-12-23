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
    export const estimateTokens = m => {
      if (typeof m.content === "string") return Math.ceil(m.content.length / 4);
      return Math.ceil((m.content || []).reduce((n, b) => n + (b.type === "image" ? 4800 : (b.text || "").length), 0) / 4);
    };
    export const findCutPoint = (xs, start) => ({ firstKeptEntryIndex: Math.max(start, xs.length - 1) });
    export const findTurnStartIndex = (_, i) => i;
    export const getSelectListTheme = null, getSettingsListTheme = null;
  `],
  ["@earendil-works/pi-ai", "export const clampThinkingLevel = (_, level) => level;"],
  ["typebox", "export const Type = new Proxy({}, { get: () => x => x });"],
  ["minisearch", "export default class MiniSearch {}"],
  ["@earendil-works/pi-tui", "export const Container=null, Input=null, SelectList=null, SettingsList=null, Text=null, fuzzyFilter=null, getKeybindings=null;"],
]);
const loader = registerHooks({
  resolve(name, ctx, next) {
    if (peers.has(name)) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(peers.get(name)) };
    return next(name, ctx);
  },
});
const { default: logbook } = await import("../index.ts");
const { DETAILS_KIND } = await import("../src/state.ts");
loader.deregister();

test("automatic turn_end skips unshrinkable image-in-tail spins and backs off exponentially on consecutive failures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "logbook-gain-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "context-logbook.json"), JSON.stringify({
    triggerTokens: 150000, hardTokens: 150000, keepRecentTokens: 5000, carryTokens: 4000, model: "mock/m",
  }));

  const events = new Map();
  let now = 0, calls = 0, fail = false;
  logbook({ on(k, f) { events.set(k, [...(events.get(k) ?? []), f]); }, registerCommand() {}, registerTool() {} }, undefined, () => now);

  const model = { api: "openai-completions", provider: "mock", id: "m", maxTokens: 4096, contextWindow: 1_000_000 };
  const branch = [
    { type: "message", id: "e0", parentId: null, timestamp: new Date(1000).toISOString(),
      message: { role: "user", content: "old ".repeat(200), timestamp: 1000 } },
    { type: "compaction", id: "c1", parentId: "e0", firstKeptEntryId: "e1", timestamp: new Date(2000).toISOString(),
      summary: "prior", details: { kind: DETAILS_KIND, v: 1, segments: [{ id: 1, from: 1, to: 1, text: "[#1] prior" }], card: "c", nextId: 2 } },
    // Tiny text entry followed by an image kept in tail (provider reports 200K due to image).
    { type: "message", id: "e1", parentId: "c1", timestamp: new Date(3000).toISOString(),
      message: { role: "user", content: "tiny turn", timestamp: 3000 } },
    { type: "message", id: "e2", parentId: "e1", timestamp: new Date(4000).toISOString(),
      message: { role: "toolResult", content: [{ type: "image", data: "YQ==", mimeType: "image/png" }], timestamp: 4000 } },
  ];
  const ctx = {
    model, hasUI: false, mode: "print", isIdle: () => false,
    modelRegistry: {
      find: () => model,
      async complete() {
        calls++;
        return { stopReason: fail ? "error" : "stop",
          content: [{ type: "text", text: '<segment><item sources="2-3">Note with #4 rebar</item></segment><card><sources>1-4</sources>Card #2025</card>' }] };
      },
    },
    getContextUsage: () => ({ tokens: 200_000 }),
    sessionManager: { getSessionId: () => "pi", getBranch: () => branch.slice() },
  };
  async function fire(name, e = {}) {
    let result;
    for (const f of events.get(name) ?? []) result = await f(e, ctx) ?? result;
    return result;
  }
  await fire("session_start");
  // Image is in kept tail, compressible prefix is only "tiny turn" (< carryTokens 4000): must NOT spin!
  assert.equal(await fire("turn_end", { outcome: "completed", entries: [] }), undefined);
  assert.equal(calls, 0);

  // Add a real turn after the image so the image itself enters compressible entries -> must compact!
  branch.push({ type: "message", id: "e3", parentId: "e2", timestamp: new Date(5000).toISOString(),
    message: { role: "user", content: "next turn", timestamp: 5000 } });
  fail = true;
  // Failure #1 at t=0 -> 60s cooldown.
  await fire("turn_end", { outcome: "completed", entries: [] });
  assert.equal(calls, 1);
  now = 59_999;
  await fire("turn_end", { outcome: "completed", entries: [] });
  assert.equal(calls, 1);

  // Failure #2 at t=60_000 -> 120s cooldown (next retry at 180_000).
  now = 60_000;
  branch.push({ type: "message", id: "e4", parentId: "e3", timestamp: new Date(6000).toISOString(),
    message: { role: "user", content: "another turn", timestamp: 6000 } });
  await fire("turn_end", { outcome: "completed", entries: [] });
  assert.equal(calls, 2);
  now = 179_999;
  await fire("turn_end", { outcome: "completed", entries: [] });
  assert.equal(calls, 2, "second failure backs off to 120s");

  // Succeeds at t=180_000 and resets backoff.
  now = 180_000;
  fail = false;
  branch.push({ type: "message", id: "e5", parentId: "e4", timestamp: new Date(7000).toISOString(),
    message: { role: "user", content: "final turn", timestamp: 7000 } });
  const applied = await fire("turn_end", { outcome: "completed", entries: [] });
  assert.equal(applied?.entries?.at(-1)?.type, "compaction");
  assert.equal(calls, 3);
  await fire("session_shutdown");
});
