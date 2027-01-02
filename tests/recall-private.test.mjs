import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import * as recall from "../src/recall.ts";

const branch = text => [{ type: "message", id: "m", message: { role: "user", content: text } }];
const exportPath = result => /written to (.+?)\. Read it/.exec(result)?.[1];
test("full recall exports immutable complete private files for the same range", t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), "recall-fixture-"));
  const mock = t.mock.method(os, "tmpdir", () => root);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); fs.rmSync(root, { recursive: true, force: true }); });
  const body = "字".repeat(15000) + "\nlast";
  const first = exportPath(recall.fetchRange(branch(body), 1, 1, "same", true));
  assert.ok(first);
  const expected = "[#1 user]\n" + body;
  assert.equal(fs.readFileSync(first, "utf8"), expected);
  const second = exportPath(recall.fetchRange(branch("B".repeat(55000)), 1, 1, "same", true));
  assert.notEqual(first, second);
  assert.equal(fs.readFileSync(first, "utf8"), expected);
  assert.equal(fs.readFileSync(second, "utf8"), "[#1 user]\n" + "B".repeat(55000));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(first).mode & 0o777, 0o600);
    assert.equal(fs.statSync(join(first, "..")).mode & 0o777, 0o700);
  }
});

test("spill failure returns a narrowing hint, never a partial export", t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), "recall-fixture-"));
  const tmp = t.mock.method(os, "tmpdir", () => root);
  const original = fs.writeFileSync;
  const writer = t.mock.method(fs, "writeFileSync", (file, body, opts) => { original(file, "partial", opts); throw Error("disk full"); });
  syncBuiltinESMExports();
  t.after(() => { tmp.mock.restore(); writer.mock.restore(); syncBuiltinESMExports(); fs.rmSync(root, { recursive: true, force: true }); });
  const result = recall.fetchRange(branch("x".repeat(55000)), 1, 1, "same", true);
  assert.match(result, /narrow/i);
  assert.equal(exportPath(result), undefined);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("independent recall stores retain their own indexes", async t => {
  const { default: MiniSearch } = await import("minisearch");
  const add = t.mock.method(MiniSearch.prototype, "addAll");
  const a = recall.createRecallIndex(), b = recall.createRecallIndex();
  assert.match(a.search(branch("alpha"), "alpha", 1, "s"), /1 matches/);
  assert.match(b.search(branch("beta"), "beta", 1, "s"), /1 matches/);
  b.clear();
  assert.match(a.search(branch("alpha"), "alpha", 1, "s"), /1 matches/);
  assert.equal(add.mock.callCount(), 2);
});

test("malformed blocks do not hide the usable text of neighboring messages", async () => {
  const corrupt = [
    { ...branch("alpha")[0], id: "a" },
    { ...branch([{ type: "text", text: "middle" }, null, { type: "text", text: 42 }, {}])[0], id: "b" },
    { ...branch("omega")[0], id: "c" },
    { type: "message", id: "d", message: { role: "assistant", content: [null, { type: "text", text: "answer" }, { type: "thinking", thinking: 12 }] } },
  ];
  const read = recall.fetchRange(corrupt, 1, 4, "s", true);
  for (const text of ["alpha", "middle", "omega", "answer", "unreadable"]) assert.ok(read.includes(text), text);
  assert.match(recall.search(corrupt, "omega", 2), /1 matches/);
  const { estimateBranchTokens } = await import("../src/compact.ts");
  assert.ok(estimateBranchTokens(corrupt) > 0);
});
