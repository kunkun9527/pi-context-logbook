import assert from "node:assert/strict";
import { test } from "node:test";
import { replayCaller, runCompaction } from "../src/compact.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { numberEntries } from "../src/history.ts";
import { captureRequests } from "../src/request-snapshot.ts";
import { DETAILS_KIND } from "../src/state.ts";

test("replay puts its source map in the new range only and rejects the first out-of-range answer", async () => {
  const model = { api: "anthropic-messages", provider: "fake", id: "m", contextWindow: 200_000, maxTokens: 16_000 };
  const branch = ["old", "new", "tail"].map((text, i) => ({
    type: "message", id: String(i), timestamp: new Date(i).toISOString(),
    message: { role: "user", timestamp: i, content: [{ type: "text", text }] },
  }));
  const prev = {
    kind: DETAILS_KIND, v: 1, segments: [{ id: 1, from: 1, to: 1, text: "old %%SOURCE_MAP%%" }],
    card: "card %%SOURCE_MAP%%", nextId: 2,
  };
  const plan = {
    entries: [branch[1]], kept: [branch[2]], firstKeptEntryId: branch[2].id, from: 2, to: 2,
    splitTurn: false, seq: numberEntries(branch), prev, cutoff: 3,
  };
  const prompts = [];
  const runtime = {
    streamSimple(m, context, options) {
      return { result: async () => {
        await options.onPayload({ messages: context.messages }, m);
        if (!options.disableContinuation) return;
        prompts.push(context.messages.at(-1).content[0].text);
        const text = prompts.length === 1 ? "<segment>#999 bad</segment><card>wrong</card>"
          : "<segment>#2 in range</segment><card>#3 kept</card>";
        return { stopReason: "stop", content: [{ type: "text", text }] };
      } };
    },
  };
  const registry = { runtime, streamSimple: (...args) => runtime.streamSimple(...args) };
  const ctx = { model, modelRegistry: registry, sessionManager: { getSessionId: () => "s", getBranch: () => branch } };
  const tracker = captureRequests();
  tracker.start(ctx);
  try {
    tracker.mark(ctx);
    await runtime.streamSimple(model, { messages: branch.map(e => e.message) }, { sessionId: "s", onPayload: p => p }).result();
    const reuse = replayCaller(ctx, model, branch, tracker.latest(), false)(plan);
    const out = await runCompaction(plan, DEFAULT_CONFIG, () => assert.fail("unexpected transcript"), 100_000, undefined, reuse);
    assert.equal(out.details.notesPath, "main-cache");
    assert.equal(out.details.segments.at(-1).text, "#2 in range");
    assert.equal(out.details.card, "#3 kept");
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.ok(prompt.includes(prev.segments[0].text));
      assert.ok(prompt.includes(prev.card));
      assert.equal(prompt.match(/%%SOURCE_MAP%%/g)?.length, 2);
      assert.match(prompt, /## New transcript[\s\S]*#2 @2 user "new"\n#3 @3 user "tail"/);
    }
  } finally {
    tracker.close();
  }
});
