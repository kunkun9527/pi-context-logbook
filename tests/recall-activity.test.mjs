import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../index.ts";
import { estimateBranchTokens } from "../src/compact.ts";

const msg = (n, body = "body".repeat(20)) => ({ id: "m" + n, type: "message", message: { role: "user", content: body } });
const compaction = (id, first, summary = "notes") => ({ id, type: "compaction", firstKeptEntryId: "m" + first, summary });

test("recall counts actual hits once per range; last committed cut is independent of later turns or persisted old segments", async t => {
  const dir = mkdtempSync(join(tmpdir(), "recall-activity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.PI_CODING_AGENT_DIR = dir;
  const events = {}, commands = {}, tools = {};
  extension({
    on(name, fn) { (events[name] ??= []).push(fn); },
    registerCommand(name, cmd) { commands[name] = cmd; },
    registerTool(tool) { tools[tool.name] = tool; },
  });
  const branch = [msg(1), msg(2), msg(3), msg(4), compaction("c1", 3)];
  const hidden = { id: "m5", type: "message", message: { role: "bashExecution", excludeFromContext: true, command: "hidden" } };
  let last = "", session = "a";
  const ctx = { hasUI: false, sessionManager: { getBranch: () => branch.slice(), getSessionId: () => session },
    modelRegistry: {}, getContextUsage: () => ({ tokens: 1 }), ui: { notify(s) { last = s; } } };
  const fire = async (name) => { for (const fn of events[name] ?? []) await fn({}, ctx); };
  const recall = params => tools.recall.execute("", params, undefined, undefined, ctx);
  const status = async () => { await commands["ctx-status"].handler("", ctx); return last; };
  const clear = async () => { const s = await status(); assert.match(s, /0 calls · 0 query · 0 range · 0 range hits/); assert.doesNotMatch(s, /last compaction:/); };

  await fire("session_start");
  await clear();
  branch.push(hidden, msg(6));
  const before = estimateBranchTokens(branch);
  branch.push(compaction("c2", 6));
  const after = estimateBranchTokens(branch);
  branch.push(msg(7, "later".repeat(5_000)));
  assert.match(await status(), new RegExp("~" + before + " → ~" + after + " visible text tokens"));
  await recall({ query: "body" });
  await recall({ from: 1, to: 2 }); // old cut
  await recall({ from: 4, to: 3 }); // two new-cut numbers, reversed, one hit
  await recall({ from: 5 });         // hidden command was numbered but not returned
  await recall({ from: 100 });       // out of range
  await recall({});                 // counts as a call, not a query or retrieval
  assert.match(await status(), /6 calls · 1 query · 4 range · 1 range hits/);

  branch.push(compaction("c3", 7));
  await recall({ from: 4 });
  await recall({ from: 5, to: 6, query: "ignored" });
  assert.match(await status(), /8 calls · 1 query · 6 range · 2 range hits/);
  await fire("session_tree"); await clear();
  await recall({ from: 6 }); // cut predates new tree visit
  assert.match(await status(), /1 calls · 0 query · 1 range · 0 range hits/);
  session = "b"; await fire("session_start"); await clear();
  await recall({ from: 7 }); await fire("session_shutdown"); await clear();
});
