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

/** Consume the entire response in order. Never fish the first plausible
 *  tag pair out of a quoted example, a nested tag or a second answer. */
export function parseSections(text: string, tags: string[], from: number, to: number, cardTo = to): string[] | undefined {
  if (![from, to, cardTo].every(Number.isSafeInteger) || from < 1 || from > to || to > cardTo) return;
  let rest = text.trim();
  const parts: string[] = [];
  for (const tag of tags) {
    // Keep accepting the historical optional numeric id, never use it as state.
    const open = /^<(segment(?:\s+id="[1-9]\d*")?|card)\s*>/.exec(rest);
    if (!open || open[1]!.split(/\s/, 1)[0] !== tag) return;
    const start = open[0];
    const close = "</" + tag + ">";
    const end = rest.indexOf(close, start.length);
    if (end < 0) return;
    const body = rest.slice(start.length, end).trim();
    if (!body || /<\/?(?:segment|card)\b/i.test(body) || !validSources(body, tag === "card" ? cardTo : to)) return;
    parts.push(body);
    rest = rest.slice(end + close.length).trimStart();
  }
  if (!rest && parts.length) return parts;
}
