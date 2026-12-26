// Bounded local settings reads. Check the opened file too: a path can be
// replaced between stat and open, or the same file can grow while being read.
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";

export const MAX_SETTINGS_BYTES = 1 << 20;

const WIN_BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

/** On Windows, replacing or opening a file while another process holds a handle
 *  can fail transiently with EPERM/EACCES/EBUSY. Retry briefly with backoff. */
export function retryWinBusy<T>(fn: () => T): T {
  if (process.platform !== "win32") return fn();
  let delay = 2;
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 15 || !code || !WIN_BUSY_CODES.has(code)) throw e;
      Atomics.wait(sleepBuf, 0, 0, delay);
      delay = Math.min(32, delay * 2);
    }
  }
}

function checkFile(stat: Stats): void {
  if (!stat.isFile()) throw new Error("not a regular settings file");
  if (stat.size > MAX_SETTINGS_BYTES) throw new Error("settings file exceeds 1 MiB");
}

export function readBoundedJson(path: string): unknown {
  return retryWinBusy(() => {
    checkFile(statSync(path)); // also rejects non-files on systems without O_NONBLOCK
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      checkFile(stat);
      const chunks: Buffer[] = [];
      let bytes = 0;
      for (;;) {
        // Use the on-disk size only as an allocation hint, not as a trusted bound.
        const chunk = Buffer.allocUnsafe(Math.min(16_384, Math.max(256, stat.size - bytes + 1), MAX_SETTINGS_BYTES - bytes + 1));
        const n = readSync(fd, chunk, 0, chunk.length, null);
        if (!n) break;
        bytes += n;
        if (bytes > MAX_SETTINGS_BYTES) throw new Error("settings file exceeds 1 MiB");
        chunks.push(chunk.subarray(0, n));
      }
      // Windows editors may prefix UTF-8 JSON with a BOM (accepted by Pi).
      const text = Buffer.concat(chunks, bytes).toString("utf8");
      return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } finally {
      closeSync(fd);
    }
  });
}
