import assert from "node:assert/strict";
import { test } from "node:test";
import { replayCaller, runCompaction } from "../src/compact.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { numberEntries } from "../src/history.ts";
import { captureRequests, prepareReplayWithReason, REPLAY_REJECT_REASONS } from "../src/request-snapshot.ts";
import { DETAILS_KIND, isBudgetDetails } from "../src/state.ts";

const model = { api: "openai-completions", provider: "mock", id: "m", contextWindow: 200_000, maxTokens: 16_000 };
const imageBlock = (data = "YQ==") => ({ type: "image", data, mimeType: "image/png" });
const textBlock = (text) => ({ type: "text", text });

function toolResultEntry(id, parentId, toolCallId, ts, content, isError = false) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: "toolResult", toolCallId, toolName: "read", content, isError, timestamp: ts },
  };
}

function userEntry(id, parentId, ts, text) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: "user", content: [textBlock(text)], timestamp: ts },
  };
}

function asstEntry(id, parentId, ts, text) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: { role: "assistant", content: [textBlock(text)], timestamp: ts, stopReason: "stop" },
  };
}

async function capture(branch, outbound, opts = {}) {
  const policy = "policy" in opts ? opts.policy : false;
  const cacheRetention = opts.cacheRetention ?? "short";
  const runtime = {
    streamSimple(resolved, context, options) {
      return {
        result: async () => {
          await options.onPayload({ messages: context.messages }, resolved);
          return { stopReason: "stop", content: [textBlock("<segment>#1–#6 ok</segment><card>#7 kept</card>")] };
        },
      };
    },
  };
  const modelRegistry = { runtime, streamSimple: (...args) => runtime.streamSimple(...args) };
  const ctx = { model, modelRegistry, sessionManager: { getSessionId: () => "sid", getBranch: () => branch } };
  const tracker = captureRequests(undefined, () => policy);
  tracker.start(ctx);
  tracker.mark(ctx);
  await runtime.streamSimple(model, { messages: outbound }, { sessionId: "sid", cacheRetention, onPayload: () => undefined }).result();
  return { ctx, tracker, runtime };
}

test("prepareReplayWithReason matches in-place image placeholder substitution (windowImages) and pure image omission", async () => {
  const u1 = userEntry("1", null, 1000, "Inspect 4 drawings");
  const img1 = toolResultEntry("2", "1", "call_1", 1010, [textBlock("Read image file [image/png]"), imageBlock("AA==")]);
  const img2 = toolResultEntry("3", "2", "call_2", 1020, [textBlock("Read image file [image/png]"), imageBlock("BB==")]);
  const img3 = toolResultEntry("4", "3", "call_3", 1030, [textBlock("Read image file [image/png]"), imageBlock("CC==")]);
  const img4 = toolResultEntry("5", "4", "call_4", 1040, [textBlock("Read image file [image/png]"), imageBlock("DD==")]);
  const a1 = asstEntry("6", "5", 1050, "Recorded all drawing observations.");
  const tail = userEntry("7", "6", 1060, "Continue verification");
  const branch = [u1, img1, img2, img3, img4, a1, tail];

  // Outbound mimics ple-guard windowImages: oldest 2 image blocks replaced in-place by text tombstones, latest 2 stay images.
  const outbound = [
    u1.message,
    { ...img1.message, content: [textBlock("Read image file [image/png]"), textBlock("[image d1.png dropped from context; read again for pixels]")] },
    { ...img2.message, content: [textBlock("Read image file [image/png]"), textBlock("[image d2.png reuse message=4 block=2]")] },
    img3.message,
    img4.message,
    a1.message,
    tail.message,
  ];

  const { ctx, tracker } = await capture(branch, outbound, { policy: false });
  try {
    const seq = numberEntries(branch);
    const snap = tracker.latest();
    assert.ok(snap, "snapshot must be captured when blockImages=false");
    const res = prepareReplayWithReason(snap, model, "sid", branch, [u1, img1, img2, img3, img4, a1], [tail], seq);
    assert.equal(res.ok, true);
    assert.match(res.replay.table, /#2 @2 tool result:read/);
    assert.match(res.replay.table, /#3 @3 tool result:read/);

    const rejects = [];
    const plan = { entries: [u1, img1, img2, img3, img4, a1], kept: [tail], firstKeptEntryId: tail.id, from: 1, to: 6, splitTurn: false, seq, cutoff: 2000 };
    const reuse = replayCaller(ctx, model, branch, snap, false, { captureReason: tracker.rejectReason(), onReject: (r, s) => rejects.push([r, s]) })?.(plan);
    assert.ok(reuse, "replayCaller should return reusable caller");
    const out = await runCompaction(plan, DEFAULT_CONFIG, () => assert.fail("must not fall back to transcript"), 100_000, undefined, reuse);
    assert.equal(out.details.notesPath, "main-cache");
    assert.equal(out.details.replayReject, undefined);
    assert.deepEqual(rejects, []);
  } finally {
    tracker.close();
  }

  // Pure image-block omission (keeping non-image text blocks byte-identical) also matches cleanly.
  const omittedOutbound = [
    u1.message,
    { ...img1.message, content: [textBlock("Read image file [image/png]")] },
    img2.message, img3.message, img4.message, a1.message, tail.message,
  ];
  const { tracker: t2 } = await capture(branch, omittedOutbound, { policy: false });
  try {
    const res = prepareReplayWithReason(t2.latest(), model, "sid", branch, [u1, img1, img2, img3, img4, a1], [tail], numberEntries(branch));
    assert.equal(res.ok, true);
  } finally {
    t2.close();
  }
});

test("image substitution matching never admits mutated non-image text, deleted text messages, or ambiguous IDs", async () => {
  const u1 = userEntry("1", null, 1000, "Inspect drawing");
  const img1 = toolResultEntry("2", "1", "call_1", 1010, [textBlock("original caption"), imageBlock("AA==")]);
  const a1 = asstEntry("3", "2", 1020, "done");
  const branch = [u1, img1, a1];
  const seq = numberEntries(branch);

  // Mutated non-image text block inside image toolResult must be rejected.
  const mutatedOutbound = [
    u1.message,
    { ...img1.message, content: [textBlock("TAMPERED caption"), textBlock("[image dropped]")] },
    a1.message,
  ];
  const { tracker: t1 } = await capture(branch, mutatedOutbound, { policy: false });
  try {
    const res = prepareReplayWithReason(t1.latest(), model, "sid", branch, [u1, img1], [a1], seq);
    assert.deepEqual(res, { ok: false, reason: "source-map-missing" });
  } finally {
    t1.close();
  }

  // Mutated text-only message (no image) must remain rejected.
  const textEditedOutbound = [
    u1.message,
    img1.message,
    { ...a1.message, content: [textBlock("rewritten assistant reply")] },
  ];
  const { tracker: t2 } = await capture(branch, textEditedOutbound, { policy: false });
  try {
    const res = prepareReplayWithReason(t2.latest(), model, "sid", branch, [u1, img1], [a1], seq);
    assert.deepEqual(res, { ok: false, reason: "source-map-missing" });
  } finally {
    t2.close();
  }

  // Ambiguous duplicate image toolResult identity must be rejected as source-map-ambiguous.
  const imgDup = toolResultEntry("4", "3", "call_1", 1010, [textBlock("original caption"), imageBlock("ZZ==")]);
  const dupBranch = [u1, img1, a1, imgDup];
  const dupOutbound = [
    u1.message,
    { ...img1.message, content: [textBlock("original caption"), textBlock("[image 1 dropped]")] },
    a1.message,
    { ...imgDup.message, content: [textBlock("original caption"), textBlock("[image 2 dropped]")] },
  ];
  const { tracker: t3 } = await capture(dupBranch, dupOutbound, { policy: false });
  try {
    const res = prepareReplayWithReason(t3.latest(), model, "sid", dupBranch, [u1, img1, a1], [imgDup], numberEntries(dupBranch));
    assert.deepEqual(res, { ok: false, reason: "source-map-ambiguous" });
  } finally {
    t3.close();
  }
});

test("zero-body replay rejection reasons cover capture, prepare, send, and BudgetDetails validation", async () => {
  const u1 = userEntry("1", null, 1000, "secret prompt text");
  const img1 = toolResultEntry("2", "1", "call_1", 1010, [imageBlock("AA==")]);
  const a1 = asstEntry("3", "2", 1020, "reply");
  const branch = [u1, img1, a1];
  const seq = numberEntries(branch);
  const plan = { entries: [u1, img1], kept: [a1], firstKeptEntryId: a1.id, from: 1, to: 2, splitTurn: false, seq, cutoff: 2000 };

  // Capture rejection: outbound image when policy !== false
  const { ctx: c1, tracker: tOut } = await capture(branch, branch.map(e => e.message), { policy: true });
  try {
    assert.equal(tOut.latest(), undefined);
    assert.equal(tOut.rejectReason(), "outbound-image");
    const seen = [];
    const rc = replayCaller(c1, model, branch, tOut.latest(), false, { captureReason: tOut.rejectReason(), onReject: (r, s) => seen.push([r, s]) });
    assert.equal(rc, undefined);
    assert.deepEqual(seen, [["snapshot:outbound-image", "capture"]]);
  } finally {
    tOut.close();
  }

  // Capture rejection: unknown policy with raw image in scope
  const { tracker: tRaw } = await capture(branch, [u1.message, a1.message], { policy: undefined });
  try {
    assert.equal(tRaw.latest(), undefined);
    assert.equal(tRaw.rejectReason(), "raw-image-in-scope");
  } finally {
    tRaw.close();
  }

  // Capture rejection: cacheRetention=none
  const { tracker: tCache } = await capture([u1, a1], [u1.message, a1.message], { policy: false, cacheRetention: "none" });
  try {
    assert.equal(tCache.latest(), undefined);
    assert.equal(tCache.rejectReason(), "cache-retention-none");
  } finally {
    tCache.close();
  }

  // Prepare rejections: overflow, expired, prefix-mismatch, appended-structural, appended-image
  const { ctx: cOk, tracker: tOk } = await capture([u1, a1], [u1.message, a1.message], { policy: false });
  try {
    const snap = tOk.latest();
    assert.ok(snap);
    const overSeen = [];
    assert.equal(replayCaller(cOk, model, [u1, a1], snap, true, { onReject: (r, s) => overSeen.push([r, s]) }), undefined);
    assert.deepEqual(overSeen, [["overflow", "prepare"]]);
    assert.deepEqual(prepareReplayWithReason(snap, model, "sid", [u1, a1], [u1], [a1], numberEntries([u1, a1]), snap.time + 10 * 60_000), { ok: false, reason: "expired" });
    assert.deepEqual(prepareReplayWithReason(snap, model, "other", [u1, a1], [u1], [a1], numberEntries([u1, a1])), { ok: false, reason: "session-mismatch" });
    assert.deepEqual(prepareReplayWithReason(snap, model, "sid", [userEntry("1", null, 1000, "mutated"), a1], [u1], [a1], numberEntries([u1, a1])), { ok: false, reason: "prefix-mismatch" });
    const withEdit = [u1, a1, { type: "context_edit", id: "4", parentId: "3", targetId: "1", replacement: null, timestamp: new Date(1030).toISOString() }];
    assert.deepEqual(prepareReplayWithReason(snap, model, "sid", withEdit, [u1], [a1], numberEntries(withEdit)), { ok: false, reason: "appended-structural" });
    const withImg = [u1, a1, toolResultEntry("4", "3", "call_2", 1030, [imageBlock("BB==")])];
    assert.deepEqual(prepareReplayWithReason(snap, model, "sid", withImg, [u1], [a1], numberEntries(withImg)), { ok: false, reason: "appended-image" });

    // runCompaction propagates replayReject into BudgetDetails when falling back to transcript
    const out = await runCompaction(plan, DEFAULT_CONFIG, async () => ({ text: "<segment>#1–#2 ok</segment><card>#3 kept</card>" }), 100_000, undefined, undefined, undefined, "segment", false, "snapshot:outbound-image");
    assert.equal(out.details.notesPath, "transcript");
    assert.equal(out.details.replayReject, "snapshot:outbound-image");
    assert.equal(isBudgetDetails(out.details), true);
  } finally {
    tOk.close();
  }

  // BudgetDetails validation accepts all known enums and rejects arbitrary text
  const baseDetails = { kind: DETAILS_KIND, v: 1, segments: [{ id: 1, from: 1, to: 2, text: "ok" }], card: "c", nextId: 2 };
  for (const reason of REPLAY_REJECT_REASONS) {
    assert.equal(isBudgetDetails({ ...baseDetails, replayReject: reason }), true, reason);
  }
  assert.equal(isBudgetDetails({ ...baseDetails, replayReject: "secret prompt leak" }), false);
});
