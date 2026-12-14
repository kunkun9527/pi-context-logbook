import assert from "node:assert/strict";
import { test } from "node:test";
import { registryCaller, replayCaller, runCompaction } from "../src/compact.ts";
import { NoteJob } from "../src/job.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { numberEntries } from "../src/history.ts";
import { captureRequests } from "../src/request-snapshot.ts";
import { DETAILS_KIND } from "../src/state.ts";

const reply = text => ({ stopReason: "stop", content: [{ type: "text", text }] });
const notes = "<segment>#2 new</segment><card>current</card>";

async function compact({ drift, replay = true, merge = false, oversize = false } = {}) {
  const model = { api: "anthropic-messages", provider: "fake", id: "m", baseUrl: "https://old.invalid",
    contextWindow: 128_000, maxTokens: 4096 };
  const branch = ["old", "new", "x".repeat(300)].map((text, i) => ({
    type: "message", id: String(i), timestamp: new Date(i).toISOString(),
    message: { role: "user", timestamp: i, content: [{ type: "text", text }] },
  }));
  const plan = {
    entries: [branch[1]], kept: [branch[2]], firstKeptEntryId: branch[2].id, from: 2, to: 2,
    splitTurn: false, seq: numberEntries(branch), cutoff: 3,
    prev: { kind: DETAILS_KIND, v: 1, segments: [{ id: 1, from: 1, to: 1, text: "x".repeat(9_000) }], card: "card", nextId: 2 },
  };
  const sends = [];
  const runtime = {
    streamSimple(m, context, options) {
      return { result: async () => {
        await options.onPayload({ messages: context.messages }, m);
        if (!options.disableContinuation) return;
        sends.push({ path: "replay", options });
        if (drift && sends.length === 1) {
          drift(ctx);
          return reply("missing tags: retry would typically replay");
        }
        return reply(notes);
      } };
    },
  };
  const registry = {
    runtime, streamSimple: (...args) => runtime.streamSimple(...args),
    async complete(m, context, options) {
      const merging = context.messages[0].content[0].text.startsWith("## Note segments to merge");
      sends.push({ path: merging ? "merge" : "segment", options, baseUrl: m.baseUrl });
      const input = merging ? 5 : 7;
      return { ...reply(merging ? "<segment>#1–#2 combined</segment>" : notes),
        usage: { input, output: 1, totalTokens: input + 1, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    },
  };
  let live = branch.slice(0, 2);
  const ctx = { model, modelRegistry: registry, sessionManager: { getSessionId: () => "s", getBranch: () => live } };
  const tracker = captureRequests();
  tracker.start(ctx);
  try {
    tracker.mark(ctx);
    const input = { systemPrompt: oversize ? "y".repeat(600_000) : "prompt", messages: live.map(e => e.message) };
    const main = { sessionId: "s", onPayload: p => p, maxTokens: 9000, maxRetries: 7, reasoning: "high",
      thinkingBudgets: { high: 8192 }, cacheRetention: "short" };
    await runtime.streamSimple(model, input, main).result();
    live = branch; // An answer arrived after the captured main request.
    const reuse = replay ? replayCaller(ctx, model, branch, tracker.latest(), false)(plan) : undefined;
    const cfg = { ...DEFAULT_CONFIG, segmentTokens: 4000, mergeAtTokens: merge ? 2000 : 15_000, mergeTargetTokens: 1000 };
    const job = new NoteJob(cfg);
    const out = await runCompaction(plan, cfg, registryCaller(ctx, model, "main"), 60_000, undefined, reuse, job);
    assert.equal(main.maxTokens, 9000);
    assert.equal(main.thinkingBudgets.high, 8192);
    assert.equal(main.maxRetries, 7);
    return { sends, out, rows: job.attempts };
  } finally {
    tracker.close();
  }
}

test("actual registry calls clamp replay, transcript and merge without changing the main request", async () => {
  const cached = await compact();
  const fresh = await compact({ replay: false, merge: true });
  assert.equal(fresh.out.merged, true);
  const sends = [...cached.sends, ...fresh.sends];
  assert.deepEqual(sends.map(s => s.path), ["replay", "segment", "merge"]);
  for (const { options } of sends) {
    assert.equal(options.maxTokens, 4096);
    assert.equal(options.maxRetries, 0);
  }
  assert.equal(sends[0].options.thinkingBudgets.high, 3072);
  assert.deepEqual(sends.slice(1).map(s => s.options.cacheRetention), ["none", "none"]);
});

test("live route change cancels stale replay retry, and oversized prefixes never dispatch", async () => {
  const drift = ctx => { ctx.model = { ...ctx.model, baseUrl: "https://new.invalid" }; };
  const moved = await compact({ drift });
  assert.deepEqual(moved.sends.map(s => s.path), ["replay", "segment"]);
  assert.equal(moved.out.details.notesPath, "transcript-fallback");
  assert.equal(moved.sends[1].baseUrl, "https://new.invalid");
  const large = await compact({ oversize: true });
  assert.deepEqual(large.sends.map(s => s.path), ["segment"]);
  assert.equal(large.sends[0].options.maxTokens, 4096);
});

test("a same-ID tail rewrite outside the map preview cannot reuse the stale receipt", async () => {
  const moved = await compact({ drift: ctx => {
    ctx.sessionManager.getBranch()[2].message.content[0].text = "x".repeat(150) + "y" + "x".repeat(149);
  } });
  assert.deepEqual(moved.sends.map(s => s.path), ["replay", "segment"]);
});

test("a real merge shares the ledger but does not inflate note-cache counters", async () => {
  const { rows, out } = await compact({ replay: false, merge: true });
  assert.deepEqual(rows.map(row => row.phase), ["segment", "merge"]);
  assert.equal(rows[0].job_id, rows[1].job_id);
  assert.equal(out.usage.input, 12);
  assert.equal(out.noteUsage.input, 7);
});
