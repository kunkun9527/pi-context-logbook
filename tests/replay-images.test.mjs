import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const sdk = "export const convertToLlm = xs => xs, getLatestCompactionEntry = () => undefined;";
const projection = `export function buildContextEntries(branch) {
  const cut = branch.findLastIndex(e => e.type === "compaction");
  const first = branch.findIndex(e => e.id === branch[cut]?.firstKeptEntryId);
  return first < 0 ? [] : [branch[cut], ...branch.slice(first, cut), ...branch.slice(cut + 1)];
}`;
let bridge = sdk + projection;
const hook = registerHooks({ resolve(name, ctx, next) {
  if (name === "@earendil-works/pi-coding-agent") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(bridge) };
  if (name === "@earendil-works/pi-ai") return { shortCircuit: true, url: "data:text/javascript,export const clampThinkingLevel = (_, level) => level;" };
  return next(name, ctx);
} });
const target = "../src/request-snapshot.ts";
const { captureRequests, prepareReplay } = await import(target);
bridge = sdk;
const { captureRequests: noSdkProjection } = await import(target + "?old");
hook.deregister();

const model = { api: "openai-completions", id: "m", provider: "mock" };
const image = [{ type: "image", data: "YQ==", mimeType: "image/png" }];
const entry = (id, parentId, content = "text") => ({
  id, parentId, type: "message", timestamp: "2026-01-01",
  message: { role: "user", content, timestamp: Number(id) }
});
const cut = (firstKeptEntryId = "2") =>
  ({ id: "3", parentId: "2", type: "compaction", firstKeptEntryId });
const edit = (content = image) => ({ id: "5", parentId: "4", type: "context_edit", targetId: "2", replacement: { content } });
async function snapshot(branch, outbound, policy, start = captureRequests) {
  const runtime = {
    streamSimple(resolved, context, options) {
      return { result: () => options.onPayload({ messages: context.messages }, resolved) };
    }
  };
  const modelRegistry = { runtime, streamSimple: (...args) => runtime.streamSimple(...args) };
  const ctx = { model, modelRegistry, sessionManager: { getSessionId: () => "sid", getBranch: () => branch } };
  const capture = start(undefined, () => policy);
  capture.start(ctx);
  capture.mark(ctx);
  await modelRegistry.streamSimple(model, { messages: outbound }, { sessionId: "sid", onPayload: () => undefined }).result();
  return { latest: capture.latest(), capture };
}

test("a proven Pi cut regains replay after old images while ambiguous scopes remain blocked", async () => {
  const old = entry("1", null, image);
  const kept = entry("2", "1");
  const live = entry("4", "3");
  const branch = [old, kept, cut(), live];
  const outbound = [kept.message, live.message];
  const { latest, capture } = await snapshot(branch, outbound);
  assert.ok(latest);
  assert.ok(prepareReplay(latest, model, "sid", branch, [], [kept, live], new Map([["2", 1], ["4", 2]])));
  assert.equal(prepareReplay(latest, model, "sid", [...branch, entry("5", "4", image)], [], [], new Map()), undefined);
  assert.equal(prepareReplay(latest, model, "sid", [...branch, edit("changed prefix")], [], [], new Map()), undefined);
  capture.close();

  const remove = { id: "5", parentId: "4", type: "context_edit", targetId: "4", replacement: null };
  const edited = await snapshot([...branch, remove], [kept.message]);
  assert.ok(edited.latest, "an SDK omission does not introduce an unknown image");
  edited.capture.close();

  for (const [raw, sent, sdk, label] of [
    [[old, kept], outbound, captureRequests, "no checkpoint"],
    [[old, kept, cut("unknown"), live], outbound, captureRequests, "unknown first kept"],
    [[old, { ...kept, parentId: null }, cut(), live], outbound, captureRequests, "not contiguous"],
    [[old, kept, cut(), entry("2", "3")], outbound, captureRequests, "duplicate ID"],
    [[old, entry("2", "1", image), cut(), live], outbound, captureRequests, "hidden retained image"],
    [[old, kept, cut(), entry("4", "3", image)], outbound, captureRequests, "hidden appended image"],
    [[...branch, edit()], outbound, captureRequests, "hidden retained edit image"],
    [branch, [old.message, ...outbound], captureRequests, "outbound image"],
    [branch, outbound, noSdkProjection, "unknown host"],
  ]) {
    const r = await snapshot(raw, sent, undefined, sdk);
    assert.equal(r.latest, undefined, label);
    r.capture.close();
  }

  for (const known of [false, true]) {
    const r = await snapshot(branch, [old.message, ...outbound], known);
    assert.equal(Boolean(r.latest), !known, "known blocked policy must not attest outbound images");
    const clean = await snapshot(branch, outbound, known);
    assert.ok(clean.latest, "explicit policy still admits clean outbound");
    clean.capture.close();
    r.capture.close();
  }
});

test("a no-image context edit already in the snapshot can make a numbered source unlocatable", async () => {
  const user = entry("1", null);
  const assistant = { ...entry("2", "1"), message: {
    role: "assistant", content: [{ type: "text", text: "deleted reply" }], timestamp: 2
  } };
  const removal = { id: "3", parentId: "2", type: "context_edit", targetId: "2", replacement: null };
  const tail = entry("4", "3", "tail");
  const branch = [user, assistant, removal, tail];
  const { latest, capture } = await snapshot(branch, [user.message, tail.message]);
  try {
    assert.ok(latest, "the edit predates capture; snapshot creation is not itself rejected");
    const seq = new Map([["1", 1], ["2", 2], ["4", 3]]);
    assert.equal(prepareReplay(latest, model, "sid", branch, [user, assistant], [tail], seq), undefined);
    assert.ok(prepareReplay(latest, model, "sid", branch, [user], [tail], seq),
      "if only uniquely present sources are required, the same snapshot is eligible");
  } finally {
    capture.close();
  }
});
