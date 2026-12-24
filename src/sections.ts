// Earlier messages may be cited (e.g. "replaces #12"); only the task card may
// also cite the preserved tail. A range must be ordered and valid at BOTH ends.
function validSources(text: string, upper: number): boolean {
  for (const [, first, last] of text.matchAll(/#(\d+)(?:[ \t]*[-–—][ \t]*#?(\d+))?/g)) {
    const lo = Number(first);
    const hi = Number(last ?? first);
    if (lo < 1 || hi < lo || hi > upper) return false;
  }
  return true;
}

interface ParsedSpec {
  ranges: Array<[number, number]>;
  min: number;
  max: number;
}

function parseSourceSpec(spec: string, upper: number): ParsedSpec | undefined {
  const trimmed = spec.trim();
  if (!trimmed) return undefined;
  const ranges: Array<[number, number]> = [];
  let min = Infinity;
  let max = -Infinity;
  for (const part of trimmed.split(/[,;]/)) {
    const m = /^#?(\d+)(?:[ \t]*[-–—][ \t]*#?(\d+))?$/.exec(part.trim());
    if (!m) return undefined;
    const lo = Number(m[1]);
    const hi = Number(m[2] ?? m[1]);
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 1 || hi < lo || hi > upper) return undefined;
    ranges.push([lo, hi]);
    if (lo < min) min = lo;
    if (hi > max) max = hi;
  }
  return ranges.length ? { ranges, min, max } : undefined;
}

function formatSourceSpec(ranges: ReadonlyArray<[number, number]>): string {
  return "[" + ranges.map(([lo, hi]) => (lo === hi ? `#${lo}` : `#${lo}–#${hi}`)).join(", ") + "]";
}

interface StructuredItem {
  spec: ParsedSpec;
  text: string;
}

function parseStructuredItems(body: string, upper: number):
  { ok: true; items: StructuredItem[]; rendered: string } | { ok: false; issue: FormatIssue } {
  let rest = body.trim();
  const items: StructuredItem[] = [];
  while (rest) {
    const open = /^<item\s+sources=(?:"([^"]*)"|'([^']*)')\s*>/.exec(rest);
    if (!open) return { ok: false, issue: "opening" };
    const close = "</item>";
    const end = rest.indexOf(close, open[0].length);
    if (end < 0) return { ok: false, issue: "closing" };
    const inner = rest.slice(open[0].length, end).trim();
    if (!inner) return { ok: false, issue: "empty" };
    if (/<\/?(?:item|segment|card)\b/i.test(inner)) return { ok: false, issue: "nested" };
    const spec = parseSourceSpec((open[1] ?? open[2])!, upper);
    if (!spec) return { ok: false, issue: "segment-sources" };
    items.push({ spec, text: inner });
    rest = rest.slice(end + close.length).trimStart();
  }
  if (!items.length) return { ok: false, issue: "empty" };
  return {
    ok: true,
    items,
    rendered: items.map((it) => `${formatSourceSpec(it.spec.ranges)} ${it.text}`).join("\n"),
  };
}

function parseCardBody(body: string, cardTo: number): { ok: true; text: string } | { ok: false; issue: FormatIssue } {
  if (/^<sources\b/i.test(body)) {
    const open = /^<sources\s*>/.exec(body);
    if (!open) return { ok: false, issue: "opening" };
    const close = "</sources>";
    const end = body.indexOf(close, open[0].length);
    if (end < 0) return { ok: false, issue: "closing" };
    const specText = body.slice(open[0].length, end).trim();
    const rest = body.slice(end + close.length).trim();
    if (!rest) return { ok: false, issue: "empty" };
    if (/<\/?(?:sources|segment|card)\b/i.test(rest)) return { ok: false, issue: "nested" };
    if (specText.toLowerCase() !== "none" && !parseSourceSpec(specText, cardTo)) {
      return { ok: false, issue: "card-sources" };
    }
    return { ok: true, text: rest };
  }
  if (/<\/?sources\b/i.test(body)) return { ok: false, issue: "nested" };
  if (!validSources(body, cardTo)) return { ok: false, issue: "card-sources" };
  return { ok: true, text: body };
}

function unwrapOuterFence(text: string): string {
  const trimmed = text.trim();
  const m = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  return m ? m[1]!.trim() : trimmed;
}

function extractRawSections(text: string, tags: string[]):
  { ok: true; bodies: string[] } | { ok: false; issue: FormatIssue } {
  let rest = unwrapOuterFence(text);
  const bodies: string[] = [];
  for (const tag of tags) {
    // Keep accepting the historical optional numeric id, never use it as state.
    const open = /^<(segment(?:\s+id="[1-9]\d*")?|card)\s*>/.exec(rest);
    if (!open || open[1]!.split(/\s/, 1)[0] !== tag) return { ok: false, issue: "opening" };
    const start = open[0];
    const close = "</" + tag + ">";
    const end = rest.indexOf(close, start.length);
    if (end < 0) return { ok: false, issue: "closing" };
    const body = rest.slice(start.length, end).trim();
    if (!body) return { ok: false, issue: "empty" };
    if (/<\/?(?:segment|card)\b/i.test(body)) return { ok: false, issue: "nested" };
    bodies.push(body);
    rest = rest.slice(end + close.length).trimStart();
  }
  if (!rest && bodies.length) return { ok: true, bodies };
  return { ok: false, issue: "trailing" };
}

const issues = ["bounds", "opening", "closing", "empty", "nested", "segment-sources",
  "card-sources", "trailing", "mixed-sources"] as const;
export type FormatIssue = typeof issues[number];
export function isFormatIssue(value: unknown): value is FormatIssue {
  return typeof value === "string" && (issues as readonly string[]).includes(value);
}

/** Consume the entire response in order. Never fish the first plausible
 *  tag pair out of a quoted example, a nested tag or a second answer. */
export function parseSections(text: string, tags: string[], from: number, to: number, cardTo = to,
  onReject?: (issue: FormatIssue) => void): string[] | undefined {
  const reject = (issue: FormatIssue): undefined => { onReject?.(issue); return undefined; };
  if (![from, to, cardTo].every(Number.isSafeInteger) || from < 1 || from > to || to > cardTo) return reject("bounds");
  const raw = extractRawSections(text, tags);
  if (!raw.ok) return reject(raw.issue);
  const parts: string[] = [];
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i]!;
    const body = raw.bodies[i]!;
    if (tag === "card") {
      const card = parseCardBody(body, cardTo);
      if (!card.ok) return reject(card.issue);
      parts.push(card.text);
    } else if (/^<item\b/i.test(body)) {
      const structured = parseStructuredItems(body, to);
      if (!structured.ok) return reject(structured.issue);
      parts.push(structured.rendered);
    } else {
      if (/<\/?item\b/i.test(body)) return reject("nested");
      if (!validSources(body, to)) return reject("segment-sources");
      parts.push(body);
    }
  }
  return parts;
}

/** Narrow recovery for otherwise valid segment + card answers. The original
 *  parser remains strict: first validate the whole envelope and BOTH endpoints
 *  against the visible input, then keep only independently anchored old items.
 *  A continuation belongs to its entire item, not to the next surviving line. */
export function recoverTailItems(text: string, from: number, to: number, cardTo: number) {
  if (![from, to, cardTo].every(Number.isSafeInteger) || from < 1 || from > to || cardTo <= to) return;
  const raw = extractRawSections(text, ["segment", "card"]);
  if (!raw.ok) return;
  const [segBody, cardBody] = [raw.bodies[0]!, raw.bodies[1]!];
  const card = parseCardBody(cardBody, cardTo);
  if (!card.ok) return;

  if (/^<item\b/i.test(segBody)) {
    const structured = parseStructuredItems(segBody, cardTo);
    if (!structured.ok) return;
    if (structured.items.every((it) => it.spec.max <= to)) return;
    const kept: StructuredItem[] = [];
    let mixed = false;
    for (const it of structured.items) {
      if (it.spec.max <= to) kept.push(it);
      else if (it.spec.min <= to) mixed = true;
    }
    if (!kept.length || !kept.some((it) => it.spec.max >= from)) return;
    return {
      parts: [kept.map((it) => `${formatSourceSpec(it.spec.ranges)} ${it.text}`).join("\n"), card.text],
      mixed,
    };
  }

  if (/<\/?item\b/i.test(segBody)) return;
  if (!validSources(segBody, cardTo) || validSources(segBody, to)) return;

  // An indented reference can be nested under a different item. Never
  // promote it to an independent note, or reinterpret examples in fences.
  if (/`{3,}|~{3,}/.test(segBody)) return;
  const kept: string[] = [];
  let mixed = false;
  for (const item of segBody.split(/(?=^(?:[-*+][ \t]+)?\[?#\d)/m)) {
    const anchor = /^(?:[-*+][ \t]+)?(\[?)#(\d+)(?:[ \t]*[-–—][ \t]*#?\d+)?(\]?)[ \t]+/.exec(item);
    if (!anchor || !!anchor[1] !== !!anchor[3] || Number(anchor[2]) < from) return;
    const body = item.slice(anchor[0].length);
    if (!body.trim() || /^[-–—][ \t]*#?\d/.test(body)) return;
    if (validSources(item, to)) kept.push(item);
    // A crossing range or any old reference in a discarded item means
    // we may lose information. Never clamp, renumber or keep its prose.
    else if (Array.from(item.matchAll(/#(\d+)/g)).some(m => Number(m[1]) <= to)) mixed = true;
  }
  if (!kept.length) return;
  return { parts: [kept.join("").trim(), card.text], mixed };
}
