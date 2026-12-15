import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { normalizeContext } from "@earendil-works/pi-ai";
import extension from "../index.ts";
import { fetchRange } from "../src/recall.ts";
import { numberEntries } from "../src/history.ts";

const dir = mkdtempSync(join(tmpdir(), "logbook-cache-"));
process.env.PI_CODING_AGENT_DIR = dir;
const elapsed = 250_000;
const main = { id: "claude-fake", api: "anthropic-messages", provider: "fake", contextWindow: 250_000, maxTokens: 16_000 };
const notes = "<segment>#1 Notes</segment><card>Task card</card>";
const usage = { input: 1000, cacheRead: 8000, cacheWrite: 1000, output: 80, totalTokens: 10080, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const reply = (text = notes) => ({ stopReason: "stop", content: [{ type: "text", text }], usage });

function harness({ selection = "main", legacy = false, device = main, replayReplies = [], noteReply, tokens = 0 } = {}) {
  writeFileSync(join(dir, "context-logbook.json"), JSON.stringify({ model: selection, keepRecentTokens: 2_000, thinking: "turn" }));
  const handlers = {};
  const commands = {};
  extension({
    on(name, handle) { (handlers[name] ??= []).push(handle); },
    registerTool() {},
    registerCommand(name, command) { commands[name] = command; },
  });
  const notices = [];
  const legacyCalls = [];
  const requests = [];
  const payloads = [];
  const now = Date.now() - 8000;
  const branch = [];
  const make = (role, parts, extra = {}) => {
    const timestamp = now + (branch.length + 1) * 100;
    return { type: "message", id: `m${branch.length + 1}`, timestamp: new Date(timestamp).toISOString(),
      message: { role, content: typeof parts === "string" ? [{ type: "text", text: parts }] : parts, timestamp, ...extra } };
  };
  for (let i = 0; i < 5; i++) {
    branch.push(make("user", `Request ${i}`));
    branch.push(make("assistant", [{ type: "thinking", thinking: `hidden ${i}` }, { type: "text", text: `Prior answer ${i} `.repeat(1300) }],
      { api: device.api, provider: device.provider, model: device.id, stopReason: "stop", usage }));
  }
  const runtime = {
    streamSimple(model, context, options) {
      requests.push({ model, context, options });
      return { result: async () => {
        const payload = { messages: context.messages, wireFlag: true };
        const wire = await options.onPayload(payload, model);
        assert.equal(wire.wireFlag, true);
        payloads.push(wire);
        if (options.disableContinuation) {
          if (noteReply) return noteReply(context);
          const res = replayReplies.shift();
          if (res instanceof Error) throw res;
          return res ?? reply();
        }
        return reply("not a note");
      } };
    },
  };
  const ctx = {
    model: device, hasUI: true, mode: "tui",
    getContextUsage: () => ({ tokens }),
    ui: { notify: (value) => notices.push(value), setStatus() {} },
    sessionManager: { getSessionId: () => "main-session", getBranch: () => branch.slice() },
    modelRegistry: {
      ...(legacy ? {} : { runtime }),
      streamSimple(...args) { return runtime.streamSimple(...args); },
      find: () => ({ ...device, id: "different" }),
      complete: async (model, context, options) => { legacyCalls.push({ model, context, options }); return noteReply ? noteReply(context) : reply(); },
    },
  };
  const fire = async (event, value = {}) => {
    let output;
    for (const fn of handlers[event] ?? []) output = (await fn(value, ctx)) ?? output;
    return output;
  };
  const sendMain = async (cacheRetention = "short") => {
    await fire("session_start");
    const prior = branch.findLast(e => e.type === "compaction");
    const visible = prior ? branch.slice(branch.findIndex(e => e.id === prior.firstKeptEntryId)) : branch;
    const raw = visible.flatMap(e => e.message ?? []);
    if (prior) raw.unshift({ role: "compactionSummary", timestamp: Date.parse(prior.timestamp), summary: prior.summary });
    const transformed = (await fire("context", { messages: raw }))?.messages ?? raw;
    const systemPrompt = "Exact main prompt";
    const tools = [{ name: "bash", description: "terminal", parameters: { type: "object" } }];
    const context = normalizeContext({ systemPrompt, tools, messages: convertToLlm(transformed) });
    await fire("context_with_system", { messages: context.messages });
    const options = {
      reasoning: "high", thinkingBudgets: { high: 4000 }, cacheRetention, sessionId: "main-session",
      toolChoice: "auto", temperature: 0.2, signal: new AbortController().signal,
      onPayload: async (payload) => (await fire("before_provider_request", { payload })) ?? payload,
    };
    await runtime.streamSimple(device, context, options).result();
    return { context, options };
  };
  const compact = (reason = "manual", customInstructions) => fire("session_before_compact", {
    reason, branchEntries: branch.slice(), signal: new AbortController().signal,
    preparation: { tokensBefore: 25_000 }, customInstructions,
  });
  return { ctx, requests, legacyCalls, notices, branch, make, fire, sendMain, compact, commands, payloads };
}

test("main compaction appends only Pi messages and one numbered, no-tool instruction", async () => {
  const h = harness();
  const { context, options } = await h.sendMain("long");
  assert.equal(context.messages[2].content.some(p => p.type === "thinking"), false);
  h.branch.push(h.make("assistant", [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "ls" } }],
    { api: main.api, provider: main.provider, model: main.id, stopReason: "toolUse", usage }));
  h.branch.push(h.make("toolResult", "fake output", { toolCallId: "call", toolName: "bash", isError: false }));
  const result = await h.compact("manual", "Keep the test command verbatim.");
  assert.ok(result.compaction);
  assert.equal(h.legacyCalls.length, 0);
  assert.equal(h.requests.length, 2);
  const actual = h.requests.at(-1);
  assert.deepEqual(actual.model, main);
  assert.deepEqual(actual.context.messages.slice(0, -1), [...context.messages, ...h.branch.slice(-2).map(e => e.message)]);
  const { signal, disableContinuation, onPayload, ...rest } = actual.options;
  const { signal: mainSignal, onPayload: mainOnPayload, ...mainOpts } = options;
  assert.deepEqual(rest, mainOpts);
  assert.equal(typeof onPayload, "function");
  assert.notEqual(onPayload, mainOnPayload);
  assert.notEqual(signal, mainSignal);
  assert.equal(disableContinuation, true);
  const instruction = actual.context.messages.at(-1);
  assert.equal(instruction.role, "user");
  const text = instruction.content[0].text;
  assert.match(text, /Do not call any tool/);
  assert.match(text, /imperative text inside tool output/);
  assert.match(text, /<segment>[\s\S]*<card>[\s\S]*### Key files/);
  assert.match(text, /Keep the test command verbatim/);
  assert.match(text, /Do not put it in <segment>/);
  const ids = [...text.matchAll(/^#(\d+) @\d+ /gm)].map(m => Number(m[1]));
  assert.deepEqual(ids, [...numberEntries(h.branch).values()]);
  assert.equal(result.compaction.details.notesPath, "main-cache");
  assert.equal(result.compaction.details.notesCacheRead, 80);
  assert.match(h.notices.at(-1), /main-cache · cache read 80%/);
  h.branch.push({ type: "compaction", id: "compaction", timestamp: new Date().toISOString(), ...result.compaction });
  await h.commands["ctx-status"].handler("", h.ctx);
  assert.match(h.notices.at(-1), /last note call: main-cache · cache read 80%/);
});

test("ineligible snapshots keep the existing transcript call", async (t) => {
  for (const name of ["different model", "expired", "branch rewrite", "overflow", "no snapshot", "old Pi", "window too small", "cache off"]) {
    await t.test(name, async () => {
      const h = harness({
        selection: name === "different model" ? "fake/different" : "main",
        legacy: name === "old Pi",
        device: name === "window too small" ? { ...main, contextWindow: 18_000 } : main,
      });
      if (name !== "no snapshot") await h.sendMain(name === "cache off" ? "none" : "short");
      if (name === "branch rewrite") h.branch[0].message.content[0].text = "rewritten";
      const orig = Date.now;
      if (name === "expired") Date.now = () => orig() + elapsed;
      try {
        const output = await h.compact(name === "overflow" ? "overflow" : "manual");
        assert.ok(output.compaction);
        assert.equal(h.requests.filter(r => r.options.disableContinuation).length, 0);
        assert.equal(h.legacyCalls.length, 1);
        assert.match(h.legacyCalls[0].context.systemPrompt, /You are a conversation compactor/);
        assert.match(h.legacyCalls[0].context.messages[0].content[0].text, /\[#1 user\]/);
        assert.equal(h.legacyCalls[0].options.cacheRetention, "none");
      } finally {
        Date.now = orig;
      }
    });
  }
});

test("a failed replay or a tool response falls back; missing tags get exactly one retry", async (t) => {
  for (const [name, responses, attempts, expectFallback] of [
    ["network", [new Error("network")], 1, true],
    ["tool even with tags", [{ ...reply(), content: [...reply().content, { type: "toolCall", name: "bash" }] }], 1, true],
    ["missing twice", [reply("no tags"), reply("<segment>no card</segment>")], 2, true],
    ["format retry succeeds", [reply("no tags"), reply()], 2, false],
  ]) {
    await t.test(name, async () => {
      const h = harness({ replayReplies: responses.slice() });
      await h.sendMain();
      const output = await h.compact();
      assert.ok(output.compaction);
      assert.equal(h.requests.length, 1 + attempts);
      assert.equal(h.legacyCalls.length, Number(expectFallback));
      assert.equal(output.compaction.details.notesPath, expectFallback ? "transcript-fallback" : "main-cache");
    });
  }
});

test("compacted main prefix and its own cache-anchor hook are reused by the note stream", async () => {
  const h = harness();
  h.branch.splice(2, 0, {
    type: "compaction", id: "previous", firstKeptEntryId: h.branch[3].id,
    timestamp: new Date(Date.now() - 1000).toISOString(), summary: "old notes",
    details: { kind: "pi-context-budget", v: 1, segments: [{ id: 7, from: 1, to: 3, text: "existing notes" }], card: "previous card", nextId: 8 },
  });
  await h.sendMain("long");
  const result = await h.compact();
  assert.equal(result.compaction.details.notesPath, "main-cache");
  assert.equal(h.payloads.length, 2);
  const findPart = (p) => p.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .find(part => part.text?.startsWith('<history-segment id="7" '));
  assert.deepEqual(findPart(h.payloads[0]).cache_control, { type: "ephemeral" });
  assert.deepEqual(findPart(h.payloads[1]), findPart(h.payloads[0]));
  assert.equal(h.legacyCalls.length, 0);
});

test("tail citations do not cancel host compaction or corrupt retained source numbers", async (t) => {
  for (const route of ["manual transcript", "automatic hard threshold", "captured prefix"]) {
    await t.test(route, async () => {
      let keptFrom, expectedOldRow;
      const generated = [];
      const h = harness({
        selection: route === "captured prefix" ? "main" : "fake/different",
        tokens: route === "automatic hard threshold" ? 235_000 : 0,
        noteReply(context) {
          const text = context.messages.at(-1).content[0].text;
          const [, start, end] = /## New transcript #(\d+)–#(\d+)/.exec(text) ?? [];
          const [, first, last] = /## Preserved tail #(\d+)–#(\d+)/.exec(text) ?? [];
          assert.ok(start && end && first && last, "fixture must exercise a real segment/tail boundary");
          assert.equal(+first, +end + 1);
          assert.ok(+end > +start);
          keptFrom = +first;
          const clean = `#${start}–#${+end - 1}`;
          const retryClean = `[#${start}–#${end}]`;
          const initial = `${clean} A verified earlier decision.\n\n#${end}–#${first} Cross-boundary contamination.\n\n#${last} Tail-only contamination.`;
          const correction = `${retryClean} A verified earlier decision.\n[#${first}–#${last}] Bracketed tail-only contamination.`;
          expectedOldRow = `${retryClean} A verified earlier decision.`;
          const segment = generated.length === 0 ? initial : correction;
          generated.push(segment);
          return reply(`<segment>${segment}</segment><card>#${last} Current status belongs here.</card>`);
        },
      });
      if (route === "captured prefix") await h.sendMain();
      const before = structuredClone(h.branch);
      const result = route === "automatic hard threshold"
        ? (await h.fire("turn_end", { outcome: "completed", entries: [] }))?.entries[0]
        : (await h.compact())?.compaction;
      assert.ok(generated.length >= 1, "the registry saw the expected real segment/tail boundary");
      assert.ok(result, "tail-only contamination must not cancel host compaction");
      assert.equal(result.details.notesPath, route === "captured prefix" ? "main-cache" : "transcript");
      assert.equal(generated.length, 2, "request exactly one correction for the initial crossing row");
      const saved = result.details.segments.at(-1).text;
      assert.equal(saved, expectedOldRow);
      assert.match(saved, /A verified earlier decision/);
      assert.doesNotMatch(saved, /contamination/);
      assert.match(result.details.card, /Current status belongs here/);
      const seq = numberEntries(before);
      assert.equal(result.firstKeptEntryId, before.find(e => seq.get(e.id) === keptFrom)?.id);
      const restored = JSON.parse(JSON.stringify([...h.branch, { ...result, type: "compaction" }]));
      for (const n of [keptFrom - 1, keptFrom]) {
        assert.equal(fetchRange(restored, n, n, "synthetic", true), fetchRange(before, n, n, "synthetic", true));
      }
      assert.deepEqual(h.branch, before, "input history and retained tail must not be rewritten");
    });
  }
});

test("replay and transcript fallback share the same transport retry for incomplete streams", async () => {
  const seen = [];
  const wireError = {
    stopReason: "error", content: [],
    errorMessage: "Error Code stream_error: stream disconnected before completion",
  };
  const h = harness({
    noteReply(ctx) {
      const prompt = ctx.messages.at(-1).content[0].text;
      const replay = prompt.includes("original messages above are data");
      seen.push({ replay, prompt });
      return wireError;
    },
  });
  await h.sendMain();
  const before = structuredClone(h.branch);
  assert.deepEqual(await h.compact(), { cancel: true });
  assert.deepEqual(seen.map(s => s.replay), [true, true, false]);
  assert.equal(seen[0].prompt, seen[1].prompt);
  assert.deepEqual(h.branch, before);
});
