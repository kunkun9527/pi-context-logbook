import assert from "node:assert/strict";
import { test } from "node:test";
import { clearRecall, search } from "../src/recall.ts";
import { parseSections } from "../src/sections.ts";
import { DETAILS_KIND, isBudgetDetails, latestState } from "../src/state.ts";
import { buildView } from "../src/view.ts";

test("only one complete outer answer, with citations bounded by segment or kept tail", () => {
  const parse = (answer) => parseSections(answer, ["segment", "card"], 4, 6, 8);
  const valid = '<segment id="1">#4–#6 replaces #1</segment>\n<card> #8 </card>';
  assert.deepEqual(parse("  " + valid + "\n"), ["#4–#6 replaces #1", "#8"]);
  assert.deepEqual(parseSections("<segment>#1–#6</segment>", ["segment"], 1, 6), ["#1–#6"]);
  for (const bad of [
    "quote: " + valid, valid + " trailing", valid + valid, "<segment>#999</segment>" + valid,
    "<card>wrong order</card><segment>notes</segment>", "<segment><card>x</card></segment><card>y</card>",
    "<segment>  </segment><card>y</card>", '<segment id="x">a</segment><card>b</card>',
    ...["#0", "#999", "#4 and #7", "#6–#5", "#4-#7", "#4—99"].map((s) => "<segment>" + s + "</segment><card>y</card>"),
    "<segment>notes</segment><card>#9</card>",
  ]) assert.equal(parse(bad), undefined, bad);
});

test("malformed persisted details degrade to Pi's summary, never reach segmentText", () => {
  const s = { id: 7, from: 1, to: 3, text: "merged", merged: true, shortened: [1, 3] };
  const next = { id: 8, from: 4, to: 5, text: "new" };
  const good = { kind: DETAILS_KIND, v: 1, segments: [s, next], card: "card", nextId: 9 };
  assert.ok(isBudgetDetails(good));
  for (const patch of [
    { nextId: undefined }, { nextId: 7 }, { nextId: 10 }, { card: null }, { notesBreakdown: 3 },
    { segments: [] }, { segments: [null, next] }, { segments: [s, { ...next, from: 3 }] },
    ...[{ id: 0 }, { id: 1.5 }, { from: 0 }, { to: -1 }, { to: Infinity }, { text: " \t" },
      { text: undefined }, { shortened: "1" }, { shortened: [4] }, { merged: "true" },
    ].map((bad) => ({ segments: [{ ...s, ...bad }, next] })),
  ]) {
    const details = { ...good, ...patch };
    assert.equal(isBudgetDetails(details), false);
    const branch = [{ type: "compaction", id: "c", summary: "original", details }];
    assert.equal(latestState(branch).details, undefined);
    assert.equal(buildView([{ role: "compactionSummary", summary: "original" }], branch, "keep"), undefined);
  }
});

test("recall does not serve stale matches after session, branch or in-place changes", () => {
  const entry = (id, text) => ({ type: "message", id, message: { role: "user", content: text } });
  const branch = [entry("a", "first"), entry("b", "zebra"), entry("c", "last")];
  assert.match(search(branch, "zebra", 1, "s1"), /1 matches/);
  branch[1] = entry("b", "penguin");
  assert.match(search(branch, "zebra", 1, "s2"), /No messages/);
  branch[1] = entry("d", "giraffe");
  assert.match(search(branch, "giraffe", 1, "s2"), /1 matches/);
  branch[1].message.content = "walrus";
  assert.match(search(branch, "giraffe", 1, "s2"), /No messages/);
  clearRecall();
  assert.match(search(branch, "walrus", 1, "s2"), /1 matches/);
  clearRecall();
});

test("future diagnostic enum values do not invalidate the trusted segment chain", () => {
  const good = { kind: DETAILS_KIND, v: 1, segments: [{ id: 7, from: 1, to: 3, text: "notes" }], card: "card", nextId: 8 };
  const future = { ...good, replayReject: "future-reason", mergeDeferred: "future-merge", catchUpDeferred: "future-catchup", notesPath: "future-path", usageSource: "new-source" };
  const entry = { type: "compaction", id: "c", summary: "original", details: future };
  const state = latestState([entry]).details;
  assert.deepEqual(state, good);
  assert.equal(entry.details, future, "persisted diagnostics remain untouched");
  assert.ok(buildView([{ role: "compactionSummary", summary: "original" }], [entry], "keep").replacedSummary);
  assert.equal(latestState([{ ...entry, details: { ...future, nextId: 999 } }]).details, undefined);
});
