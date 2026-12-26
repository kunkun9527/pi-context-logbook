import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import extension from "../index.ts";
import { estimateTextTokens } from "../src/history.ts";
import { DETAILS_KIND } from "../src/state.ts";
import { buildView } from "../src/view.ts";

test("extension's actual fixed tool and opening text stay inside their lightweight token budgets", () => {
  const tools = [];
  extension({ on() {}, registerCommand() {}, registerTool(tool) { tools.push(tool); } });
  assert.deepEqual(tools.map(t => t.name), ["recall"]);
  const tool = tools[0];
  const declaration = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
  const toolTokens = estimateTextTokens(declaration) + estimateTextTokens(tool.promptSnippet ?? "") +
    (tool.promptGuidelines ?? []).reduce((n, s) => n + estimateTextTokens(s), 0);
  // This is the extension's deterministic text estimate, not a provider wire bill.
  assert.ok(toolTokens <= 250, `recall declaration: ~${toolTokens} tokens (budget 250)`);
  const details = { kind: DETAILS_KIND, v: 1, segments: [{ id: 1, from: 1, to: 1, text: "variable notes" }],
    card: "variable card", nextId: 2 };
  const view = buildView([{ role: "compactionSummary" }], [{ id: "c", type: "compaction", details }], "keep");
  const summaryAt = view.messages.findIndex(m => m.role === "custom");
  assert.ok(summaryAt >= 0);
  const opening = view.messages.slice(0, summaryAt).flatMap(m => m.content).map(p => p.text);
  const openingTokens = opening.reduce((n, s) => n + estimateTextTokens(s), 0);
  const headerTokens = estimateTextTokens(view.messages[summaryAt].content[0].text);
  assert.ok(openingTokens <= 24, `compacted opening exchange: ~${openingTokens} tokens (budget 24)`);
  assert.ok(headerTokens <= 140, `fixed summary header: ~${headerTokens} tokens (budget 140)`);
});

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
test("release manifest advertises existing packaged entry points and only minisearch as a runtime dependency", () => {
  assert.deepEqual(Object.keys(manifest.dependencies), ["minisearch"]);
  assert.deepEqual(Object.keys(manifest.optionalDependencies ?? {}), []);
  assert.ok(manifest.files.length && manifest.pi.extensions.length);
  const roots = manifest.files.map(p => {
    const path = resolve(root, p);
    assert.ok(relative(root, path) && !relative(root, path).startsWith(".."));
    assert.ok(statSync(path, { throwIfNoEntry: false }), `missing files entry: ${p}`);
    return path;
  });
  for (const p of manifest.pi.extensions) {
    const path = resolve(root, p);
    assert.ok(statSync(path, { throwIfNoEntry: false })?.isFile(), `missing Pi entry: ${p}`);
    assert.ok(roots.some(r => r === path || (!relative(r, path).startsWith("..") && statSync(r).isDirectory())),
      `Pi entry not included in files: ${p}`);
  }
});

// Scan only shipped sources, never the user's session, home or environment.
// Report filenames, not matching lines or credential values.
const privatePath = /(?:\/(?:home|Users)\/[\w.-]+\/|[A-Za-z]:[\\/]+Users[\\/]+[\w. -]+[\\/]+)/;
const credential = /(?:\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[A-Za-z0-9_-]{35}\b|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----)/;
function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(f => {
    const path = join(dir, f.name);
    return f.isDirectory() ? sourceFiles(path) : /\.[cm]?[jt]sx?$/.test(f.name) ? [path] : [];
  });
}
test("shipped implementation has no personal absolute paths or common credential literals", () => {
  assert.ok(privatePath.test("/" + "Users/example/file") && privatePath.test("Z:" + "\\Users\\example\\file"));
  assert.ok(credential.test("gh" + "p_" + "a".repeat(20)));
  assert.ok(credential.test("-----BEGIN " + "PRIVATE KEY-----"));
  assert.ok(!credential.test("process.env.OPENAI_API_KEY") && !privatePath.test("docs/config.ts"));
  for (const path of [join(root, "index.ts"), ...sourceFiles(join(root, "src"))]) {
    const source = readFileSync(path, "utf8");
    assert.ok(!privatePath.test(source), `personal absolute path: ${relative(root, path)}`);
    assert.ok(!credential.test(source), `possible credential literal: ${relative(root, path)}`);
  }
});
