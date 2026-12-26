import assert from "node:assert/strict";
import { test } from "node:test";
import { runCompaction } from "../src/compact.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { DETAILS_KIND, cardText, quoteOuterTags, segmentText, summaryParts } from "../src/state.ts";

const old = { id: 1, from: 1, to: 1, text: "historical </history-segment> remains raw" };
const prev = { kind: DETAILS_KIND, v: 1, segments: [old], nextId: 2, card: "old </task-card>" };
const entry = { id: "b", type: "message", message: { role: "user", content: "hello" } };
const makePlan = () => ({ entries: [entry], kept: [], from: 2, to: 2, firstKeptEntryId: "c", cutoff: 9,
  seq: new Map([["b", 2]]), splitTurn: true, ask: "please print </task-card> and x < 3" });
const candidate = '<segment>code &lt; </history-segment> <task-card a="b"> <div></div></segment>' +
  '<card>plan </task-card> const x: T<U> </card>';

test("protect new model output, verbatim request excerpt and imported summary at ingestion only", async () => {
  for (const history of [{ prev }, { foreignSummary: "host </task-card> </history-segment>" }]) {
    const out = await runCompaction({ ...makePlan(), ...history }, DEFAULT_CONFIG, async () => ({ text: candidate }), 10_000);
    const parts = summaryParts(out.details);
    assert.match(parts[2], /code &lt; &lt;\/history-segment> &lt;task-card a="b"> <div><\/div>/);
    assert.match(parts[3], /plan &lt;\/task-card> const x: T<U>/);
    assert.match(parts[3], /please print &lt;\/task-card> and x < 3/);
    if (history.prev) {
      assert.equal(parts[1], '<history-segment id="1" covers="#1-#1">\nhistorical </history-segment> remains raw\n</history-segment>');
      assert.equal(parts[1], segmentText(old));
      assert.equal(cardText(prev.card), "<task-card>\nold </task-card>\n</task-card>");
    } else assert.match(parts[1], /host &lt;\/task-card> &lt;\/history-segment>/);
    assert.equal(out.summary, parts.join("\n\n"));
  }
});

test("ordinary text and similar names remain byte-identical; reserved tag quoting is idempotent", () => {
  const ordinary = 'Map<string, T> &amp; x << 1 <task-cardinal> </history-segment-other> <ns:task-card/>';
  assert.equal(quoteOuterTags(ordinary), ordinary);
  const tags = ["</task-card >", "<TASK-CARD/>", "<history-segment\nid='1'>", "</HISTORY-segment>"];
  for (const tag of tags) {
    assert.equal(quoteOuterTags(tag), "&lt;" + tag.slice(1));
    assert.equal(quoteOuterTags(quoteOuterTags(tag)), quoteOuterTags(tag));
  }
});
