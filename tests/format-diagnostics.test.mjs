import test from "node:test";
import assert from "node:assert/strict";
import { makeAttempt } from "../src/attempts.ts";
import { parseSections, recoverTailItems } from "../src/sections.ts";

const tags = ["segment", "card"];
const wrap = (segment, card = "#5 current") => "<segment>" + segment + "</segment><card>" + card + "</card>";

test("format labels are bounded and strict parsing does not accept damaged output", () => {
  const cases = [
    ["opening", "<card>#5</card>"],
    ["closing", "<segment>#2 fact</segment><card>#5"],
    ["empty", wrap(" ")],
    ["nested", wrap("<card>nested</card>")],
    ["segment-sources", wrap("#2–#5 fact")],
    ["card-sources", wrap("#2 fact", "private-text #6")],
    ["trailing", wrap("#2 fact") + " private-text"],
  ];
  for (const [expected, text] of cases) {
    const seen = [];
    assert.equal(parseSections(text, tags, 2, 4, 5, issue => seen.push(issue)), undefined);
    assert.deepEqual(seen, [expected]);
  }
  const seen = [];
  assert.deepEqual(parseSections(wrap("#2 fact"), tags, 2, 4, 5, issue => seen.push(issue)), ["#2 fact", "#5 current"]);
  assert.deepEqual(seen, []);
});

test("tail recovery never clamps citation endpoints across changing boundaries", () => {
  for (let to = 3; to <= 42; to++) {
    const cardTo = to + 2;
    const safe = "#2 earlier";
    const tail = to + 1;
    const card = "#" + cardTo + " progress";
    assert.deepEqual(recoverTailItems(wrap(safe + "\n#" + tail + " later", card), 2, to, cardTo),
      { parts: [safe, card], mixed: false });
    assert.deepEqual(recoverTailItems(wrap(safe + "\n#" + to + "–#" + tail + " crossing", card), 2, to, cardTo),
      { parts: [safe, card], mixed: true });
    assert.equal(recoverTailItems(wrap(safe + "\n#" + tail + "–#" + (cardTo + 1) + " outside", card), 2, to, cardTo), undefined);
  }
});

test("format metadata rejects arbitrary text and non-format outcomes before reaching an observer", () => {
  const row = { error_kind: "format", outcome: "error", format_issue: "opening" };
  assert.equal(makeAttempt(row).format_issue, "opening");
  for (const format_issue of ["private", ["nested"], 3, null, {}, "toString"]) {
    assert.equal(makeAttempt({ ...row, format_issue }).format_issue, undefined);
  }
  assert.equal(makeAttempt({ ...row, error_kind: "deadline" }).format_issue, undefined);
});

test("a rejected section label belongs only to the request parsed by that callback", async () => {
  const { NoteJob } = await import("../src/job.ts");
  const job = new NoteJob({ jobTimeoutMs: 180000, maxAttempts: 8, transportRetries: 1 });
  await assert.rejects(job.request("segment", "replay", async () => ({ text: "wrong envelope" }),
    (text, reject) => parseSections(text, tags, 2, 4, 5, reject)), { kind: "format" });
  // The second failure is already classified by the caller and bypasses the parser.
  await assert.rejects(job.request("segment", "transcript", async () => ({ text: "", failure: "format" }),
    () => assert.fail("no body to parse")), { kind: "format" });
  assert.deepEqual(job.attempts.map(a => a.format_issue), ["opening", undefined]);
});
