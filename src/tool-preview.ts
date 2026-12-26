// Views only: the original output remains in Pi. Budgets count the rendered
// UTF-16 characters, including quoting, separators and the recovery hint.
export function quoteHeaders(text: string): string {
  return text.replace(/^(?=\[#\d)/gm, "> ");
}

function head(s: string, n: number): string {
  if (n >= s.length) return s;
  return s.slice(0, n > 0 && /[\uDC00-\uDFFF]/.test(s[n]!) ? n - 1 : n);
}

function tail(s: string, n: number): string {
  if (n >= s.length) return s;
  const start = s.length - n;
  return s.slice(start + (/[\uDC00-\uDFFF]/.test(s[start] ?? "") ? 1 : 0));
}

const kind = (value: unknown): string => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const label = (s: string): string => JSON.stringify(s.length <= 32 ? s : head(s, 31) + "…");

// Shallow samples: never recursively stringify a large/deep subtree or expose
// its contents as literal transcript lines.
function sample(value: unknown): string {
  if (typeof value === "string") return label(value);
  if (Array.isArray(value)) return `array(${value.length})`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    const pairs: string[] = [];
    for (const key of keys.slice(0, 3)) {
      const item = (value as Record<string, unknown>)[key];
      pairs.push(label(key) + ":" + (item !== null && typeof item === "object" ? kind(item) : sample(item)));
    }
    return "{" + pairs.join(", ") + (keys.length > 3 ? ", …" : "") + "}";
  }
  return String(value);
}

function ends(title: string, first: string, last: string, room: number): string {
  const intro = title + "\nfirst: ", mid = "\nlast: ";
  const half = Math.max(0, Math.floor((room - intro.length - mid.length) / 2));
  return head(intro + head(first, half) + mid + head(last, half), room);
}

// Bound parse allocations for pathological multi-megabyte/deep tool results.
// Oversize, malformed or mixed records still get the ordinary text/log view.
const PARSE_LIMIT = 2 * 1024 * 1024;
// For a much larger stream validate object-shaped line boundaries without
// copying the lines, then parse only the first, last and quartile records.
// A sampled preview explicitly does not certify the unsampled interiors.
function sampledLines(text: string, room: number): string | undefined {
  if (!/^\s*\{/.test(text) || !text.includes("\n")) return;
  type Row = [number, number];
  const probes: Row[] = [];
  let count = 0, last: Row | undefined, quartile = 1;
  const space = (i: number) => text[i] === " " || text[i] === "\t" || text[i] === "\r";
  for (let pos = 0; pos < text.length;) {
    let start = pos, end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    pos = end + 1;
    while (start < end && space(start)) start++;
    while (start < end && space(end - 1)) end--;
    if (start === end) continue;
    if (text[start] !== "{" || text[end - 1] !== "}") return;
    count++;
    last = [start, end];
    if (count === 1 || (quartile <= 3 && pos >= text.length * quartile / 4)) probes.push(last);
    while (quartile <= 3 && pos >= text.length * quartile / 4) quartile++;
  }
  if (!last || count < 2) return;
  if (probes.at(-1) !== last) probes.push(last);
  try {
    let first = "", end = "";
    for (const [a, b] of probes) {
      if (b - a > 128 * 1024) return; // a single giant sampled record: use the bounded text view
      const obj: unknown = JSON.parse(text.slice(a, b));
      if (kind(obj) !== "object") return;
      end = sample(obj);
      if (!first) first = end;
    }
    return ends(`NDJSON (${count} nonblank lines; sampled)`, first, end, room);
  } catch { return; }
}

function structure(text: string, room: number): string | undefined {
  if (text.length > PARSE_LIMIT) return sampledLines(text, room);
  if (!/^\s*(?:\[|\{)/.test(text)) return;
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value)) return value.length === 0 ? head("JSON array (0 elements)", room) : ends(`JSON array (${value.length} elements)`, sample(value[0]), sample(value.at(-1)), room);
    if (value !== null && typeof value === "object") {
      const keys = Object.keys(value);
      const fields = keys.slice(0, 12).map(k => label(k) + ": " + kind((value as Record<string, unknown>)[k]));
      return head(`JSON object (${keys.length} keys): ` + fields.join(", ") + (keys.length > fields.length ? ", …" : ""), room);
    }
  } catch { /* Could be a stream of JSON objects rather than one document. */ }
  if (!/^\s*\{/.test(text) || !text.includes("\n")) return;
  let count = 0, first = "", last: unknown;
  try {
    for (const m of text.matchAll(/[^\r\n]+/g)) {
      if (!m[0].trim()) continue;
      last = JSON.parse(m[0]);
      if (kind(last) !== "object") return;
      if (++count === 1) first = sample(last);
    }
  } catch { return; }
  if (count > 1) return ends(`NDJSON (${count} records)`, first, sample(last), room);
}

const ERROR = /\b(?:errors?|exceptions?|fail(?:ed|ure)?|fatal|panic|traceback|TS\d{4,5})\b|(?:Error|Exception):|\bHTTP(?:\/\d+(?:\.\d+)?)?[ \t]+[45]\d\d\b/gi;
function firstError(text: string) {
  for (const match of text.matchAll(ERROR)) {
    // Routine counters ("0 failed", "errors: 0") are not an error excerpt.
    const at = match.index!, end = at + match[0].length;
    if (/\b(?:0|no)[ \t]+$/i.test(text.slice(Math.max(0, at - 16), at)) ||
        /^:?[ \t]+(?:0\b|none\b)/i.test(text.slice(end, end + 16))) continue;
    return match;
  }
}
const lineBreak = /\r\n|[\r\n\u2028\u2029]/g;

function errorExcerpt(text: string, at: number, room: number): string {
  // Include nearby lines when short; center on the diagnostic itself even if
  // the error is thousands of columns into a single long line.
  let line = 1;
  for (const _ of text.slice(0, at).matchAll(lineBreak)) line++;
  const prefix = `[error at line ${line}] `;
  if (room <= prefix.length + 8) return "";
  const n = room - prefix.length;
  const left = Math.floor(n / 4);
  const before = tail(text.slice(0, at), left);
  const after = head(text.slice(at), n - before.length);
  return prefix + head(quoteHeaders(before + after), n);
}

export function toolPreview(text: string, max: number, note = "recall can fetch the original"): string {
  const cap = Math.max(0, Math.floor(max) || 0);
  if (text.length <= cap) {
    const quoted = quoteHeaders(text);
    if (quoted.length <= cap) return quoted;
  }
  const marker = quoteHeaders(`\n…[chars omitted; ${note}]…\n`);
  if (cap < marker.length) return head("…[recall]…", cap);
  const room = cap - marker.length;
  const summary = structure(text, room);
  if (summary !== undefined) return head(quoteHeaders(summary), room) + marker.trimEnd();

  const takeHead = (n: number) => head(quoteHeaders(head(text, n)), n);
  const takeTail = (n: number) => {
    const last = tail(quoteHeaders(tail(text, n)), n);
    // Cutting the quoted suffix may put an embedded marker at its new start.
    return /^\[#\d/.test(last) ? quoteHeaders(tail(last, Math.max(0, n - 2))) : last;
  };
  const gap = "\n…\n";
  let h = Math.floor(room * 0.65), t = room - h;
  let first = takeHead(h), last = takeTail(t), excerpt = "";
  // Check what actually survived quoting, not just the raw head's offsets.
  const match = room >= 55 && !firstError(first) ? firstError(text) : undefined;
  if (match && !(match.index >= text.length - t && last.includes(match[0]))) {
    excerpt = errorExcerpt(text, match.index, Math.floor(room * 0.55));
    if (excerpt) {
      h = Math.floor((room - excerpt.length - gap.length) * 0.6);
      t = room - h - excerpt.length - gap.length;
      first = takeHead(h);
      last = takeTail(t);
    }
  }
  return first + marker + (excerpt ? excerpt + gap : "") + last;
}
