import assert from "node:assert/strict";
import { test } from "node:test";
import { runCompaction } from "../src/compact.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { numberEntries } from "../src/history.ts";
import { NoteJob } from "../src/job.ts";
import { DETAILS_KIND, isBudgetDetails, summaryParts } from "../src/state.ts";

const card = "### Progress\n- 图例已更新\n\n### Next steps and to-dos\n1. Check #12\n   Review again.";
const answer = (notes, current = card) => `<segment>\n${notes}\n</segment>\n<card>\n${current}\n</card>`;
const mixed = answer("#4–#5 Agreed.\n\n#6 Earlier notes.\n\n#7–#10 Mixed.\n  continued\n\n#11–#12 Later.");
const old = "[#4–#5] Agreed.\n[#6] Earlier notes.\n[#7–#8] Checked.";
const corrected = answer(old + "\n[#9–#10] Later.\n[#11–#12] Also later.");

function fixture(replies, config = {}) {
  const branch = Array.from({ length: 12 }, (_, i) => ({
    type: "message", id: String(i + 1), message: { role: "user", content: "Example " + (i + 1) },
  }));
  const prev = { kind: DETAILS_KIND, v: 1, segments: [{ id: 1, from: 1, to: 3, text: "#1 Prior." }], card: "", nextId: 2 };
  const plan = {
    entries: branch.slice(3, 8), kept: branch.slice(8), firstKeptEntryId: "9", from: 4, to: 8,
    splitTurn: false, prev, cutoff: 300, seq: numberEntries(branch),
  };
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const job = new NoteJob(cfg);
  const prompts = [];
  const call = async (_system, prompt) => {
    const result = replies[prompts.length];
    prompts.push(prompt);
    return typeof result === "string" ? { text: result } : result;
  };
  const run = (phase, signal) => runCompaction(plan, cfg, call, 100_000, signal, undefined, job, phase);
  return { plan, job, prompts, run };
}

test("mixed items get one bounded correction; adjacent bracketed tail items need no more calls", async () => {
  const f = fixture([mixed, corrected]);
  const before = summaryParts(f.plan.prev)[1];
  const { details } = await f.run();
  assert.deepEqual(f.job.attempts.map(a => a.error_kind), ["format", null]);
  assert.match(f.prompts[1].slice(f.prompts[0].length), /#8[\s\S]*#9–#12/);
  assert.equal(summaryParts(details)[1], before);
  assert.deepEqual(details.segments[1], { id: 2, from: 4, to: 8, text: old });
  assert.equal(details.card, card);
  assert.ok(isBudgetDetails(details));
});

test("drop whole tail items, never detach continuations or rewrite an earlier inline citation", async () => {
  const first = "#4–#5 Replaces #1.\r\n  with examples.";
  const last = "- [#8] 完成。";
  const f = fixture([answer(first + "\r\n\r\n- #9—11 Tail.\r\n  More details.\r\n\r\n" + last)]);
  const { details } = await f.run("catchup");
  assert.equal(details.segments[1].text, first + "\r\n\r\n" + last);
  assert.equal(details.card, card);
  assert.deepEqual(f.job.attempts.map(a => [a.phase, a.outcome]), [["catchup", "ok"]]);
});

test("unseparated mixed evidence is omitted, not clamped; the disclosure survives a merge", async () => {
  const f = fixture([mixed, mixed, "<segment>#4 Combined notes</segment>"], { mergeAtTokens: 1 });
  const out = await f.run();
  assert.equal(out.merged, true);
  assert.deepEqual(f.job.attempts.map(a => [a.phase, a.error_kind]), [
    ["segment", "format"], ["segment", null], ["merge", null],
  ]);
  assert.doesNotMatch(f.prompts[2], /Mixed\.|continued|Later\.|#7–#8/);
  assert.equal(out.details.segments[0].mixedOmission, true);
  assert.match(out.summary, /mixed[\s\S]*recall/i);
  assert.ok(isBudgetDetails(out.details));
  assert.ok(!isBudgetDetails({ ...out.details, segments: [{ ...out.details.segments[0], mixedOmission: "yes" }] }));
});

test("a single available attempt can keep supported items but never attach a tail citation to old prose", async () => {
  const f = fixture([answer("#4 Old.\n#6 An event.\n  But also see #9.\n#8 Another old event.")], { maxAttempts: 1 });
  const { details, summary } = await f.run();
  assert.equal(f.prompts.length, 1);
  assert.equal(details.segments[1].text, "#4 Old.\n#8 Another old event.");
  assert.equal(details.segments[1].mixedOmission, true);
  assert.match(summary, /mixed[\s\S]*recall/i);
});

test("never salvage empty, unanchored, out-of-bounds or malformed answers", async () => {
  for (const bad of [
    answer("#9 Only tail."), answer("#6–#10 Entirely mixed."), answer("#1 Only prior.\n#9 Tail."),
    answer("Unnumbered.\n#4 Good.\n#9 Tail."), answer("#4 Good.\n[#9 Tail."),
    answer("#4 Good.\n#9] Tail."), answer("#4 Good.\n#0 Invalid.\n#9 Tail."),
    answer("#4 Good.\n#9–#13 Future."), answer("#4 Good.\n#11-9 Reversed."),
    answer("#4 Good.\n#10 Later.", "#13 Future."), answer("#4 Good.\n#9 Later.", " "),
    answer("#4 Good.\n#9 Tail.\n~~~\n#5 Quoted.\n~~~"),
    answer("#4 Good.\n#9 Tail.\n```text\n#5 Quoted.\n```"),
    corrected + corrected, corrected + " extra", answer("#4 Good.\n#9 <card>Nested</card>"),
  ]) {
    const f = fixture([bad, bad]);
    await assert.rejects(f.run(), { kind: "format" }, bad);
    assert.deepEqual(f.job.attempts.map(a => a.error_kind), ["format", "format"]);
  }
});

test("merge, non-final chunks, and a repack without the tail cannot authorize tail repair", async () => {
  const merge = "<segment>#4 Good.\n#9 Not part of this merge.</segment>";
  const merging = fixture([answer("#4 Good."), merge, merge], { mergeAtTokens: 1 });
  const deferred = await merging.run();
  assert.equal(deferred.merged, false);
  assert.equal(deferred.details.mergeDeferred, "format");
  assert.equal(deferred.details.segments.length, 2);
  assert.equal(deferred.details.segments[1].text, "#4 Good.");
  assert.doesNotMatch(deferred.summary, /Not part of this merge/);
  assert.deepEqual(merging.job.attempts.map(a => [a.phase, a.error_kind]),
    [["segment", null], ["merge", "format"], ["merge", "format"]]);

  const chunk = answer("#4 Good.\n#9 Not part of this chunk.", "Card.");
  const split = fixture([chunk, chunk]);
  for (const entry of split.plan.entries) entry.message.content = "文".repeat(2000);
  const call = async (_system, prompt) => { split.prompts.push(prompt); return { text: chunk }; };
  await assert.rejects(runCompaction(split.plan, DEFAULT_CONFIG, call, 500), { kind: "format" });
  assert.doesNotMatch(split.prompts[0], /## Preserved tail/);

  const narrowed = fixture([{ failure: "window" }, chunk, chunk]);
  for (const entry of narrowed.plan.kept) entry.message.content = "x".repeat(2000);
  await assert.rejects(narrowed.run(), { kind: "format" });
  assert.match(narrowed.prompts[1], /tail omitted/i);
  assert.doesNotMatch(narrowed.prompts[1], /## Preserved tail|Only the task card may use/);
  assert.deepEqual(narrowed.job.attempts.map(a => a.error_kind), ["window", "format", "format"]);
});

test("indented source-like continuations cannot escape a discarded block", async () => {
  const nested = answer("#4 Keep.\n#9 Later.\n    #5 This is not an independent note.");
  const { details } = await fixture([nested, nested]).run();
  assert.equal(details.segments[1].text, "#4 Keep.");
  assert.equal(details.segments[1].mixedOmission, true);
});

test("only a format failure may fall back to the first answer's independently checked items and card", async () => {
  for (const worse of [answer("#9 Only tail.", "Wrong card."), answer("#4 Better.", "#13 Invalid card.")]) {
    const f = fixture([mixed, worse]);
    const { details } = await f.run();
    assert.equal(details.segments[1].text, "#4–#5 Agreed.\n\n#6 Earlier notes.");
    assert.equal(details.segments[1].mixedOmission, true);
    assert.equal(details.card, card);
    assert.deepEqual(f.job.attempts.map(a => a.error_kind), ["format", "format"]);
  }
  for (const failure of ["aborted", "deadline", "error", "tool", "budget"]) {
    const f = fixture([mixed, { failure }]);
    await assert.rejects(f.run(), { kind: failure });
    assert.deepEqual(f.job.attempts.map(a => a.error_kind), ["format", failure]);
  }
});

test("bare paragraphs followed by bracketed items preserve an unnumbered, multiline task card", async () => {
  const initial = [
    "#4 Used blue.", "#5 Chose a square.", "#6 Added a border.", "#7–#9 Mixed.",
    "#10 Tail.", "#11 Tail.", "#12 Tail.",
  ].join("\n\n");
  const keep = ["[#4] Blue.", "[#5] Square.", "[#6] Border.", "[#7–#8] Rounded corners."].join("\n");
  const revised = keep + "\n[#9–#10] Tail.\n[#11–#12] Tail.";
  const current = [
    "### Goals and constraints\n- Make a badge.",
    "### Decisions\n- Use blue.",
    "### Progress\n- 草图已保存。",
    "### Next steps and to-dos\n1. Check the preview.\n   Keep the margin.",
    "### Key files\n- badge.svg",
  ].join("\n\n");
  const f = fixture([answer(initial, "Previous draft."), answer(revised, current)]);
  const { details } = await f.run();
  assert.equal(f.prompts.length, 2);
  assert.equal(details.segments.at(-1).text, keep);
  assert.equal(details.card, current);
  assert.equal(details.segments.at(-1).mixedOmission, undefined);
});
