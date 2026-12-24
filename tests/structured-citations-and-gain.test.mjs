import assert from "node:assert/strict";
import { test } from "node:test";
import { hasCompressibleGain } from "../src/compact.ts";
import { sendOptions } from "../src/request-snapshot.ts";
import { parseSections, recoverTailItems } from "../src/sections.ts";
import { DETAILS_KIND } from "../src/state.ts";

test("structured <item sources> and <card><sources> allow domain #numbers in prose while enforcing strict bounds", () => {
  const ok = [
    "<segment>",
    '<item sources="4-5">Checked #4 rebar spacing and Permit #2025-0418.\n```txt\nRow #0: AWG #10, color #000000\n```</item>',
    '<item sources="1, 6">Replaces earlier note; PR #999 closed.</item>',
    "</segment>",
    "<card>",
    "<sources>1-8</sources>",
    "### Goals and constraints",
    "- Preserve #4 rebar, AWG #12, and Permit #2025-0418 verbatim.",
    "</card>",
  ].join("\n");
  const seen = [];
  const parsed = parseSections(ok, ["segment", "card"], 4, 6, 8, (issue) => seen.push(issue));
  assert.deepEqual(seen, []);
  assert.deepEqual(parsed, [
    "[#4–#5] Checked #4 rebar spacing and Permit #2025-0418.\n```txt\nRow #0: AWG #10, color #000000\n```\n[#1, #6] Replaces earlier note; PR #999 closed.",
    "### Goals and constraints\n- Preserve #4 rebar, AWG #12, and Permit #2025-0418 verbatim.",
  ]);

  const noneCard = parseSections(
    '<segment><item sources="#4">Done #0.</item></segment><card><sources>none</sources>### Progress\nReady #999.</card>',
    ["segment", "card"], 4, 6, 8,
  );
  assert.deepEqual(noneCard, ["[#4] Done #0.", "### Progress\nReady #999."]);

  for (const [expected, bad] of [
    ["segment-sources", '<segment><item sources="4-7">Too high</item></segment><card><sources>1-8</sources>Card</card>'],
    ["segment-sources", '<segment><item sources="6-4">Reversed</item></segment><card><sources>1-8</sources>Card</card>'],
    ["segment-sources", '<segment><item sources="0">Zero</item></segment><card><sources>1-8</sources>Card</card>'],
    ["segment-sources", '<segment><item sources="">Empty spec</item></segment><card><sources>1-8</sources>Card</card>'],
    ["card-sources", '<segment><item sources="4">Ok</item></segment><card><sources>9</sources>Card</card>'],
    ["opening", '<segment><item sources="4">Ok</item>stray prose</segment><card><sources>1-8</sources>Card</card>'],
    ["closing", '<segment><item sources="4">Unclosed</segment><card><sources>1-8</sources>Card</card>'],
    ["empty", '<segment><item sources="4">   </item></segment><card><sources>1-8</sources>Card</card>'],
    ["nested", '<segment><item sources="4"><item sources="5">Nested</item></item></segment><card><sources>1-8</sources>Card</card>'],
    ["nested", '<segment>Legacy prose <item sources="4">x</item></segment><card>Card</card>'],
    ["nested", "<segment>#4 Legacy</segment><card>Card <sources>1</sources></card>"],
    ["empty", '<segment><item sources="4">Ok</item></segment><card><sources>1-8</sources>   </card>'],
  ]) {
    const issues = [];
    assert.equal(parseSections(bad, ["segment", "card"], 4, 6, 8, (i) => issues.push(i)), undefined, bad);
    assert.deepEqual(issues, [expected], bad);
  }
});

test("structured recoverTailItems partitions AST items cleanly without losing fenced code or multiline prose", () => {
  const pureTail = [
    "<segment>",
    '<item sources="4-5">Kept with #2025.\n```\n#999 inside fence\n```</item>',
    '<item sources="9-10">Pure tail duplicate.</item>',
    "</segment>",
    "<card><sources>1-12</sources>Card #999.</card>",
  ].join("\n");
  assert.deepEqual(recoverTailItems(pureTail, 4, 8, 12), {
    parts: ["[#4–#5] Kept with #2025.\n```\n#999 inside fence\n```", "Card #999."],
    mixed: false,
  });

  const mixed = [
    "<segment>",
    '<item sources="4">Kept old fact.</item>',
    '<item sources="7-10">Mixed range.</item>',
    '<item sources="11">Tail only.</item>',
    "</segment>",
    "<card><sources>1-12</sources>Card.</card>",
  ].join("\n");
  assert.deepEqual(recoverTailItems(mixed, 4, 8, 12), {
    parts: ["[#4] Kept old fact.", "Card."],
    mixed: true,
  });

  assert.equal(recoverTailItems(
    '<segment><item sources="1">Prior only.</item><item sources="9">Tail.</item></segment><card><sources>1-12</sources>Card.</card>',
    4, 8, 12,
  ), undefined);
  assert.equal(recoverTailItems(
    '<segment><item sources="4">Ok.</item><item sources="13">Beyond cardTo.</item></segment><card><sources>1-12</sources>Card.</card>',
    4, 8, 12,
  ), undefined);
});

test("sendOptions estimates image blocks without counting base64 bytes as text tokens", () => {
  const model = { api: "anthropic-messages", provider: "fake", id: "m", contextWindow: 128_000, maxTokens: 4096 };
  const bigImage = {
    systemPrompt: "sys",
    messages: [{ role: "user", content: [{ type: "image", data: "A".repeat(600_000), mimeType: "image/png" }] }],
  };
  const bigText = {
    systemPrompt: "sys",
    messages: [{ role: "user", content: [{ type: "text", text: "A".repeat(600_000) }] }],
  };
  const opts = sendOptions(model, bigImage, { maxTokens: 4096 }, "Summarize.", 4096);
  assert.ok(opts && opts.maxTokens === 4096, "image base64 must not overflow 128K window estimate");
  assert.equal(sendOptions(model, bigText, { maxTokens: 4096 }, "Summarize.", 4096), undefined,
    "truly oversized text must still be rejected");
});

test("hasCompressibleGain skips tiny post-compaction text slices while allowing first pass, images, and >= carryTokens", () => {
  const seq = new Map([["1", 1], ["2", 2]]);
  const smallText = { type: "message", id: "1", message: { role: "user", content: "tiny" } };
  const bigText = { type: "message", id: "2", message: { role: "user", content: "x".repeat(20_000) } };
  const imgEntry = { type: "message", id: "2", message: { role: "toolResult", content: [{ type: "image", data: "YQ==", mimeType: "image/png" }] } };
  const prev = { kind: DETAILS_KIND, v: 1, segments: [{ id: 1, from: 1, to: 1, text: "n" }], card: "c", nextId: 2 };

  assert.equal(hasCompressibleGain({ entries: [smallText], kept: [], seq }, 4_000), true, "first compaction allowed");
  assert.equal(hasCompressibleGain({ entries: [smallText], kept: [], seq, prev }, 4_000), false, "tiny post-compaction text skipped");
  assert.equal(hasCompressibleGain({ entries: [smallText, imgEntry], kept: [], seq, prev }, 4_000), true, "evicting an image is always worthwhile");
  assert.equal(hasCompressibleGain({ entries: [smallText, bigText], kept: [], seq, prev }, 4_000), true, "text >= carryTokens allowed");
});

test("outer code fences, single-quoted sources, and semicolon lists parse cleanly while outer prose still fails", () => {
  const fenced = [
    "```xml",
    "<segment>",
    "<item sources='4-5; 6'>Checked parameter table.</item>",
    "</segment>",
    "<card>",
    "<sources>4-8</sources>",
    "### Verified facts and parameters",
    "- Limit = 42 kPa",
    "</card>",
    "```",
  ].join("\n");
  const seen = [];
  const parsed = parseSections(fenced, ["segment", "card"], 4, 6, 8, (issue) => seen.push(issue));
  assert.deepEqual(seen, []);
  assert.deepEqual(parsed, [
    "[#4–#5, #6] Checked parameter table.",
    "### Verified facts and parameters\n- Limit = 42 kPa",
  ]);
  assert.equal(parseSections("Here is the summary:\n" + fenced, ["segment", "card"], 4, 6, 8), undefined);
  assert.equal(parseSections(fenced + "\nDone.", ["segment", "card"], 4, 6, 8), undefined);
});
