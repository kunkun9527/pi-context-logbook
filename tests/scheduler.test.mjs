import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";
import { estimateRetainedTokens, tokensFrom } from "../src/compact.ts";

// Synthetic Pi with a registry that can ignore cancellation and reply late.
const dir = mkdtempSync(join(tmpdir(), "logbook-scheduler-"));
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
const flush = () => new Promise(resolve => setImmediate(resolve));
const reply = (text = "<segment>note</segment><card>plan</card>") =>
  ({ stopReason: "stop", content: [{ type: "text", text }] });

async function harness({ hardTokens = 40_000, complete, hooks, config = {}, settings, monotonicNow, resend } = {}) {
  writeFileSync(join(dir, "context-logbook.json"), JSON.stringify({
    triggerTokens: 20_000, hardTokens, keepRecentTokens: 2_000, model: "fake/m", ...config,
  }));
  const events = {};
  extension({
    on(name, fn) { (events[name] ??= []).push(fn); },
    registerCommand() {},
    registerTool() {},
    getSettings: () => settings,
    sendUserMessage(text) { state.resent = text; resend?.(text); },
  }, hooks, monotonicNow);
  const branch = Array.from({ length: 12 }, (_, i) => ({
    id: String(i), parentId: i ? String(i - 1) : null, type: "message",
    timestamp: new Date(1000 + i).toISOString(),
    message: { role: "user", content: "source-".repeat(500), timestamp: 1000 + i },
  }));
  const model = { api: "anthropic-messages", id: "m", provider: "fake", contextWindow: 200_000, maxTokens: 4096 };
  const calls = [];
  const state = { session: "s", tokens: 25_000, handoffs: 0 };
  const ctx = {
    model, mode: "print", hasUI: false, isIdle: () => false,
    getContextUsage: () => ({ tokens: state.tokens }),
    sessionManager: { getSessionId: () => state.session, getBranch: () => branch.slice() },
    modelRegistry: {
      find: () => model,
      complete(...args) {
        const call = Promise.withResolvers();
        calls.push(call);
        return complete ? complete(...args) : call.promise;
      },
    },
    compact() { state.handoffs++; },
  };
  const fire = async (name, event = {}) => {
    let result;
    for (const fn of events[name] ?? []) result = await fn(event, ctx) ?? result;
    return result;
  };
  const manual = (ctrl = new AbortController(), reason = "manual") => fire("session_before_compact", {
    reason, branchEntries: branch.slice(), preparation: { tokensBefore: state.tokens }, signal: ctrl.signal,
  });
  const turn = () => fire("turn_end", { outcome: "completed", entries: [] });
  await fire("session_start");
  return { branch, calls, ctx, fire, manual, model, state, turn };
}

test("hard and trigger coincide: a bad summary does not start a second automatic job", async () => {
  const h = await harness({ hardTokens: 20_000, complete: async () => reply("no tags") });
  assert.equal(await h.turn(), undefined);
  const count = h.calls.length;
  assert.ok(count > 0);
  await h.fire("agent_settled");
  await h.turn();
  await flush();
  assert.equal(h.calls.length, count);
  assert.equal(h.state.handoffs, 0);
});

test("one hard turn with malformed replies: two replay attempts, one transcript, no second job", async () => {
  const rows = [];
  const h = await harness({
    hardTokens: 20_000,
    complete: async () => reply("no tags"),
    hooks: { onAttempt: row => rows.push(row) },
  });
  const registry = h.ctx.modelRegistry;
  let replays = 0;
  registry.runtime = {
    streamSimple(model, context, options) {
      return { result: async () => {
        await options.onPayload({ messages: context.messages }, model);
        if (options.disableContinuation) replays++;
        return reply("no tags");
      } };
    },
  };
  registry.streamSimple = (...args) => registry.runtime.streamSimple(...args);
  await h.fire("session_start");
  const messages = convertToLlm(h.branch.map(e => e.message));
  await h.fire("context_with_system", { messages });
  await registry.streamSimple(h.model, { messages }, {
    sessionId: h.state.session, cacheRetention: "short", onPayload: async v => v,
  }).result();
  assert.equal(await h.turn(), undefined);
  await h.fire("agent_settled");
  await flush();
  assert.deepEqual([replays, h.calls.length], [2, 1]);
  assert.deepEqual(rows.map(e => e.transport), ["replay", "replay", "transcript"]);
  assert.deepEqual(rows.map(e => e.error_kind), ["format", "format", "format"]);
  assert.deepEqual(rows.map(e => e.attempt), [1, 2, 3]);
  assert.equal(new Set(rows.map(e => e.request_id)).size, 3);
  assert.equal(new Set(rows.map(e => e.job_id)).size, 1);
});

test("synchronous model lookup failure releases the background slot before cooldown expires", async t => {
  let monotonic = 0;
  const h = await harness({ monotonicNow: () => monotonic });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  h.ctx.modelRegistry.find = () => { throw new Error("lookup"); };
  await h.fire("agent_settled");
  await flush();
  assert.equal(h.calls.length, 0);
  now -= 300_000; // wall-clock corrections must not prolong monotonic backoff
  monotonic += 61_000;
  h.ctx.modelRegistry.find = () => h.model;
  await h.fire("agent_settled");
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve(reply());
  await flush();
  assert.equal((await h.turn()).entries[0].type, "compaction");
});

test("manual and hard-trigger requests share a background job, detach the abort listener and hand off once", async t => {
  const h = await harness();
  await h.fire("agent_settled");
  await flush();
  h.state.tokens = 50_000;
  h.ctx.isIdle = () => true;
  const abortSignals = new Set();
  const add = AbortSignal.prototype.addEventListener;
  t.mock.method(AbortSignal.prototype, "addEventListener", function (name, ...args) {
    if (name === "abort") abortSignals.add(this);
    return add.call(this, name, ...args);
  });
  const first = h.manual();
  await flush();
  assert.deepEqual(await h.manual(), { cancel: true });
  assert.equal(await h.turn(), undefined);
  h.calls[0].resolve(reply());
  assert.ok((await first).compaction);
  assert.equal(h.state.handoffs, 0);
  assert.equal(h.calls.length, 1);
  assert.ok(abortSignals.size);
  for (const signal of abortSignals) assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("a manual result cannot survive cancellation, a new session, a fork or same-ID edits", async t => {
  for (const name of ["abort", "session", "tree", "prefix", "kept tail", "new compaction", "shutdown"]) {
    await t.test(name, async () => {
      const h = await harness();
      const ctrl = new AbortController();
      const pending = h.manual(ctrl);
      await flush();
      assert.equal(h.calls.length, 1);
      if (name === "abort") ctrl.abort();
      if (name === "session") h.state.session = "other";
      if (name === "tree") await h.fire("session_tree");
      if (name === "prefix") h.branch[0].message.content = "changed";
      if (name === "kept tail") h.branch.at(-1).message.content = "changed";
      if (name === "new compaction") await h.fire("session_compact");
      if (name === "shutdown") await h.fire("session_shutdown");
      h.calls[0].resolve(reply());
      assert.deepEqual(await pending, { cancel: true });
      assert.equal(h.calls.length, 1);
    });
  }
});

test("an old job settling after a fork cannot release the new job's slot", async () => {
  const h = await harness();
  await h.fire("agent_settled");
  await h.fire("session_tree");
  await h.fire("agent_settled");
  assert.equal(h.calls.length, 2);
  h.calls[0].resolve(reply("<segment>old</segment><card>stale</card>"));
  await flush();
  await h.fire("agent_settled");
  assert.equal(h.calls.length, 2);
  h.calls[1].resolve(reply("<segment>new</segment><card>ok</card>"));
  await flush();
  const result = await h.turn();
  assert.equal(result.entries[0].details.segments[0].text, "new");
});

test("an aborted overflow cannot fall through to Pi's default compaction", async () => {
  const h = await harness();
  const ctrl = new AbortController();
  const pending = h.manual(ctrl, "overflow");
  await flush();
  ctrl.abort();
  h.calls[0].reject(new Error("not for logging"));
  assert.deepEqual(await pending, { cancel: true });
  assert.equal(h.calls.length, 1);
});

test("headless notices are opt-in, metadata-only, including on a provider error", async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args.join(" ")));
  const env = "PI_CONTEXT_LOGBOOK_STATUS";
  const prior = process.env[env];
  t.after(() => { if (prior === undefined) delete process.env[env]; else process.env[env] = prior; });
  delete process.env[env];
  const bad = async () => { throw new Error("secret-body"); };
  await (await harness({ complete: bad })).manual();
  assert.equal(logs.length, 0);
  process.env[env] = "1";
  await (await harness({ complete: bad })).manual();
  await (await harness({ complete: async () => reply() })).manual();
  assert.equal(logs.length, 2);
  assert.match(logs[0], /"phase":"foreground"/);
  assert.match(logs[1], /"reason":"done"/);
  assert.doesNotMatch(logs.join(" "), /secret-body|source-|<segment>|<card>/);
});

const usage = input => ({
  input, output: 50, reasoning: 30, imageOutput: 3, cacheRead: 0, cacheWrite: 2, cacheWrite1h: 1,
  totalTokens: input + 52, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, totalFromProvider: true },
});

test("length then success at the hard threshold charges both requests once, with independent IDs", async () => {
  const rows = [];
  const h = await harness({ hardTokens: 20_000, hooks: { onAttempt: r => rows.push(r) },
    complete: async () => rows.length ? { ...reply(), usage: usage(8) }
      : { ...reply("secret"), stopReason: "length", usage: usage(100) },
  });
  const entry = (await h.turn()).entries[0];
  assert.deepEqual(rows.map(r => [r.error_kind, r.usage.input]), [["length", 100], [null, 8]]);
  assert.equal(rows[0].job_id, rows[1].job_id);
  assert.notEqual(rows[0].request_id, rows[1].request_id);
  assert.equal(entry.usage.input, 108);
  assert.equal(entry.usage.reasoning, 60);
  assert.equal(entry.usage.imageOutput, 6);
  assert.equal(entry.usage.cacheWrite1h, 2);
  assert.equal(entry.usage.output, 100);
  assert.equal(entry.usage.cost.totalFromProvider, true);
  assert.equal(entry.usage.cost.total, 6);
  assert.doesNotMatch(JSON.stringify(rows), /secret|source-|<card>/);
});

test("text plus a tool is never a transcript; failed, cancelled and empty replies keep all observable usage", async () => {
  const valid = reply();
  for (const [kind, extra] of [
    ["tool", { stopReason: "toolUse" }],
    ["tool", { content: [...valid.content, { type: "toolCall", name: "secret" }] }],
    ["error", { stopReason: "error", errorMessage: "secret" }],
    ["aborted", { stopReason: "aborted" }],
    ["empty", { content: [] }],
    ["error", { stopReason: "pending" }],
  ]) {
    const rows = [];
    const h = await harness({ hooks: { onAttempt: row => rows.push(row) },
      complete: async () => ({ ...valid, ...extra, usage: usage(7) }),
    });
    assert.deepEqual(await h.manual(), { cancel:true });
    assert.deepEqual(rows.map(r => [r.error_kind, r.usage.input]), [[kind,7]]);
    assert.doesNotMatch(JSON.stringify(rows), /secret|source-/);
  }
});

test("discarded background work still emits a receipt; catch-up shares its segment's ledger", async () => {
  const rows = [];
  const h = await harness({ hooks: { onAttempt: r => rows.push(r) } });
  await h.fire("agent_settled");
  await h.fire("session_tree");
  h.calls[0].resolve({ ...reply(), usage: usage(2) });
  await flush();
  assert.deepEqual(rows.map(r => [r.error_kind, r.usage.input]), [["aborted",2]]);
  await h.fire("agent_settled");
  const appended = h.branch.map(e => ({ ...e, id: "new" + e.id }));
  h.branch.push(...appended);
  h.calls[1].resolve({ ...reply(), usage: usage(4) });
  await flush();
  h.calls[2].resolve({ ...reply(), usage: usage(6) });
  await flush();
  const entry = (await h.turn()).entries[0];
  assert.equal(entry.usage.input, 10);
  assert.notEqual(rows[0].job_id, rows[1].job_id);
  assert.equal(rows[1].job_id, rows[2].job_id);
  assert.deepEqual(rows.map(r => r.phase), ["segment","segment","catchup"]);
});

test("retries are global, not recursive: network, format, network leaves no second retry", async () => {
  const rows = [];
  const h = await harness({ hooks: { onAttempt: r => rows.push(r) },
    complete: async () => {
      if (rows.length === 1) return { ...reply("bad tags"), usage: usage(2) };
      throw Object.assign(new Error("secret"), { status: 503, usage: usage(1) });
    },
  });
  assert.deepEqual(await h.manual(), { cancel:true });
  assert.deepEqual(rows.map(r => r.error_kind), ["transient","format","transient"]);
  assert.deepEqual(rows.map(r => r.usage.input), [1,2,1]);
  assert.equal(new Set(rows.map(r => r.job_id)).size, 1);
});

test("a source mutation cannot leak an old transcript through a format retry", async () => {
  const h = await harness();
  const pending = h.manual();
  await flush();
  h.branch[0].message.content = "rewritten";
  h.calls[0].resolve(reply("bad tags"));
  await flush();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(await pending, { cancel: true });
});

test("window errors repack the transcript instead of retrying identical content; SDK abort suppresses overflow fallback", async () => {
  const prompts = [], rows = [];
  const h = await harness({ hooks: { onAttempt: r => rows.push(r) }, complete: async (_, c) => {
    prompts.push(c.messages[0].content[0].text);
    return prompts.length === 1 ? { ...reply(), stopReason:"error", errorMessage:"context_length_exceeded" } : reply();
  } });
  const result = await h.manual();
  assert.ok(result.compaction);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].length < prompts[0].length);
  assert.deepEqual(rows.map(r => r.error_kind), ["window",null]);
  const abort = await harness({ complete: async () => ({ ...reply(), stopReason: "aborted" }) });
  assert.deepEqual(await abort.manual(new AbortController(), "overflow"), { cancel:true });
  assert.equal(abort.calls.length, 1);
});

test("the pending first input survives its compaction but never crosses a session or branch", async () => {
  for (const event of ["session_compact", "session_tree", "session_start", "session_shutdown", "changed-id"]) {
    const h = await harness();
    h.ctx.mode = "rpc";
    for (const e of h.branch) e.message.content = "a".repeat(12_000);
    let finish;
    h.ctx.compact = options => { finish = options.onComplete; };
    assert.deepEqual(await h.fire("input", { text: "private first input" }), { action: "handled" });
    if (event === "changed-id") h.state.session = "other";
    else await h.fire(event);
    finish();
    await flush();
    assert.equal(h.state.resent, event === "session_compact" ? "private first input" : undefined, event);
  }
});

function observeUI(h) {
  const notices = [];
  h.ctx.hasUI = true;
  h.ctx.mode = "rpc";
  h.ctx.ui = { notify: (text, level) => notices.push({ text, level }), setStatus() {} };
  return notices;
}

test("invalid note sources produce safe failure notices without changing cancellation or overflow fallback", async () => {
  for (const path of ["manual", "overflow", "background", "mid-run"]) {
    const h = await harness({
      hardTokens: path === "mid-run" ? 20_000 : 40_000,
      complete: async () => reply("<segment>#999 private detail</segment><card>private card</card>"),
    });
    const notices = observeUI(h);
    if (path === "background") {
      await h.fire("agent_settled");
      await flush();
    } else if (path === "mid-run") {
      assert.equal(await h.turn(), undefined);
    } else {
      assert.deepEqual(await h.manual(undefined, path), path === "overflow" ? undefined : { cancel: true });
    }
    assert.equal(h.calls.length, 2);
    assert.equal(notices.length, 1, path);
    const { text, level } = notices[0];
    assert.match(text, /compaction failed \(format\).*source numbers/);
    assert.doesNotMatch(text, /private|#999|source-|<segment>|<card>/);
    assert.equal(level, path === "manual" || path === "overflow" ? "error" : "warning");
    assert.equal(text.includes("falling back"), path === "overflow");
    if (path === "manual") {
      assert.deepEqual(await h.manual(undefined, "threshold"), { cancel: true });
      assert.match(notices[1].text, /\(unchanged-cut\)/);
      assert.equal(h.calls.length, 2);
    }
  }
});

test("missing model, short history and unexpected errors are distinguishable without leaking exception text", async () => {
  for (const reason of ["model-unavailable", "no-older-history", "internal", "error"]) {
    const h = await harness({ complete: async () => { throw new Error("synthetic private message"); } });
    const notices = observeUI(h);
    if (reason === "model-unavailable") h.ctx.modelRegistry.find = () => undefined;
    if (reason === "no-older-history") h.branch.splice(1);
    if (reason === "internal") h.ctx.modelRegistry.find = () => { throw new Error("synthetic private message"); };
    assert.deepEqual(await h.manual(), { cancel: true });
    assert.equal(notices.length, 1);
    assert.ok(notices[0].text.includes(`(${reason})`), notices[0].text);
    assert.doesNotMatch(notices[0].text, /private|fake\/m|source-/);
  }
});

test("a successful partial recovery discloses mixed-source omissions in the UI", async () => {
  const h = await harness({ complete: async (_model, context) => {
    const [, end] = /## New transcript #\d+–#(\d+)/.exec(context.messages[0].content[0].text);
    return reply(`<segment>#1 Keep.\n#${end}–#${+end + 1} Mixed.</segment><card>Plan</card>`);
  } });
  const notices = observeUI(h);
  const result = await h.manual();
  assert.ok(result.compaction.details.segments[0].mixedOmission);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /compacted .*omitted.*recall/);
});

test("stream disconnection during format correction shares one bounded transport retry", async t => {
  for (const persistent of [false, true]) {
    await t.test(persistent ? "persistent disconnection does not commit" : "one disconnection preserves correction and recovers", async () => {
      const rows = [];
      const prompts = [];
      const h = await harness({
        hooks: { onAttempt: row => rows.push(row) },
        complete: async (_model, context) => {
          const prompt = context.messages.at(-1).content[0].text;
          prompts.push(prompt);
          if (prompts.length === 1) return reply("<segment>malformed");
          if (prompts.length === 2 || persistent) return {
            stopReason: "error", content: [{ type: "text", text: "<segment>partial</segment><card>not completed</card>" }],
            errorMessage: "stream error: stream disconnected before completion: stream closed before response.completed",
          };
          return reply("<segment>verified note</segment><card>verified card</card>");
        },
      });
      const branch = structuredClone(h.branch);
      const result = await h.manual();
      assert.deepEqual(h.branch, branch);
      assert.equal(h.state.handoffs, 0);
      assert.equal(prompts.length, 3);
      assert.notEqual(prompts[0], prompts[1]);
      assert.equal(prompts[1], prompts[2], "resend the exact corrective prompt");
      assert.deepEqual(rows.map(row => row.error_kind), ["format", "transient", persistent ? "transient" : null]);
      assert.equal(new Set(rows.map(row => row.request_id)).size, 3);
      assert.equal(new Set(rows.map(row => row.job_id)).size, 1);
      assert.equal(rows[1].usage, null, "a disconnected partial response has no observed usage");
      if (persistent) assert.deepEqual(result, { cancel: true });
      else {
        assert.match(result.compaction.summary, /verified note/);
        assert.doesNotMatch(result.compaction.summary, /partial|not completed/);
      }
    });
  }
});

test("known disconnects cannot bypass opt-out, the attempt cap, deadline, cancellation or stale source guards", async t => {
  for (const scenario of ["opt-out", "cap", "deadline", "cancel", "stale"]) {
    await t.test(scenario, async t => {
      const rows = [];
      const controller = new AbortController();
      const config = scenario === "opt-out" ? { transportRetries: 0 } : scenario === "cap" ? { maxAttempts: 2 } : {};
      let now = Date.now();
      if (scenario === "deadline") {
        config.jobTimeoutMs = 100;
        t.mock.method(Date, "now", () => now);
      }
      const h = await harness({
        config, hooks: { onAttempt: row => rows.push(row) },
        complete: async () => {
          if (!rows.length) return reply("<segment>malformed");
          assert.equal(rows.length, 1, "no third model request");
          if (scenario === "deadline") now += 101;
          if (scenario === "cancel") controller.abort();
          if (scenario === "stale") h.branch[0].message.content = "new content";
          return { stopReason: "error", content: [], errorMessage: "stream closed before response.completed" };
        },
      });
      assert.deepEqual(await h.manual(controller), { cancel: true });
      assert.equal(h.calls.length, 2);
      assert.equal(h.state.handoffs, 0);
      assert.deepEqual(rows.map(row => row.error_kind), [
        "format", scenario === "cancel" ? "aborted" : scenario === "deadline" ? "deadline" : "transient",
      ]);
    });
  }
});

test("live overflow takes its own standalone cut, independent of a running or ready background job", async t => {
  for (const running of [true, false]) {
    await t.test(running ? "running" : "ready", async () => {
      const rows = [];
      const h = await harness({ hooks: { onAttempt: r => rows.push(r) } });
      await h.fire("agent_settled");
      if (!running) {
        h.calls[0].resolve(reply("<segment>background</segment><card>old</card>"));
        await flush();
      }
      const pending = h.manual(undefined, "overflow");
      await flush();
      assert.equal(h.calls.length, 2, "the same cut now needs a standalone overflow request without waiting");
      h.calls[1].resolve(reply("<segment>overflow</segment><card>new</card>"));
      assert.deepEqual((await pending).compaction.details.segments.map(s => s.text), ["overflow"]);
      if (running) h.calls[0].resolve(reply("<segment>late</segment><card>old</card>"));
      await flush();
      assert.deepEqual(rows.map(r => r.transport), ["transcript", "transcript"]);
      assert.notEqual(rows[0].job_id, rows[1].job_id);
      assert.equal(rows.filter(r => r.error_kind === "aborted").length, running ? 1 : 0);
      const notices = observeUI(h);
      assert.equal(await h.manual(undefined, "overflow"), undefined, "live unchanged overflow yields to Pi");
      assert.match(notices.at(-1).text, /unchanged-cut/);
      h.state.tokens = 0;
      assert.equal(await h.turn(), undefined, "no stale background handoff");
      assert.equal(h.calls.length, 2);
    });
  }
});

test("cancelling an overflow during a background job cannot publish either result or hand off to Pi", async () => {
  const h = await harness();
  await h.fire("agent_settled");
  const ctrl = new AbortController();
  const pending = h.manual(ctrl, "overflow");
  await flush();
  assert.equal(h.calls.length, 2);
  ctrl.abort();
  h.calls[0].resolve(reply());
  h.calls[1].resolve(reply());
  assert.deepEqual(await pending, { cancel: true });
  h.state.tokens = 0;
  assert.equal(await h.turn(), undefined);
});

// Real extension handlers and shared attempt receipts; only the provider is synthetic.
async function pendingCatchUp(options = {}) {
  const rows = [];
  const h = await harness({ ...options, hooks: { onAttempt: r => rows.push(r) } });
  await h.fire("agent_settled");
  h.branch.push(...h.branch.map(e => ({ ...e, id: "tail" + e.id })));
  h.calls[0].resolve({ ...reply("<segment>first cut</segment><card>keep</card>"), usage: usage(2) });
  await flush();
  assert.equal(h.calls.length, 2);
  return { h, rows };
}

test("failed optional catch-up retains the original cut and charges all attempts once", async t => {
  for (const kind of ["format", "transient", "error", "provider-aborted"]) await t.test(kind, async () => {
    const { h, rows } = await pendingCatchUp();
    const fail = async (i) => {
      if (kind === "provider-aborted") h.calls[i].resolve({ ...reply(), stopReason: "aborted", usage: usage(3) });
      else if (kind === "format") h.calls[i].resolve({ ...reply("invalid"), usage: usage(3) });
      else h.calls[i].reject(Object.assign(new Error("private"), { status: kind === "transient" ? 503 : 403, usage: usage(3) }));
      await flush();
    };
    await fail(1);
    if (kind === "format" || kind === "transient") await fail(2); // One correction/one transport retry in the shared job.
    const entry = (await h.manual()).compaction; // Must not retry the same failed catch-up at handoff.
    assert.deepEqual(entry.details.segments.map(s => s.text), ["first cut"]);
    assert.ok(h.branch.findIndex(e => e.id === entry.firstKeptEntryId) < 12, "all appended originals remain visible");
    assert.equal(entry.details.catchUpDeferred, kind);
    assert.equal(entry.details.usageSource, "sdk_normalized");
    assert.equal(entry.usage.input, 2 + 3 * (rows.length - 1));
    assert.equal(rows.length, kind === "error" || kind === "provider-aborted" ? 2 : 3);
    assert.equal(h.calls.length, rows.length);
    assert.equal(new Set(rows.map(r => r.job_id)).size, 1);
    assert.ok(rows.slice(1).every(r => r.phase === "catchup" && r.error_kind === (kind === "provider-aborted" ? "aborted" : kind)));
  });
});

test("an optional catch-up cannot conceal a cancelled, stale or infeasible cut", async t => {
  for (const name of ["SDK aborted unsafe", "SDK window", "changed source", "unsafe retained tail", "unsafe prompt", "unsafe before handoff", "session switch"]) {
    await t.test(name, async () => {
      const { h } = await pendingCatchUp();
      if (name === "changed source") h.branch[0].message.content = "rewritten in place";
      if (name === "unsafe retained tail") h.branch.push({ ...h.branch[0], id: "large", message: { ...h.branch[0].message, content: "x".repeat(900_000) } });
      if (name === "unsafe prompt") h.ctx.getSystemPrompt = () => "x".repeat(900_000);
      if (name === "session switch") await h.fire("session_tree");
      if (name === "SDK aborted unsafe") { h.ctx.model = { ...h.model, contextWindow: 2_000 }; h.calls[1].resolve({ ...reply(), stopReason: "aborted" }); }
      else h.calls[1].reject(new Error(name === "SDK window" ? "context length exceeded" : "private"));
      await flush();
      if (name === "SDK window") {
        // Existing bounded transcript repacking makes one smaller request;
        // even if that also reports a window error, no old cut is installed.
        assert.equal(h.calls.length, 3);
        h.calls[2].reject(new Error("context length exceeded"));
        await flush();
      }
      if (name === "unsafe before handoff") h.ctx.model = { ...h.model, contextWindow: 2_000 };
      h.state.tokens = 0;
      assert.equal(await h.turn(), undefined);
      assert.equal(h.calls.length, name === "SDK window" ? 3 : 2);
    });
  }
});

test("catch-up fallback uses CJK-aware retained tokens with Pi reserve, not just chars/4", async t => {
  for (const char of ["a", "中"]) await t.test(char, async () => {
    const { h } = await pendingCatchUp();
    h.ctx.model = { ...h.model, contextWindow: 50_000 };
    const tail = { ...h.branch[0], id: "large-tail", message: { ...h.branch[0].message, content: char.repeat(40_000) } };
    h.branch.push(tail);
    assert.ok(tokensFrom(h.branch, tail.id) < 50_000 - 16_384, "Pi's chars/4 would allow either tail");
    h.calls[1].reject(new Error("synthetic model failure"));
    await flush();
    h.state.tokens = 0;
    const value = await h.turn();
    if (char === "a") assert.equal(value.entries[0].details.catchUpDeferred, "error");
    else assert.equal(value, undefined);
    assert.equal(h.calls.length, 2);
  });
});

test("an impossible Pi reserve cannot authorize a failed catch-up's first cut", async () => {
  const { h } = await pendingCatchUp({ settings: { compaction: { reserveTokens: 300_000 } } });
  h.calls[1].reject(new Error("synthetic model failure"));
  await flush();
  h.state.tokens = 0;
  assert.equal(await h.turn(), undefined, "the local scheduling fallback is not the host's usable window");
});

test("retained token estimate distinguishes missing boundaries and counts text plus each image", () => {
  const tail = { id: "first", parentId: null, timestamp: "2026-12-26T00:00:00Z", type: "message", message: {
    role: "user", content: [{ type: "text", text: "中".repeat(5_000) }, { type: "image", data: "AA==", mimeType: "image/png" }],
  } };
  assert.equal(estimateRetainedTokens([tail], "missing"), undefined);
  assert.ok(estimateRetainedTokens([tail], tail.id) >= 6_600);
});

test("explicit compact without instructions retries a previously failed identical cut, RPC and TUI", async () => {
  for (const mode of ["rpc", "tui"]) {
    let valid = false;
    const h = await harness({ complete: async () => valid ? reply() : reply("malformed") });
    const notices = observeUI(h);
    h.ctx.mode = mode;
    assert.deepEqual(await h.manual(), { cancel: true });
    assert.equal(h.calls.length, 2);
    valid = true;
    assert.deepEqual(await h.manual(undefined, "threshold"), { cancel: true });
    assert.equal(h.calls.length, 2, "no automatic new budget");
    assert.ok((await h.manual()).compaction);
    assert.equal(h.calls.length, 3);
    assert.match(notices[0].text, /format/);
  }
});

test("a provider stop emits a safe reason; an explicit abort remains quiet", async () => {
  const h = await harness({ complete: async () => ({ ...reply(), stopReason: "aborted" }) });
  const notices = observeUI(h);
  assert.deepEqual(await h.manual(), { cancel: true });
  assert.match(notices[0].text, /summary request stopped/);
  const ctrl = new AbortController();
  ctrl.abort();
  assert.deepEqual(await h.manual(ctrl), { cancel: true });
  assert.equal(notices.length, 1);
  assert.equal(h.calls.length, 1);
});

test("Logbook's first-input handoff is not an explicit retry even when Pi labels it manual", async () => {
  let valid = false;
  const h = await harness({ complete: async () => valid ? reply() : reply("malformed") });
  const notices = observeUI(h);
  for (const e of h.branch) e.message.content = "a".repeat(12_000);
  assert.deepEqual(await h.manual(), { cancel: true });
  assert.equal(h.calls.length, 2);
  valid = true;
  let handoff;
  h.ctx.compact = options => { handoff = h.manual().then(r => { options.onError(new Error("Compaction cancelled")); return r; }); };
  assert.deepEqual(await h.fire("input", { text: "send once" }), { action: "handled" });
  assert.deepEqual(await handoff, {cancel:true});
  await flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.state.resent, "send once");
  assert.match(notices.at(-1).text, /unchanged-cut/);
  assert.ok((await h.manual()).compaction);
  assert.equal(h.calls.length, 3);
});

test("a tree switch clears preflight before the next background result", async () => {
  const h = await harness();
  h.ctx.isIdle = () => true;
  await h.fire("input", { text: "x" });
  await h.fire("session_tree");
  await h.turn();
  await flush();
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve(reply());
  await flush();
  assert.equal(h.state.handoffs, 1);
});

test("a failed first-input resend does not leave background completion stuck in preflight", async () => {
  const h = await harness({ resend() { throw Error("resend unavailable"); } });
  h.ctx.mode = "rpc";
  h.ctx.isIdle = () => true;
  h.branch.push(...h.branch.map(e => ({ ...e, id: "new" + e.id, message: { ...e.message, content: "text ".repeat(1000) } })));
  h.ctx.compact = options => { h.state.handoffs++; options.onComplete?.(); };
  assert.deepEqual(await h.fire("input", { text: "x" }), { action: "handled" });
  await flush();
  assert.equal(h.state.handoffs, 1);
  await h.turn();
  await flush();
  h.calls[0].resolve(reply());
  await flush();
  assert.equal(h.state.handoffs, 2);
});

test("a cancelled ready result cannot send a completion notification", async () => {
  const h = await harness();
  await h.fire("agent_settled");
  h.calls[0].resolve(reply());
  await flush();
  let reads = 0;
  Object.defineProperty(h.ctx, "signal", { get: () => ({ aborted: ++reads > 1 }) });
  const notices = [];
  h.ctx.hasUI = true;
  h.ctx.ui = { notify: text => notices.push(text), setStatus() {} };
  assert.equal(await h.turn(), undefined);
  assert.deepEqual(notices, []);
});

test("settled handoff rechecks retained fit of a deferred catch-up", async () => {
  const { h } = await pendingCatchUp();
  h.calls[1].resolve({ ...reply(), stopReason: "aborted" });
  await flush();
  h.ctx.model = { ...h.model, contextWindow: 2_000 };
  h.state.tokens = 0;
  await h.fire("agent_settled");
  assert.equal(h.state.handoffs, 0);
  assert.equal(h.calls.length, 2);
});

test("idle compaction timer fires on time, skips sleep drift and cancels on input or tree/shutdown", async t => {
  const h = await harness({ config: { idleCompact: true, idleMinutes: 1, idleMinTokens: 10_000 } });
  h.ctx.mode = "rpc"; h.ctx.isIdle = () => true; h.state.tokens = 15_000;
  // Simulate Pi completing the compact handoff, without a real model or delay.
  h.ctx.compact = options => { h.state.handoffs++; options.onComplete?.(); };
  let now = Date.now(), timer;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { assert.equal(ms, 60_000); return timer = { fn }; });
  t.mock.method(globalThis, "clearTimeout", id => { id.cancelled = true; });
  await h.fire("agent_settled");
  now += 60_000; timer.fn();
  assert.equal(h.state.handoffs, 1);
  await h.fire("agent_settled");
  now += 120_001; timer.fn();
  assert.equal(h.state.handoffs, 1);
  for (const event of ["input", "session_tree", "session_shutdown", "agent_start", "before_provider_request"]) {
    await h.fire("agent_settled");
    const armed = timer;
    await h.fire(event, { text: "x" });
    assert.equal(armed.cancelled, true, event);
  }
});

test("first input accounts for images when visible but respects the host image policy", async () => {
  for (const blockImages of [false, true, undefined]) {
    const h = await harness({ settings: { images: { blockImages } } });
    h.ctx.mode = "rpc";
    h.branch.splice(0, h.branch.length, ...Array.from({ length: 48 }, (_, i) => ({
      id: "image" + i, type: "message", timestamp: new Date(i).toISOString(),
      message: { role: "user", timestamp: i, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
    })));
    const handled = await h.fire("input", { text: "read figures" });
    assert.equal(handled?.action, blockImages === true ? undefined : "handled");
    assert.equal(h.state.handoffs, blockImages === true ? 0 : 1);
    await h.fire("session_shutdown");
  }
});

test("foreground optional merge upstream stop publishes only if live cut fits", async t => {
  for (const kind of ["fit", "no-fit", "cancelled", "stale"]) await t.test(kind, async () => {
    const rows = [];
    const h = await harness({ config: { mergeAtTokens: 2_000, mergeTargetTokens: 1_000 }, hooks: { onAttempt: r => rows.push(r) } });
    const prior = { id: "prior", type: "compaction", timestamp: new Date(1100).toISOString(),
      firstKeptEntryId: h.branch[1].id, summary: "old",
      details: { kind: "pi-context-budget", v: 1, segments: [{id: 1, from: 1, to: 1, text: "old ".repeat(4000)}], card: "old", nextId: 2 } };
    h.branch.splice(1, 0, prior);
    const ctrl = new AbortController();
    const pending = h.manual(ctrl);
    await flush();
    assert.equal(h.calls.length, 1);
    h.calls[0].resolve({ ...reply("<segment>new</segment><card>new card</card>"), usage: usage(2) });
    await flush();
    assert.equal(h.calls.length, 2);
    if (kind === "no-fit") h.ctx.getSystemPrompt = () => "x".repeat(900_000);
    if (kind === "cancelled") ctrl.abort();
    if (kind === "stale") h.branch[0].message.content = "changed";
    h.calls[1].resolve({ ...reply(), stopReason: "aborted", usage: usage(3) });
    const result = await pending;
    if (kind !== "fit") assert.deepEqual(result, { cancel: true });
    else {
      assert.equal(result.compaction.details.card, "new card");
      assert.equal(result.compaction.details.mergeDeferred, "provider-aborted");
      assert.equal(result.compaction.details.segments.length, 2);
      assert.equal(result.compaction.usage.input, 5);
      assert.deepEqual(rows.map(r => [r.phase, r.error_kind]), [["segment", null], ["merge", "aborted"]]);
    }
  });
});

test("image policy lookup failure degrades to a conservative first-input estimate", async () => {
  let fail = false;
  const h = await harness({ settings: { get images() { if (fail) throw Error("settings unavailable"); return { blockImages: true }; } } });
  h.ctx.mode = "rpc";
  h.branch.splice(0, h.branch.length, ...Array.from({ length: 48 }, (_, i) => ({
    id: "image" + i, type: "message", timestamp: new Date(i).toISOString(),
    message: { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
  })));
  fail = true;
  assert.deepEqual(await h.fire("input", { text: "read figures" }), { action: "handled" });
  assert.equal(h.state.handoffs, 1);
  await h.fire("session_shutdown");
});
