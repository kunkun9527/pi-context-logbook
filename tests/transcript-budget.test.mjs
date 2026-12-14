import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTextTokens, FULL_CAPS, numberEntries, renderWithin } from "../src/history.ts";

test("even the last-resort transcript cut fits the estimated window and marks lost sources", () => {
  for (const body of ["你", "x", "😀中"]) {
    const entries = Array.from({ length: 25 }, (_, i) => ({
      id: String(i), type: "message", message: { role: "user", content: body.repeat(1000) + " END" },
    }));
    const seq = numberEntries(entries);
    for (const limit of [0, 1, 17, 256, 7500]) {
      const { text, shortened } = renderWithin(entries, seq, limit, FULL_CAPS);
      assert.ok(estimateTextTokens(text) <= limit);
      assert.ok(text.isWellFormed());
      if (limit >= 256) assert.match(text, / END$/);
      if (limit === 0) assert.equal(shortened.length, entries.length);
      if (limit <= 256) assert.ok(shortened.length >= entries.length - 1);
      if (body === "你" && limit === 7500) {
        // Exact attribution: only omitted prefix entries are marked, surviving full-cap tail entries are not.
        assert.ok(shortened.length > 0 && shortened.length < entries.length);
        assert.equal(shortened[0], 1);
        assert.equal(shortened.at(-1), shortened.length);
      }
    }
  }
});
