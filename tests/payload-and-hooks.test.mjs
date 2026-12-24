import assert from "node:assert/strict";
import { test } from "node:test";
import { effectiveBudgets, replayCaller, runCompaction } from "../src/compact.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { numberEntries } from "../src/history.ts";
import { NoteJob } from "../src/job.ts";
import { captureRequests, prepareReplay } from "../src/request-snapshot.ts";
import { DETAILS_KIND, isBudgetDetails, SUMMARY_HEADER } from "../src/state.ts";

const model = {
  api: "anthropic-messages",
  provider: "fake",
  id: "m",
  contextWindow: 200_000,
  maxTokens: 16_000,
};

const msg = (id, role, content) => ({
  type: "message",
  id: String(id),
  timestamp: new Date(id * 1000).toISOString(),
  message: {
    role,
    timestamp: id * 1000,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
  },
});

const okNotes = {
  stopReason: "stop",
  content: [{ type: "text", text: "<segment>#2 summary</segment><card>card</card>" }],
  usage: {
    input: 100,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 120,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
};

test("replay rejects transformed prefix drift before sending (even when adapter wraps errors) and falls back cleanly", async () => {
  const branch = [msg(1, "user", "first"), msg(2, "assistant", "reply"), msg(3, "user", "tail")];
  const plan = {
    entries: [branch[0], branch[1]],
    kept: [branch[2]],
    firstKeptEntryId: branch[2].id,
    from: 1,
    to: 2,
    splitTurn: false,
    seq: numberEntries(branch),
    cutoff: 4000,
  };
  let mutatePrefix = false;
  let wrapAdapterError = false;
  let replayNetworkSends = 0;
  const runtime = {
    streamSimple(m, context, options) {
      return {
        result: async () => {
          const payload = {
            messages: context.messages.map((item, idx) =>
              mutatePrefix && idx === 0
                ? { ...item, content: [{ type: "text", text: "mutated old prefix" }] }
                : item,
            ),
            max_tokens: options.maxTokens ?? 1024,
          };
          try {
            await options.onPayload(payload, m);
          } catch (err) {
            if (wrapAdapterError) return { stopReason: "error", content: [], errorMessage: String(err) };
            throw err;
          }
          if (options.disableContinuation) {
            replayNetworkSends++;
            return okNotes;
          }
          return okNotes;
        },
      };
    },
  };
  let live = branch.slice(0, 2);
  const ctx = {
    model,
    modelRegistry: { runtime, streamSimple: (...args) => runtime.streamSimple(...args) },
    sessionManager: { getSessionId: () => "s", getBranch: () => live },
  };
  const tracker = captureRequests();
  tracker.start(ctx);
  try {
    tracker.mark(ctx);
    await runtime.streamSimple(model, { messages: live.map((e) => e.message) }, { sessionId: "s", onPayload: (p) => p }).result();
    live = branch;
    const snapshot = tracker.latest();
    assert.ok(snapshot?.matchesPayload);

    for (const wrap of [false, true]) {
      mutatePrefix = true;
      wrapAdapterError = wrap;
      replayNetworkSends = 0;
      const reuse = replayCaller(ctx, model, branch, snapshot, false)(plan);
      assert.ok(reuse);
      const job = new NoteJob(DEFAULT_CONFIG);
      let transcriptCalls = 0;
      const out = await runCompaction(
        plan,
        DEFAULT_CONFIG,
        async () => {
          transcriptCalls++;
          return { text: "<segment>#1–#2 fallback</segment><card>card</card>", usage: okNotes.usage };
        },
        100_000,
        undefined,
        reuse,
        job,
      );
      assert.equal(replayNetworkSends, 0);
      assert.equal(transcriptCalls, 1);
      assert.equal(job.attempts.length, 1);
      assert.equal(job.attempts[0].transport, "transcript");
      assert.equal(out.details.notesPath, "transcript-fallback");
    }
  } finally {
    tracker.close();
  }
});

test("opaque payloads, previous_response_id, unknown imagePolicy with images, and policy/requestKey flips invalidate replay", async () => {
  // 1) Opaque body & previous_response_id never establish a replay snapshot.
  for (const wire of [{}, { messages: [] }, { messages: [{ role: "user" }], previous_response_id: "resp_1" }]) {
    const branch = [msg(1, "user", "hi")];
    const runtime = { streamSimple: (m, _c, o) => ({ result: () => o.onPayload(wire, m) }) };
    const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple }, sessionManager: { getSessionId: () => "s", getBranch: () => branch } };
    const tracker = captureRequests();
    tracker.start(ctx);
    tracker.mark(ctx);
    await runtime.streamSimple(model, { messages: branch.map((e) => e.message) }, { sessionId: "s", onPayload: (p) => p }).result();
    assert.equal(tracker.latest(), undefined);
    tracker.close();
  }

  // 2) Unknown imagePolicy refuses image-bearing history even if outbound context stripped images.
  const imgBranch = [msg(1, "user", [{ type: "image", data: "AA==", mimeType: "image/png" }])];
  {
    const runtime = { streamSimple: (m, c, o) => ({ result: () => o.onPayload({ messages: c.messages }, m) }) };
    const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple }, sessionManager: { getSessionId: () => "s", getBranch: () => imgBranch } };
    const tracker = captureRequests(() => [], () => undefined);
    tracker.start(ctx);
    tracker.mark(ctx);
    await runtime.streamSimple(model, { messages: [{ role: "user", content: [{ type: "text", text: "stripped" }] }] }, { sessionId: "s", onPayload: (p) => p }).result();
    assert.equal(tracker.latest(), undefined);
    tracker.close();
  }

  // 3) Valid boolean imagePolicy and host requestKey qualify snapshot, and flipping either invalidates it.
  let blockImages = false;
  let hostKey = "author:default";
  {
    const runtime = { streamSimple: (m, c, o) => ({ result: () => o.onPayload({ messages: c.messages }, m) }) };
    const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple }, sessionManager: { getSessionId: () => "s", getBranch: () => imgBranch } };
    const tracker = captureRequests(() => [hostKey], () => blockImages);
    tracker.start(ctx);
    tracker.mark(ctx);
    await runtime.streamSimple(model, { messages: imgBranch.map((e) => e.message) }, { sessionId: "s", onPayload: (p) => p }).result();
    const snap = tracker.latest();
    assert.ok(snap);
    assert.ok(prepareReplay(snap, model, "s", imgBranch, imgBranch, [], numberEntries(imgBranch), snap.time));

    blockImages = true;
    assert.equal(prepareReplay(snap, model, "s", imgBranch, imgBranch, [], numberEntries(imgBranch), snap.time), undefined);
    blockImages = false;
    assert.ok(prepareReplay(snap, model, "s", imgBranch, imgBranch, [], numberEntries(imgBranch), snap.time));

    hostKey = "reviewer:default";
    assert.equal(prepareReplay(snap, model, "s", imgBranch, imgBranch, [], numberEntries(imgBranch), snap.time), undefined);
    tracker.close();
  }
});

test("clipped kept tail discloses exact source coverage ranges and oversized split-turn request is labeled excerpt", async () => {
  const longAsk = "REQ:" + "a".repeat(3500) + ":END";
  const branch = [
    msg(1, "user", longAsk),
    msg(2, "assistant", "working"),
    msg(3, "user", "tail huge " + "z".repeat(40_000)),
  ];
  const plan = {
    entries: [branch[0], branch[1]],
    kept: [branch[2]],
    firstKeptEntryId: branch[2].id,
    from: 1,
    to: 2,
    splitTurn: true,
    ask: longAsk,
    askSource: 1,
    seq: numberEntries(branch),
    cutoff: 4000,
  };
  const out = await runCompaction(
    plan,
    DEFAULT_CONFIG,
    async () => ({
      text: "<segment>#1–#2 seg</segment><card>### Progress\ndone\n\n[Source coverage: the summary model saw these preserved messages shortened or not at all; recall before relying on exact details: #2]</card>",
    }),
    20_000,
  );
  assert.match(out.details.card, /\[Source coverage: [^\n]*: #3\]/);
  assert.equal(out.details.card.match(/\[Source coverage:/g)?.length, 1);
  assert.match(out.details.card, /### In-progress user request #1 \(excerpt\)\nREQ:/);
});

test("compaction prompt separates grounded decisions from guesses and keeps next steps convergent", async () => {
  const branch = [msg(1, "user", "fix bug"), msg(2, "assistant", "working"), msg(3, "user", "tail")];
  const plan = {
    entries: [branch[0], branch[1]],
    kept: [branch[2]],
    firstKeptEntryId: branch[2].id,
    from: 1,
    to: 2,
    splitTurn: true,
    ask: "fix bug",
    askSource: 1,
    seq: numberEntries(branch),
    cutoff: 4000,
  };
  let seenSystem = "", seenUser = "";
  const out = await runCompaction(
    plan,
    DEFAULT_CONFIG,
    async (sys, user) => {
      seenSystem = sys;
      seenUser = user;
      return { text: "<segment>#1–#2 seg</segment><card>### Progress\ndone</card>" };
    },
    20_000,
  );
  assert.match(out.details.card, /### In-progress user request #1 \(full text\)\nfix bug/);
  assert.match(seenSystem, /grounded decisions/);
  assert.match(seenUser, /None — ready to respond\./);
  assert.match(seenUser, /every earlier to-do the user explicitly asked for that is still open/);
  assert.match(seenUser, /drop a to-do only when it is done, or the user cancelled or replaced it/);
  assert.match(seenUser, /dead ends or ruled-out alternatives/);
  assert.match(seenUser, /### Verified facts and parameters/);
  assert.match(seenUser, /### Working artifacts/);
  assert.match(SUMMARY_HEADER, /Trust the verified facts, decisions, and working artifact paths/);
});

test("effectiveBudgets scales large compaction spans and skips huge-span mixed-sources retry when recovery succeeds", async () => {
  const baseCfg = { segmentTokens: 3_000, cardTokens: 1_500 };
  assert.deepEqual(effectiveBudgets(100_000, baseCfg), baseCfg);
  assert.deepEqual(effectiveBudgets(473_000, baseCfg), { segmentTokens: 9_460, cardTokens: 4_730 });
  assert.deepEqual(effectiveBudgets(900_000, baseCfg), { segmentTokens: 10_000, cardTokens: 5_000 });
  const highCfg = { segmentTokens: 20_000, cardTokens: 8_000 };
  assert.deepEqual(effectiveBudgets(900_000, highCfg), highCfg, "never lowers a higher configured ceiling");

  // Huge span (>=200K): scaled budgets appear in prompt and recoverTailItems accepts clean items in 1 call without a huge retry.
  const huge = msg(1, "user", "x".repeat(473_000 * 4));
  const tail = msg(2, "user", "tail follow-up");
  const branch = [huge, tail];
  const plan = {
    entries: [huge],
    kept: [tail],
    firstKeptEntryId: tail.id,
    from: 1,
    to: 1,
    splitTurn: false,
    seq: numberEntries(branch),
    cutoff: 3000,
  };
  const seenPrompts = [];
  const replay = async (_sys, prompt) => {
    seenPrompts.push(prompt);
    return {
      text: "<segment>#1 earlier fact\n#1–#2 crossing fact</segment><card><sources>1-2</sources>\n### Working artifacts\n/tmp/work/out.json</card>",
      usage: okNotes.usage,
    };
  };
  replay.sourceMap = "2: #1\n3: #2";
  const res = await runCompaction(
    plan,
    DEFAULT_CONFIG,
    async () => assert.fail("should not fall back to transcript"),
    600_000,
    undefined,
    replay,
    new NoteJob(DEFAULT_CONFIG),
  );
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0], /At most about 9460 tokens/);
  assert.match(seenPrompts[0], /At most about 4730 tokens/);
  assert.equal(res.details.segments[0].mixedOmission, true);
  assert.match(res.details.card, /### Working artifacts/);
});

test("observeUsage, onAttemptStart and sdkUsage separate observed cache metrics from SDK-normalized compatibility usage", async () => {
  const branch = [msg(1, "user", "one"), msg(2, "assistant", "two"), msg(3, "user", "three")];
  const plan = {
    entries: [branch[0], branch[1]],
    kept: [branch[2]],
    firstKeptEntryId: branch[2].id,
    from: 1,
    to: 2,
    splitTurn: false,
    seq: numberEntries(branch),
    cutoff: 4000,
  };
  const starts = [];
  const observedEvents = [];
  const job = new NoteJob(DEFAULT_CONFIG, {
    onAttemptStart(id, signal, startedMs, phase, previous) {
      starts.push({ id, aborted: signal.aborted, startedMs, phase, prevLen: previous.length });
    },
    observeUsage() {
      // Simulate raw provider fields where cacheRead was reported (900) and cacheWrite was absent (not zero).
      return { input: 100, output: 20, cacheRead: 900 };
    },
    onAttempt(row, signal, sdkUsage) {
      observedEvents.push({ row, signal, sdkUsage });
    },
  });

  const out = await runCompaction(
    plan,
    DEFAULT_CONFIG,
    async () => ({ text: "<segment>#1–#2</segment><card>c</card>", usage: okNotes.usage }),
    100_000,
    undefined,
    undefined,
    job,
  );
  assert.equal(starts.length, 1);
  assert.equal(starts[0].phase, "segment");
  assert.equal(starts[0].prevLen, 0);
  assert.equal(observedEvents.length, 1);
  assert.equal(observedEvents[0].row.request_id, starts[0].id);
  assert.equal(observedEvents[0].row.usage.cacheRead, 900);
  assert.equal(observedEvents[0].row.presence.cacheWrite, false);
  assert.equal(observedEvents[0].sdkUsage.cacheRead, 0);

  // Pi compatibility usage comes from sdkAttempts; noteUsage comes from observed attempts.
  assert.equal(out.usage.cacheRead, 0);
  assert.equal(out.noteUsage, undefined); // cacheWrite missing -> incomplete observed core counters
  assert.equal(out.details.usageSource, "sdk_normalized");
  assert.equal(isBudgetDetails(out.details), true);
  assert.equal(isBudgetDetails({ ...out.details, usageSource: "bad" }), false);

  // Unavailable observation (undefined or thrown error) stays unknown rather than SDK zero.
  const unknownJob = new NoteJob(DEFAULT_CONFIG, {
    observeUsage() {
      return undefined;
    },
  });
  await unknownJob.request(
    "segment",
    "transcript",
    async () => ({ text: "<segment>ok</segment><card>c</card>", usage: okNotes.usage }),
    () => ["ok", "c"],
  );
  assert.equal(unknownJob.attempts[0].usage, null);
  assert.equal(unknownJob.attempts[0].presence.usage, false);
  assert.equal(unknownJob.sdkAttempts[0].usage.input, 100);
});

test("a real Anthropic replay body matches its receipt despite the moved cache breakpoint, and real drift still fails", async () => {
  const { streamSimple } = await import("@earendil-works/pi-ai/api/anthropic-messages");
  const anthropic = { provider: "anthropic", id: "claude-test", name: "claude-test", baseUrl: "http://127.0.0.1:9", api: "anthropic-messages",
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_000 };
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const user = { role: "user", timestamp: 1, content: "history question" };
  const branch = [{ type: "message", id: "a", timestamp: new Date(1).toISOString(), message: user }];
  // Capture the provider body, then abort before anything goes on the wire.
  const body = async (context, run = streamSimple) => {
    const ctrl = new AbortController();
    let seen;
    await run(anthropic, { systemPrompt: "sys", ...context },
      { apiKey: "x", sessionId: "s", cacheRetention: "short", maxRetries: 0, signal: ctrl.signal,
        onPayload: (p) => { seen = p; ctrl.abort(); return p; } }).result();
    return seen;
  };
  const runtime = { streamSimple };
  const ctx = { model: anthropic, getSystemPrompt: () => "sys",
    modelRegistry: { runtime, streamSimple: (...a) => runtime.streamSimple(...a) },
    sessionManager: { getSessionId: () => "s", getBranch: () => branch } };
  const tracker = captureRequests(() => []);
  tracker.start(ctx);
  try {
    tracker.mark(ctx);
    const main = await body({ messages: [user] }, (...a) => runtime.streamSimple(...a));
    assert.ok(main.messages.at(-1).content[0].cache_control, "the adapter marks the main request's last message");
    const snapshot = tracker.latest();
    assert.ok(snapshot?.matchesPayload);
    const reply = { role: "assistant", content: [{ type: "text", text: "answer" }], api: anthropic.api, provider: anthropic.provider,
      model: anthropic.id, usage, stopReason: "stop", timestamp: 2 };
    const note = { role: "user", timestamp: 3, content: "note instruction" };
    assert.equal(snapshot.matchesPayload(await body({ messages: [user, reply, note] })), true);
    assert.equal(snapshot.matchesPayload(await body({ messages: [{ ...user, content: "edited question" }, reply, note] })), false);
  } finally {
    tracker.close();
  }
});
