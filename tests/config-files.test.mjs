import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { DEFAULT_CONFIG, parseConfig, fieldWarnings, loadConfig, saveConfigField } from "../src/config.ts";
import { MAX_SETTINGS_BYTES, readBoundedJson } from "../src/json-file.ts";

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "logbook-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return join(dir, "settings.json");
}

test("missing settings stay quiet; malformed JSON falls back with a warning and preserves malformed bytes until explicitly repaired", t => {
  const path = fixture(t);
  assert.deepEqual(loadConfig(path), { config: DEFAULT_CONFIG, warnings: [] });
  fs.writeFileSync(path, '\uFEFF{"idleCompact":true}');
  assert.equal(loadConfig(path).config.idleCompact, true);
  assert.deepEqual(loadConfig(path).warnings, []);
  const damaged = '{"idleCompact":true,}';
  fs.writeFileSync(path, damaged);
  assert.deepEqual(loadConfig(path).config, DEFAULT_CONFIG);
  assert.match(loadConfig(path).warnings.join(" "), /invalid JSON/);
  assert.throws(() => saveConfigField("idleCompact", true, path), /repair|reset/i);
  assert.throws(() => fieldWarnings("idleCompact", true, path), /repair|reset/i);
  assert.equal(fs.readFileSync(path, "utf8"), damaged);
  fs.writeFileSync(path, "{}");
  saveConfigField("idleCompact", true, path);
  assert.equal(loadConfig(path).config.idleCompact, true);
  assert.deepEqual(loadConfig(path).warnings, []);
});

test("read limit is inclusive and counted in bytes, including multibyte text across buffers", t => {
  const path = fixture(t);
  const prefix = '{"model":"p/' + "a".repeat(16383 - '{"model":"p/'.length);
  const exact = (prefix + 'é😀"}').padEnd(MAX_SETTINGS_BYTES - 3);
  // 'é' needs one extra byte and '😀' needs two beyond JS string length.
  assert.equal(Buffer.byteLength(exact), MAX_SETTINGS_BYTES);
  fs.writeFileSync(path, exact);
  assert.deepEqual(readBoundedJson(path), JSON.parse(exact));
  assert.deepEqual(loadConfig(path).warnings, []);
  fs.appendFileSync(path, " ");
  const loaded = loadConfig(path);
  assert.deepEqual(loaded.config, DEFAULT_CONFIG);
  assert.match(loaded.warnings.join(" "), /exceeds 1 MiB/);
  assert.throws(() => saveConfigField("idleCompact", true, path), /exceeds 1 MiB/);
  assert.equal(fs.statSync(path).size, MAX_SETTINGS_BYTES + 1);
});

test("a growing regular file cannot bypass the descriptor's size limit", t => {
  const path = fixture(t);
  fs.writeFileSync(path, "{}");
  const fstat = fs.fstatSync;
  const mock = t.mock.method(fs, "fstatSync", fd => {
    const initial = fstat(fd);
    fs.truncateSync(path, MAX_SETTINGS_BYTES + 1);
    return initial;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => readBoundedJson(path), /exceeds 1 MiB/);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("non-regular settings give defaults and are not replaced on save", t => {
  const path = fixture(t);
  fs.mkdirSync(path);
  assert.deepEqual(loadConfig(path).config, DEFAULT_CONFIG);
  assert.match(loadConfig(path).warnings.join(" "), /regular settings file/);
  assert.throws(() => saveConfigField("idleCompact", true, path), /regular settings file/);
  assert.equal(fs.statSync(path).isDirectory(), true);
});

test("a FIFO with no writer returns immediately and never replaces the pipe", { skip: process.platform === "win32" }, t => {
  const path = fixture(t);
  assert.equal(spawnSync("mkfifo", [path]).status, 0);
  const module = new URL("../src/json-file.ts", import.meta.url).href;
  const cmd = 'const {readBoundedJson}=await import(process.argv[1]); try{readBoundedJson(process.argv[2]);process.exitCode=1;}catch(e){if(!/regular settings file/.test(e.message))throw e;}';
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", cmd, module, path], { timeout: 5000, encoding: "utf8" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.statSync(path).isFIFO(), true);
});

test("atomic saves preserve fields, owner-only permissions and do not touch legacy .tmp", t => {
  const path = fixture(t);
  fs.writeFileSync(path, JSON.stringify({ model: "other/x", keepUnknown: [3, 4] }));
  fs.writeFileSync(path + ".tmp", "owned by another writer");
  assert.deepEqual(fieldWarnings("idleCompact", true, path), []);
  saveConfigField("idleCompact", true, path);
  assert.deepEqual(readBoundedJson(path), { model: "other/x", keepUnknown: [3, 4], idleCompact: true });
  if (process.platform !== "win32") assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path + ".tmp", "utf8"), "owned by another writer");
});

test("a failed rename removes only its private temp and preserves the last complete target", t => {
  const path = fixture(t);
  fs.writeFileSync(path, "{}");
  const staged = [];
  const rename = t.mock.method(fs, "renameSync", (from, to) => {
    assert.equal(to, path);
    assert.equal(dirname(from), dirname(path));
    assert.notEqual(from, path + ".tmp");
    staged.push(from);
    assert.deepEqual(JSON.parse(fs.readFileSync(from)), { idleCompact: true });
    throw new Error("simulated replacement failure");
  });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 2; i++) assert.throws(() => saveConfigField("idleCompact", true, path), /simulated replacement failure/);
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(new Set(staged).size, 2);
  assert.deepEqual(fs.readdirSync(dirname(path)), [basename(path)]);
  assert.equal(fs.readFileSync(path, "utf8"), "{}");
});

test("independent processes atomically publish complete snapshots without colliding temps", {timeout: 10000}, async t => {
  const path = fixture(t);
  fs.writeFileSync(path, JSON.stringify({ model: "p/start", untouched: 42 }));
  const n = 4;
  const url = new URL("../src/config.ts", import.meta.url).href;
  const body = `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(s,c,next){ return s === "@earendil-works/pi-coding-agent"
      ? {shortCircuit:true,url:"data:text/javascript,export const getAgentDir=()=>'.'"} : next(s,c); } });
    const { saveConfigField } = await import(process.argv[1]);
    process.once("message", () => {
      for (let i=0;i<20;i++) saveConfigField("model", "p/"+process.argv[3]+"-"+i, process.argv[2]);
      process.disconnect();
    });
    process.send("ready");
  `;
  const group = Array.from({length: n}, (_, i) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", body, url, path, String(i)], {stdio:["ignore", "ignore", "inherit", "ipc"]});
    return { child, ready: once(child, "message"), exit: once(child, "exit") };
  });
  try {
    await Promise.all(group.map(p => p.ready));
    group.forEach(p => p.child.send("go"));
    const read = () => {
      const value = readBoundedJson(path);
      assert.equal(value.untouched, 42);
      assert.match(value.model, /^p\/(?:start|[0-3]-\d+)$/);
    };
    do { read(); await new Promise(resolve => setImmediate(resolve)); } while (group.some(p => p.child.exitCode === null && !p.child.signalCode));
    assert.deepEqual(await Promise.all(group.map(p => p.exit)), Array(n).fill([0, null]));
  } finally {
    for (const p of group) if (p.child.exitCode === null && !p.child.signalCode) p.child.kill();
    await Promise.allSettled(group.map(p => p.exit));
  }
  assert.match(readBoundedJson(path).model, /^p\/[0-3]-19$/);
  assert.deepEqual(fs.readdirSync(dirname(path)), [basename(path)]);
});

test("non-object JSON is never silently replaced", t => {
  const path = fixture(t);
  for (const original of ["[]", "null", "42"]) {
    fs.writeFileSync(path, original);
    assert.throws(() => saveConfigField("idleCompact", true, path), /repair|reset/i);
    assert.equal(fs.readFileSync(path, "utf8"), original);
  }
});

test("model config requires non-empty provider and id; hard limit never precedes trigger", () => {
  for (const model of ["/", "/m", "p/", "p/  ", " /m"]) {
    const result = parseConfig({ model });
    assert.equal(result.config.model, "main", model);
    assert.match(result.warnings.join(" "), /provider\/id/);
  }
  assert.equal(parseConfig({ model: " p/vendor/model " }).config.model, "p/vendor/model");
  const result = parseConfig({ triggerTokens: 40_000, hardTokens: 20_000 });
  assert.equal(result.config.hardTokens, 40_000);
  assert.match(result.warnings.join(" "), /hardTokens/);
});
