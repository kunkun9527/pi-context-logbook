import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import { captureRequests, prepareReplay, sameModel, sendOptions, fitsReplay } from "../src/request-snapshot.ts";
import { estimateTextTokens } from "../src/history.ts";

const model = { provider: "p", id: "m", baseUrl: "https://route.invalid", api: "anthropic-messages",
  contextWindow: 128_000, maxTokens: 4096 };
const context = { messages: [{ role: "user", timestamp: 1, content: "history" }] };

async function capture() {
  const live = { tools: ["t", "u"], prompt: "system", level: "high" };
  const tracker = captureRequests(() => [live.level, live.tools]);
  const branch = [{ type: "message", id: "a", timestamp: new Date(1).toISOString(), message: context.messages[0] }];
  const runtime = { streamSimple: (m, c, o) => ({ result: () => o.onPayload({ messages: c.messages }, m) }) };
  const ctx = {
    model: { ...model }, getSystemPrompt: () => live.prompt, modelRegistry: { runtime, streamSimple: runtime.streamSimple },
    sessionManager: { getSessionId: () => "s", getBranch: () => branch },
  };
  tracker.start(ctx);
  tracker.mark(ctx);
  const tools = live.tools.map(name => ({ name, parameters: { type: "object" } }));
  const input = { messages: [{ role: "system", content: "system", toolsAdded: tools }, ...context.messages] };
  const options = { sessionId: "s", reasoning: "high", thinkingBudgets: { high: 2000 },
    cacheRetention: "short", maxTokens: 9000, onPayload: p => p };
  await runtime.streamSimple(ctx.model, input, options).result();
  const snapshot = tracker.latest();
  const prepare = () => prepareReplay(snapshot, model, "s", branch, branch.slice(0, 1), [], new Map([["a", 1]]));
  return { tracker, ctx, live, options, input, branch, snapshot, prepare };
}

test("snapshot checks live identity and structure on every attempt, including retries", async () => {
  for (const change of [
    h => h.ctx.model = { ...model, api: "openai-responses" },
    h => h.ctx.model.baseUrl += "/new",
    h => h.ctx.model.compat = { forceAdaptiveThinking: true },
    h => h.live.prompt += "new",
    h => h.live.tools.reverse(),
    h => h.live.level = "low",
    h => h.ctx.getSystemPrompt = () => { throw new Error("disposed host"); },
    h => h.input.messages[0].toolsAdded.reverse(),
    h => h.input.messages[0].toolsAdded[0].parameters.type = "array",
    h => h.input.messages[0].content = "changed",
    h => h.input.tools = [{ name: "v" }],
    h => h.options.reasoning = "medium",
    h => h.options.thinkingBudgets.high++,
    h => h.options.cacheRetention = "none",
    h => h.snapshot.options.cacheRetention = "long",
    h => h.snapshot.context.messages[0].toolsAdded.reverse(),
    h => h.branch.push({ type: "message", id: "b", message: { role: "system", content: "new" } }),
    h => h.branch.push({ type: "model_change", id: "b" }),
    h => h.tracker.mark(h.ctx),
    h => h.tracker.clear(),
  ]) {
    const h = await capture();
    assert.ok(h.prepare());
    change(h);
    assert.equal(h.prepare(), undefined, change.toString());
    h.tracker.close();
  }
  assert.equal(sameModel(model, { ...model, api: "other" }), false);
  assert.equal(sameModel(model, { ...model, baseUrl: model.baseUrl + "/new" }), false);
});

test("cache off consumes the mark and avoids even reading history or cloning context", async () => {
  let reads = 0;
  const runtime = { streamSimple: (m, _c, o) => ({ result: () => o.onPayload({}, m) }) };
  const ctx = { model, modelRegistry: { runtime, streamSimple: runtime.streamSimple },
    sessionManager: { getSessionId: () => "s", getBranch: () => { reads++; return []; } } };
  const tracker = captureRequests(() => { reads++; });
  tracker.start(ctx);
  tracker.mark(ctx);
  const input = { get messages() { reads++; return []; } };
  const options = { sessionId: "s", cacheRetention: "none", onPayload: () => "ok" };
  assert.equal(await runtime.streamSimple(model, input, options).result(), "ok");
  await runtime.streamSimple(model, input, { ...options, cacheRetention: "short" }).result();
  assert.equal(reads, 0);
  assert.equal(tracker.latest(), undefined);
  tracker.close();
});

test("fit and send share a physical cap, reserve thinking room and disable nested retries", () => {
  const replay = { maxTokens: 9000, maxRetries: 8, reasoning: "high", thinkingBudgets: { high: 8000 } };
  const result = sendOptions(model, context, replay, "note", 22_000);
  assert.equal(result.maxTokens, 4096);
  assert.equal(result.maxRetries, 0);
  assert.equal(result.thinkingBudgets.high, 3072);
  assert.equal(replay.thinkingBudgets.high, 8000);
  const partial = { reasoning: "minimal", thinkingBudgets: { minimal: undefined } };
  assert.equal(sendOptions(model, context, partial, "note", 9000).thinkingBudgets.minimal, 1024);
  assert.equal(sendOptions(model, context, { cacheRetention: "none" }, "", 22_000).maxTokens, 4096);
  const other = { ...model, api: "openai-responses", samplingParams: { max_output_tokens: 32_000 } };
  assert.equal(sendOptions(other, context, {}, "note", 32_000).samplingParams.max_output_tokens, 4096);
  assert.equal(sendOptions(other, context, { samplingParams: { max_tokens: 32_000 } }, "note", 1800).samplingParams.max_tokens, 1800);
  for (const contextWindow of [100, 1200, 2500, 3500, 4900, 6200, 12_000, 100_000]) {
    const current = { ...model, contextWindow };
    const options = sendOptions(current, context, replay, "note", 22_000);
    assert.equal(fitsReplay(current, context, replay, "note", 22_000), !!options);
    if (!options) {
      assert.ok(contextWindow < 3500);
      continue;
    }
    // Pi 1.7's budget-based Claude adapter adds thinking before applying the model limit.
    const effective = Math.min(model.maxTokens, options.maxTokens + options.thinkingBudgets.high);
    assert.ok(effective >= options.thinkingBudgets.high + 1024);
    assert.ok(effective + 1024 + estimateTextTokens(JSON.stringify(context)) + 1 <= contextWindow * 0.9);
  }
});

test("clamp the SDK's resolved sampling tier and reject impossible Responses output floors", () => {
  const provider = { ...model, api: "openai-responses", reasoning: true,
    samplingParamsByThinkingLevel: { high: { max_output_tokens: 50_000 } } };
  const transcript = normalizeContext(context);
  const options = sendOptions(provider, context, { reasoning: "xhigh" }, "note", 22_000);
  assert.equal(buildBaseOptions(provider, transcript, options).samplingParams.max_output_tokens, 4096);
  assert.equal(provider.samplingParamsByThinkingLevel.high.max_output_tokens, 50_000);
  for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses"]) {
    assert.equal(sendOptions({ ...model, api, maxTokens: 15 }, context, {}, "", 22_000), undefined);
    assert.equal(sendOptions({ ...model, api, maxTokens: 16 }, context, {}, "", 22_000).maxTokens, 16);
  }
});
