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
  let rest = text.trim();
  const parts: string[] = [];
  for (const tag of tags) {
    // Keep accepting the historical optional numeric id, never use it as state.
    const open = /^<(segment(?:\s+id="[1-9]\d*")?|card)\s*>/.exec(rest);
    if (!open || open[1]!.split(/\s/, 1)[0] !== tag) return reject("opening");
    const start = open[0];
    const close = "</" + tag + ">";
    const end = rest.indexOf(close, start.length);
    if (end < 0) return reject("closing");
    const body = rest.slice(start.length, end).trim();
    if (!body) return reject("empty");
    if (/<\/?(?:segment|card)\b/i.test(body)) return reject("nested");
    if (!validSources(body, tag === "card" ? cardTo : to)) return reject(tag === "card" ? "card-sources" : "segment-sources");
    parts.push(body);
    rest = rest.slice(end + close.length).trimStart();
  }
  if (!rest && parts.length) return parts;
  return reject("trailing");
}

/** Narrow recovery for otherwise valid segment + card answers. The original
 *  parser remains strict: first validate the whole envelope and BOTH endpoints
 *  against the visible input, then keep only independently anchored old items.
 *  A continuation belongs to its entire item, not to the next surviving line. */
export function recoverTailItems(text: string, from: number, to: number, cardTo: number) {
  if (cardTo <= to) return;
  const parts = parseSections(text, ["segment", "card"], from, cardTo);
  if (!parts || validSources(parts[0]!, to)) return;

  // An indented reference can be nested under a different item. Never
  // promote it to an independent note, or reinterpret examples in fences.
  if (/`{3,}|~{3,}/.test(parts[0]!)) return;
  const kept: string[] = [];
  let mixed = false;
  for (const item of parts[0]!.split(/(?=^(?:[-*+][ \t]+)?\[?#\d)/m)) {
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
  return { parts: [kept.join("").trim(), parts[1]!], mixed };
}
