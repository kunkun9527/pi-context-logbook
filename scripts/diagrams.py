"""Generate the README diagrams (English + zh-CN).

Usage: python scripts/diagrams.py assets
"""
from pathlib import Path
import sys

OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)

FONT = "-apple-system, 'Segoe UI', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', Helvetica, Arial, sans-serif"
STYLE = """<style>
.fg{fill:#1f2328}.mu{fill:#59636e}.bx{fill:#f6f8fa;stroke:#d0d7de}
.ac{fill:#1a7f37}.acb{fill:#dafbe1;stroke:#1a7f37}
.bl{fill:#0969da}.blb{fill:#ddf4ff;stroke:#0969da}
.wr{fill:#9a6700}.wrb{fill:#fff8c5;stroke:#bf8700}
.ar{stroke:#8c959f}.arf{fill:#8c959f}.tr{fill:#eaeef2}
.er{fill:#cf222e}.erb{fill:#ffebe9;stroke:#cf222e}
@media (prefers-color-scheme: dark){
.fg{fill:#e6edf3}.mu{fill:#9198a1}.bx{fill:#151b23;stroke:#3d444d}
.ac{fill:#3fb950}.acb{fill:#0f2d1a;stroke:#3fb950}
.bl{fill:#4493f8}.blb{fill:#0d2240;stroke:#4493f8}
.wr{fill:#d29922}.wrb{fill:#2e2410;stroke:#d29922}
.ar{stroke:#6e7681}.arf{fill:#6e7681}.tr{fill:#262c36}
.er{fill:#f85149}.erb{fill:#3a1418;stroke:#f85149}}
</style>"""


def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def t(x, y, s, cls="fg", size=13, weight=None, anchor=None):
    a = f' font-weight="{weight}"' if weight else ""
    a += f' text-anchor="{anchor}"' if anchor else ""
    return f'<text x="{x}" y="{y}" class="{cls}" font-size="{size}"{a}>{esc(s)}</text>'


def lines(x, y, arr, cls="mu", size=12, lh=17):
    return "".join(t(x, y + i * lh, s, cls, size) for i, s in enumerate(arr))


def box(x, y, w, h, cls="bx", r=6):
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" class="{cls}" stroke-width="1.2"/>'


def harrow(x1, x2, y):
    return (f'<line x1="{x1}" y1="{y}" x2="{x2 - 7}" y2="{y}" class="ar" stroke-width="1.5"/>'
            f'<path d="M{x2 - 8},{y - 5} L{x2},{y} L{x2 - 8},{y + 5} Z" class="arf"/>')


def diamond(cx, cy, r=5):
    return f'<path d="M{cx},{cy - r} L{cx + r},{cy} L{cx},{cy + r} L{cx - r},{cy} Z" class="bl"/>'


def svg(w, h, title, body):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" '
            f'font-family="{FONT}" role="img">\n<title>{esc(title)}</title>\n{STYLE}\n{body}\n</svg>\n')


def how(L):
    W, H = 800, 360
    b = [t(24, 32, L["title"], "mu", 14)]
    xs, w, y, h = [24, 219, 414, 609], 167, 50, 148
    for i, (x, (cls, title, body)) in enumerate(zip(xs, L["steps"])):
        b.append(box(x, y, w, h, cls))
        b.append(f'<circle cx="{x + 22}" cy="{y + 24}" r="11" class="bl"/>')
        b.append(f'<text x="{x + 22}" y="{y + 28.5}" font-size="12.5" font-weight="700" fill="#ffffff" text-anchor="middle">{i + 1}</text>')
        b.append(t(x + 40, y + 29, title, "fg", 14, 600))
        b.append(lines(x + 14, y + 58, body, "mu", 12.5, 19))
        if i < 3:
            b.append(harrow(x + w + 3, xs[i + 1] - 3, y + h / 2))
    for x, (title, body) in zip([24, 408], L["side"]):
        b.append(box(x, 218, 368, 100, "wrb"))
        b.append(t(x + 16, 243, title, "fg", 13.5, 600))
        b.append(lines(x + 16, 266, body, "mu", 12.5, 19))
    b.append(t(24, 344, L["foot"], "mu", 12))
    return W, H, svg(W, H, L["title"], "\n".join(b))


def cache(L):
    W, H = 800, 420
    R = L["rows"]
    b = [t(24, 30, L["title"], "mu", 14)]
    col1 = [("sys", 70, 46), ("open", 120, 20), ("s1", 144, 24), ("s2", 172, 24), ("card", 200, 22), ("recent", 226, 40)]
    col2 = [("sys", 70, 46), ("open", 120, 20), ("s1", 144, 24), ("s2", 172, 24), ("s3", 200, 24), ("card", 228, 22), ("recent", 254, 40)]
    same = {"sys", "open", "s1", "s2"}
    for x, col, hdr, marks, colored in [(24, col1, L["hdr"][0], {"sys", "s2"}, False), (284, col2, L["hdr"][1], {"sys", "s3"}, True)]:
        b.append(t(x, 58, hdr, "fg", 13, 600))
        for key, y, h in col:
            cls = ("acb" if key in same else "wrb") if colored else "bx"
            b.append(box(x, y, 200, h, cls, 4))
            b.append(t(x + 10, y + h / 2 + 4.5, R[key], "fg", 12))
            if key in marks:
                b.append(diamond(x + 188, y + h / 2))
    for key, y, h in col1:
        if key in same:
            b.append(f'<line x1="226" y1="{y + h / 2}" x2="282" y2="{y + h / 2}" class="ar" stroke-width="1.2" stroke-dasharray="3 3"/>')
    for i, (kind, text) in enumerate(L["legend"]):
        y = 324 + i * 22
        if kind == "bp":
            b.append(diamond(31, y - 4))
        else:
            b.append(box(24, y - 11, 14, 14, kind, 3))
        b.append(t(46, y, text, "fg" if i == 0 else "mu", 12))
    x = 540
    b.append(lines(x, 58, L["chart"], "fg", 13, 18))
    for i, (label, lo, hi, cls) in enumerate(L["bars"]):
        y = 112 + i * 52
        b.append(t(x, y, label, "fg", 12))
        b.append(t(776, y, f"{lo}–{hi}%", "fg", 12, 700, "end"))
        b.append(f'<rect x="{x}" y="{y + 8}" width="236" height="16" rx="3" class="tr"/>')
        b.append(f'<rect x="{x}" y="{y + 8}" width="{236 * hi / 100:.1f}" height="16" rx="3" class="{cls}" opacity="0.35"/>')
        b.append(f'<rect x="{x}" y="{y + 8}" width="{236 * lo / 100:.1f}" height="16" rx="3" class="{cls}"/>')
    b.append(lines(x, 214, L["caption"], "mu", 11.5, 17))
    b.append(t(x, 282, L["why"][0], "fg", 12.5, 600))
    b.append(lines(x, 301, L["why"][1:], "mu", 11.5, 17))
    b.append(t(24, 404, L["foot"], "mu", 12))
    return W, H, svg(W, H, L["title"], "\n".join(b))


def features(L):
    W, H = 800, 292
    b = [t(24, 30, L["title"], "mu", 14)]
    accents = ["bl", "ac", "bl", "wr", "ac", "wr"]
    for i, (title, body) in enumerate(L["cards"]):
        x, y = [24, 280, 536][i % 3], [48, 170][i // 3]
        b.append(box(x, y, 240, 108, "bx"))
        b.append(f'<rect x="{x}" y="{y}" width="4" height="108" rx="2" class="{accents[i]}"/>')
        b.append(t(x + 18, y + 28, title, "fg", 14, 600))
        b.append(lines(x + 18, y + 52, body, "mu", 12, 18))
    return W, H, svg(W, H, L["title"], "\n".join(b))


def flow(L):
    W, H = 800, 352
    b = [t(24, 30, L["title"], "mu", 14)]
    xs, w, y, h = [24, 219, 414, 609], 167, 48, 124
    for i, (x, (cls, title, body)) in enumerate(zip(xs, L["steps"])):
        r = box(x, y, w, h, cls)
        b.append(r.replace("/>", ' stroke-dasharray="5 4"/>') if i == 2 else r)
        b.append(f'<circle cx="{x + 22}" cy="{y + 24}" r="11" class="bl"/>')
        b.append(f'<text x="{x + 22}" y="{y + 28.5}" font-size="12.5" font-weight="700" fill="#ffffff" text-anchor="middle">{i + 1}</text>')
        b.append(t(x + 40, y + 29, title, "fg", 14, 600))
        b.append(lines(x + 14, y + 56, body, "mu", 12.5, 19))
        if i < 3:
            b.append(harrow(x + w + 3, xs[i + 1] - 3, y + h / 2))
    ey, eh, ew = 200, 112, 546
    cx, ex = xs[3] + w / 2, 24 + ew / 2
    b.append(f'<path d="M{cx},{y + h + 2} V{ey - 14} H{ex} V{ey - 8}" class="ar" fill="none" stroke-width="1.5"/>')
    b.append(f'<path d="M{ex - 5},{ey - 9} L{ex},{ey - 1} L{ex + 5},{ey - 9} Z" class="arf"/>')
    b.append(box(24, ey, ew, eh, "bx"))
    b.append(t(40, ey + 24, L["next"], "fg", 13.5, 600))
    x = 40
    for px, cls, label in L["bar"]:
        b.append(box(x, ey + 36, px, 24, cls, 3))
        if label:
            b.append(t(x + 2, ey + 76, label, "mu", 11.5))
        x += px
    for lx, cls, label in zip([40, 200], ["acb", "wrb"], L["legend"]):
        b.append(box(lx, ey + 88, 12, 12, cls, 3))
        b.append(t(lx + 18, ey + 98, label, "mu", 12))
    my, fx = ey + eh / 2, 596
    b.append(f'<line x1="{24 + ew + 2}" y1="{my}" x2="{fx - 8}" y2="{my}" class="ar" stroke-width="1.5" stroke-dasharray="3 3"/>')
    b.append(f'<path d="M{fx - 9},{my - 5} L{fx - 1},{my} L{fx - 9},{my + 5} Z" class="arf"/>')
    b.append(box(fx, ey, 180, eh, "bx"))
    b.append(t(fx + 16, ey + 24, L["orig"][0], "fg", 13.5, 600))
    b.append(lines(fx + 16, ey + 48, L["orig"][1:], "mu", 12, 17))
    b.append(t(24, 340, L["foot"], "mu", 12))
    return W, H, svg(W, H, L["title"], "\n".join(b))


def dashed(r):
    return r.replace("/>", ' stroke-dasharray="4 3"/>')


def levels(L):
    W, H = 800, 330
    b = [t(24, 30, L["title"], "mu", 14)]
    by, bh = 74, 22
    for x1, x2, cls in [(40, 150, "bx"), (150, 330, "bx"), (330, 560, "blb"), (560, 742, "wrb"), (742, 760, "erb")]:
        b.append(box(x1, by, x2 - x1, bh, cls, 0))
    for i, (x, top, name) in enumerate(L["ticks"]):
        a = None if i == 0 else ("end" if i == len(L["ticks"]) - 1 else "middle")
        b.append(f'<line x1="{x}" y1="{by - 5}" x2="{x}" y2="{by + bh + 5}" class="ar" stroke-width="1.5"/>')
        b.append(t(x, by - 11, top, "fg", 12, 600, a))
        if name:
            b.append(t(x, by + bh + 19, name, "mu", 11.5, None, a))
    cy, cw, ch = 132, 178, 118
    for x, (cls, title, body) in zip([24, 213, 402, 591], L["cards"]):
        b.append(box(x, cy, cw, ch, cls))
        b.append(t(x + 12, cy + 23, title, "fg", 13, 600))
        b.append(lines(x + 12, cy + 45, body, "mu", 12, 17))
    b.append(t(24, 276, L["other"][0], "fg", 13, 600))
    for x, s in zip([24, 408], L["other"][1:]):
        b.append(box(x, 288, 368, 30, "bx"))
        b.append(t(x + 12, 307, s, "mu", 12))
    return W, H, svg(W, H, L["title"], chr(10).join(b))


def cut(L):
    W, H = 800, 276
    b = [t(24, 30, L["title"], "mu", 14)]
    y, h = 62, 30
    zones = [(24, [34, 22, 46, 28, 38, 30], "bx"), (250, [26, 52, 30, 22, 60, 34, 28, 40, 30], "blb"), (612, [30, 44, 24, 48], "acb")]
    for (x, ws, cls), label in zip(zones, L["zones"]):
        b.append(t(x, y - 10, label, "mu", 12))
        for w in ws:
            b.append(box(x, y, w, h, cls, 3))
            x += w + 4
    cx = 607
    b.append(f'<line x1="{cx}" y1="{y - 8}" x2="{cx}" y2="{y + h + 8}" class="ar" stroke-width="2" stroke-dasharray="4 3"/>')
    b.append(t(cx, y + h + 26, L["cut"][0], "fg", 12, 600, "middle"))
    b.append(t(cx, y + h + 43, L["cut"][1], "mu", 12, None, "middle"))
    for x, (title, body) in zip([24, 408], L["cards"]):
        b.append(box(x, 150, 368, 92, "bx"))
        b.append(t(x + 16, 173, title, "fg", 13, 600))
        b.append(lines(x + 16, 195, body, "mu", 12, 17))
    b.append(t(24, 264, L["foot"], "mu", 12))
    return W, H, svg(W, H, L["title"], chr(10).join(b))


def thinking(L):
    W, H = 800, 268
    b = [t(24, 30, L["title"], "mu", 14)]
    lx = 540
    b.append(box(lx, 19, 20, 14, "wrb", 3))
    b.append(t(lx + 26, 30, L["legend"][0], "mu", 12))
    b.append(dashed(box(lx + 130, 19, 20, 14, "bx", 3)))
    b.append(t(lx + 156, 30, L["legend"][1], "mu", 12))
    keep = [lambda j: j >= 2, lambda j: j == 5, lambda j: True]
    for i, ((name, sub), kept) in enumerate(zip(L["rows"], keep)):
        y = 54 + i * 58
        b.append(t(24, y + 18, name, "fg", 13, 600))
        b.append(t(24, y + 36, sub, "mu", 11.5))
        for j, label in enumerate(L["turns"]):
            x = 220 + j * 88
            b.append(box(x, y, 80, 42, "bx", 5))
            chip = box(x + 8, y + 11, 24, 20, "wrb" if kept(j) else "bx", 3)
            b.append(chip if kept(j) else dashed(chip))
            b.append(t(x + 40, y + 26, label, "fg", 12))
    mx = 220 + 2 * 88 - 4
    b.append(f'<line x1="{mx}" y1="46" x2="{mx}" y2="220" class="ar" stroke-width="1.5" stroke-dasharray="4 3"/>')
    b.append(t(mx, 236, L["marker"], "mu", 12, None, "middle"))
    b.append(t(24, 258, L["foot"], "mu", 12))
    return W, H, svg(W, H, L["title"], chr(10).join(b))


def loop(L):
    W, H = 800, 214
    b = [t(24, 30, L["title"], "mu", 14)]
    cls = ["bx", "bx", "wrb", "wrb", "erb", "erb"]
    y, w, h = 50, 112, 78
    for j, (title, body) in enumerate(L["steps"]):
        x = 24 + j * 124
        r = box(x, y, w, h, cls[j])
        b.append(dashed(r) if j == 5 else r)
        b.append(t(x + 12, y + 26, title, "fg", 13.5, 600))
        b.append(lines(x + 12, y + 48, body, "mu", 12, 17))
        if j < 5:
            b.append(harrow(x + w + 1, x + 123, y + h / 2))
    b.append(t(24, 160, L["reset"][0], "fg", 13, 600))
    b.append(lines(24, 182, L["reset"][1:], "mu", 12, 18))
    return W, H, svg(W, H, L["title"], chr(10).join(b))


MONO = "ui-monospace, SFMono-Regular, Consolas, 'Liberation Mono', monospace"


def mono(x, y, s, cls="fg", size=11.5):
    return f'<text x="{x}" y="{y}" class="{cls}" font-size="{size}" font-family="{MONO}">{esc(s)}</text>'


def request(L):
    W, H = 800, 616
    A, ax = L["ann"], 560
    b = [t(24, 30, L["title"], "mu", 14)]

    def note(y, arr, bp=False):
        if bp:
            b.append(diamond(ax + 5, y - 4))
        b.append(t(ax + (16 if bp else 0), y, arr[0], "mu", 12))
        if len(arr) > 1:
            b.append(lines(ax, y + 16, arr[1:], "mu", 12, 16))

    b.append(box(24, 44, 516, 32, "acb"))
    b.append(t(40, 65, L["sys"], "fg", 13, 600))
    b.append(diamond(526, 60))
    note(59, A["sys"], True)
    b.append(box(24, 84, 516, 58, "acb"))
    b.append(t(40, 103, L["open"][0], "fg", 13, 600))
    b.append(mono(40, 121, L["open"][1], "mu"))
    b.append(mono(40, 136, L["open"][2], "mu"))
    note(103, A["open"])
    b.append(box(24, 150, 516, 308, "bx"))
    b.append(t(40, 171, L["notes"], "fg", 13, 600))
    note(171, A["notes"])
    ix, iw = 40, 484
    b.append(box(ix, 182, iw, 28, "acb", 4))
    b.append(t(ix + 12, 200, L["header"], "fg", 12))
    note(200, A["header"])
    for (y, h, cls), (tag, body), key in zip([(216, 62, "acb"), (284, 82, "wrb")], L["segs"], ["seg1", "seg2"]):
        b.append(box(ix, y, iw, h, cls, 4))
        b.append(mono(ix + 12, y + 19, tag))
        b.append(lines(ix + 12, y + 37, body, "mu", 12, 16))
        note(y + 19, A[key])
    b.append(t(ix + 12, 357, L["shortened"], "wr", 11.5))
    b.append(diamond(ix + iw - 14, 353))
    note(357, A["bp"], True)
    b.append(box(ix, 372, iw, 78, "wrb", 4))
    b.append(mono(ix + 12, 391, "<task-card>"))
    b.append(lines(ix + 12, 409, L["card"], "mu", 12, 16))
    note(391, A["card"])
    b.append(box(24, 466, 516, 76, "wrb"))
    b.append(t(40, 486, L["recent"], "fg", 13, 600))
    for i, s in enumerate(L["chips"]):
        x = 40 + i * 118
        b.append(box(x, 496, 110, 22, "bx", 4))
        b.append(t(x + 55, 511, s, "fg", 11.5, None, "middle"))
    b.append(t(40, 535, L["numbers"], "mu", 11.5))
    note(486, A["recent"])
    for x, (kind, s) in zip([24, 290, 556], L["legend"]):
        if kind == "bp":
            b.append(diamond(x + 7, 570))
        else:
            b.append(box(x, 563, 14, 14, kind, 3))
        b.append(t(x + 22, 574, s, "mu", 12))
    b.append(t(24, 600, L["foot"], "mu", 12))
    return W, H, svg(W, H, L["title"], "\n".join(b))


EN = {
    "request": {
        "title": "What a compacted request looks like",
        "sys": "System prompt + tools",
        "open": ["Fixed opening: one user and one assistant message", 'user: "(Earlier history of this session was compacted; …)"', 'assistant: "OK."'],
        "notes": "Notes message: header, segments, task card",
        "header": "Header: #n is a message number; recall fetches the originals",
        "segs": [('<history-segment id="1" covers="#1-#40">', ["- #2 user: asks for suggestions on the README", "- #5 assistant: proposes seven changes; #6 user picks four"]),
                 ('<history-segment id="2" covers="#41-#83">', ["- #61 user: wants a comparison with similar extensions", "- #78 assistant: measures the prompt each one adds"])],
        "shortened": "[Seen only shortened; recall before relying on details: #57, #60–#62]",
        "card": ["### Goals and constraints   ### Decisions   ### Progress", "### Next steps and to-dos   ### Key files",
                 "+ ### In-progress user request (verbatim), only after a split turn"],
        "recent": "Recent original messages, verbatim (about keepRecentTokens)",
        "chips": ["#84 user", "#85 assistant", "#86 tool result", "#87 assistant"],
        "numbers": "#n is a message's position on the branch; the notes and recall use it",
        "ann": {"sys": ["Breakpoint: proxy", "About 10K"], "open": ["About 20 tokens", "Never changes"], "notes": ["Segments: at most 15K in total"],
                "header": ["Fixed text"], "seg1": ["Earlier segments stay", "byte-identical"],
                "seg2": ["New segment, appended last", "Shortened messages are listed;", "recall fetches their originals"],
                "bp": ["Breakpoint: extension"], "card": ["At most about 1.5K", "Rewritten every compaction;", "last, so earlier cache stays"],
                "recent": ["About 40K by default"]},
        "legend": [("acb", "Read from cache: unchanged prefix"), ("wrb", "Written to cache: new or rewritten"), ("bp", "Cache breakpoint")],
        "foot": "Budget (defaults): system prompt ~10K + segments ≤15K + task card ≤1.5K + recent ~40K ≈ 67K",
    },
    "how": {
        "title": "How a compaction happens",
        "steps": [
            ("bx", "Context fills up", ["usage ≥ triggerTokens", "(default 200K), checked", "at the end of a turn", "and between steps"]),
            ("blb", "Background notes", ["the notes model writes", "one new segment and", "the task card; you keep", "typing, the run goes on"]),
            ("bx", "Switch in safely", ["idle: applied at once,", "no extra model call", "mid-run: written at the", "end of the next step"]),
            ("acb", "Next request", ["system prompt, opening,", "notes and recent tail;", "originals stay in the", "session for recall"]),
        ],
        "side": [
            ("Catch-up round", ["Messages added meanwhile exceed", "keepRecentTokens + carryTokens (40K + 4K)?", "One more round summarizes them first."]),
            ("Backstop at hardTokens", ["Default 500K, at most 75% of the window:", "wait for the background job, or compact", "in place between two steps."]),
        ],
        "foot": "Manual /compact and Pi's own compaction also go through the notes model.",
    },
    "cache": {
        "title": "Why it is cache-friendly",
        "hdr": ["After compaction N", "After compaction N+1"],
        "rows": {"sys": "System prompt + tools", "open": "Fixed opening (~20 tokens)", "s1": "Segment 1", "s2": "Segment 2",
                 "s3": "Segment 3 (new)", "card": "Task card (rewritten)", "recent": "Recent original messages"},
        "legend": [("acb", "Read from cache: the prefix is byte-identical"),
                   ("wrb", "Written to cache: new segment, task card, recent messages"),
                   ("bp", "Cache breakpoint (proxy: system prompt; extension: last segment)")],
        "chart": ["Cache hits, first request", "after a compaction"],
        "bars": [("Notes first (old layout)", 26, 39, "wr"), ("Fixed opening + notes", 85, 88, "ac")],
        "caption": ["Compactions 2–6, Claude Haiku 5.5", "(docs/VERIFY.md).", "Turns without compaction: 97–100%."],
        "why": ["Why the fixed opening", "Some Claude proxies cache the first", "user message together with the system", "prompt; a fixed first message keeps it."],
        "foot": "Merging is rare: once segments exceed mergeAtTokens (15K) they become one, and all notes are written once.",
    },
    "features": {
        "title": "What you get",
        "cards": [
            ("Runs in the background", ["Notes are written in the background", "while you type and the run goes on;", "switched in at the next safe point."]),
            ("Cache hits after compaction", ["Notes are only appended, so the", "prefix stays byte-identical: 85–88%", "on the first request (was 26–39%)."]),
            ("Originals one call away", ["recall searches the originals", "(BM25, Chinese word-segmented)", "or fetches #from–#to verbatim."]),
            ("No history left out", ["History too large for one call is", "summarized in order, a chunk per call;", "segments merge once they grow large."]),
            ("Your requirements survive", ["Taken only from your messages and", "kept verbatim (safety rules always);", "a changed one keeps its latest version."]),
            ("Light, and easy to undo", ["One tool in context (recall, under", "300 tokens); no Pi setting changed;", "compaction off brings Pi's own back."]),
        ],
    },
    "flow": {
        "title": "A background compaction",
        "steps": [
            ("bx", "Trigger", ["end of a turn or step,", "usage ≥ triggerTokens", "(default 200K)"]),
            ("blb", "Background notes", ["the summary model", "writes the notes; you", "keep typing, the run", "keeps going"]),
            ("wrb", "Catch-up round", ["only if over 40K + 4K", "was added meanwhile:", "one more round", "summarizes it first"]),
            ("bx", "Switch in safely", ["idle: at once,", "no model call", "mid-run: at the end", "of the next step"]),
        ],
        "next": "Next request: about 67K with the defaults",
        "bar": [(150, "acb", "system + tools + opening"), (14, "acb", None), (180, "acb", "notes: older segments"),
                (46, "wrb", "new"), (36, "wrb", "card"), (88, "wrb", "recent 40K")],
        "legend": ["read from cache", "written to cache"],
        "orig": ["Originals stay", "every message stays", "in the session; recall", "searches them or", "fetches #from–#to"],
        "foot": "Other cases (backstop, manual /compact, overflow, session open, idle): see below.",
    },
    "levels": {
        "title": "When it compacts, by context usage",
        "ticks": [(40, "0", ""), (150, "60K", "idleMinTokens"), (330, "200K", "triggerTokens"), (560, "500K", "hardTokens"), (760, "window", "")],
        "cards": [
            ("bx", "Idle (off by default)", ["idle 29 min after a turn", "and usage ≥ 60K: compact,", "so your next request", "starts small"]),
            ("blb", "Background", ["usage ≥ 200K at the end", "of a turn or a step:", "notes are written while", "you keep working"]),
            ("wrb", "Backstop", ["at 500K, capped at 75%", "of the window: waits for", "the background job, or", "compacts in place"]),
            ("erb", "Overflow", ["request no longer fits:", "keep only 2K, retry once,", "then Pi's own summary,", "so the session goes on"]),
        ],
        "other": ["Not tied to usage", "Manual /compact: compacts now, and you wait", "Session open: estimate ≥ 200K, compact first"],
    },
    "cut": {
        "title": "Where a compaction cuts",
        "zones": ["in earlier segments", "summarized into a new segment", "kept verbatim (~40K)"],
        "cut": ["cut point (Pi's findCutPoint)", "never between a tool call and its result"],
        "cards": [
            ("One turn too long", ["The cut goes inside the turn (split turn),", "and that turn's user request is copied", "verbatim into the task card."]),
            ("History too large for one call", ["Summarized in order, one chunk per call", "and one segment each, so no early part", "is skipped."]),
        ],
        "foot": "#n is a message's position on the current branch; the notes and recall use the same numbers.",
    },
    "thinking": {
        "title": "Which thinking is sent back, per setting",
        "legend": ["thinking kept", "dropped"],
        "rows": [("compaction (default)", "cache intact between compactions"), ("turn", "smallest; re-caches the last turn"), ("keep", "same as Pi's default")],
        "turns": ["T1", "T2", "T3", "T4", "T5", "now"],
        "marker": "last compaction",
        "foot": "Thinking in the current turn is never dropped: mid tool loop it must be sent back unchanged.",
    },
    "loop": {
        "title": "Loop guard: the same tool with identical arguments, in a row",
        "steps": [("1st", ["runs"]), ("2nd", ["runs"]), ("3rd", ["runs, with a", "warning"]), ("4th", ["runs, with a", "warning"]),
                  ("5th", ["refused", "(terminate)"]), ("once more", ["run aborted"])],
        "reset": ["The count starts over",
                  "on a different tool or different arguments, a new user message, or a branch switch (/tree).",
                  "Calls made from inside codemode scripts are not counted: repeating there can be legitimate, such as polling."],
    },
}

ZH = {
    "request": {
        "title": "压缩后的请求长什么样",
        "sys": "系统提示 + 工具",
        "open": ["固定开场：一条 user 消息和一条 assistant 消息", 'user: "(Earlier history of this session was compacted; …)"', 'assistant: "OK."'],
        "notes": "笔记消息：开头说明、分段、任务卡",
        "header": "开头说明：#n 是消息编号；用 recall 取回原文",
        "segs": [('<history-segment id="1" covers="#1-#40">', ["- #2 user：请求为 README 提建议", "- #5 assistant：提出 7 条修改；#6 user 选了其中 4 条"]),
                 ('<history-segment id="2" covers="#41-#83">', ["- #61 user：要和同类扩展做功能对比", "- #78 assistant：测量每个扩展每次请求多带的提示"])],
        "shortened": "[Seen only shortened; recall before relying on details: #57, #60–#62]",
        "card": ["### Goals and constraints   ### Decisions   ### Progress", "### Next steps and to-dos   ### Key files",
                 "+ ### In-progress user request (verbatim)：只在轮内切开后出现"],
        "recent": "最近的原始消息，原样保留（约 keepRecentTokens）",
        "chips": ["#84 user", "#85 assistant", "#86 tool result", "#87 assistant"],
        "numbers": "#n 是消息在当前分支上的位置；笔记和 recall 用同一套编号",
        "ann": {"sys": ["断点：代理设置", "约 10K"], "open": ["约 20 token", "始终不变"], "notes": ["分段合计最多 15K"],
                "header": ["固定文字"], "seg1": ["之前的分段", "逐字节不变"],
                "seg2": ["新分段追加在最后", "缩短过的消息列在末尾，", "recall 可取回原文"],
                "bp": ["断点：扩展设置"], "card": ["最多约 1.5K", "每次压缩都重写；", "放在最后，不影响前面的缓存"],
                "recent": ["默认约 40K"]},
        "legend": [("acb", "从缓存读：前缀不变"), ("wrb", "写入缓存：新增或重写"), ("bp", "缓存断点")],
        "foot": "预算（默认值）：系统提示约 10K + 分段 ≤ 15K + 任务卡 ≤ 1.5K + 最近消息约 40K ≈ 67K",
    },
    "how": {
        "title": "一次压缩是怎么发生的",
        "steps": [
            ("bx", "上下文涨满", ["用量 ≥ triggerTokens", "（默认 200K）", "每轮结束、每步之间", "都会检查"]),
            ("blb", "后台写笔记", ["笔记模型写一个新分段", "并更新任务卡；", "你照常输入，", "运行也照常继续"]),
            ("bx", "在安全点换入", ["空闲时：立刻应用，", "不再调用模型", "运行中：在下一步", "结束时写入"]),
            ("acb", "下一次请求", ["系统提示 + 固定开场", "+ 笔记 + 最近消息；", "原文仍在会话里，", "可用 recall 取回"]),
        ],
        "side": [
            ("追赶轮", ["压缩期间新增的消息超过", "keepRecentTokens + carryTokens（40K + 4K）时，", "先再总结一轮，避免保留的尾巴过大。"]),
            ("hardTokens 兜底", ["默认 500K，且不超过窗口的 75%：", "等后台任务完成，", "或在两步之间就地压缩。"]),
        ],
        "foot": "手动 /compact 和 Pi 自带的压缩，也都交给笔记模型来写。",
    },
    "cache": {
        "title": "为什么对缓存友好",
        "hdr": ["第 N 次压缩后", "第 N+1 次压缩后"],
        "rows": {"sys": "系统提示 + 工具", "open": "固定开场（约 20 tokens）", "s1": "分段 1", "s2": "分段 2",
                 "s3": "分段 3（新增）", "card": "任务卡（每次重写）", "recent": "最近的原始消息"},
        "legend": [("acb", "从缓存读：前缀逐字节不变"),
                   ("wrb", "写入缓存：新分段、任务卡、最近消息"),
                   ("bp", "缓存断点（代理：系统提示；扩展：最后一个分段）")],
        "chart": ["压缩后第一次请求的", "缓存命中率"],
        "bars": [("笔记作为第一条（旧布局）", 26, 39, "wr"), ("固定开场 + 笔记", 85, 88, "ac")],
        "caption": ["第 2–6 次压缩，Claude Haiku 5.5", "（docs/VERIFY.md）。", "不压缩的轮次命中 97%–100%。"],
        "why": ["为什么要固定开场", "部分 Claude 代理把系统提示", "接在第一条用户消息后一起缓存；", "第一条不变，这份缓存就一直有效。"],
        "foot": "合并很少发生：分段总量超过 mergeAtTokens（15K）时合成一段，所有笔记重新写入缓存一次。",
    },
    "features": {
        "title": "特点",
        "cards": [
            ("后台压缩，照常干活", ["后台写笔记，你照常输入，", "运行也照常继续；", "在下一个安全点换入。"]),
            ("压缩后缓存照样命中", ["笔记只追加，前缀逐字节不变；", "压缩后第一次请求命中 85%–88%", "（原来 26%–39%）。"]),
            ("原文随时取回", ["recall 按关键词检索原文", "（BM25，中文分词），", "或按 #from–#to 取回原文。"]),
            ("再长的历史也不漏", ["一次装不下的历史按顺序", "分块总结，每块一个分段；", "分段总量过大时再合并成一段。"]),
            ("你的要求不会被压丢", ["只从你的消息里取需求和约束，", "尽量原文保留，安全规则一律原文；", "改过的需求只留最新版。"]),
            ("轻量，随时退回", ["上下文里只多一个 recall 工具", "（不到 300 token）；不改 Pi 设置，", "关掉压缩即退回 Pi 原生压缩。"]),
        ],
    },
    "flow": {
        "title": "一次后台压缩",
        "steps": [
            ("bx", "触发", ["一轮或一步结束时，", "用量 ≥ triggerTokens", "（默认 200K）"]),
            ("blb", "后台写笔记", ["笔记模型写笔记；", "你照常输入，", "运行也照常继续"]),
            ("wrb", "需要时追赶一轮", ["期间新增超过", "40K + 4K 时，", "先再总结一轮"]),
            ("bx", "在安全点换上", ["空闲时：立即换上，", "不再调用模型", "运行中：在下一步", "结束时换上"]),
        ],
        "next": "下一次请求：默认约 67K",
        "bar": [(150, "acb", "系统提示 + 工具 + 开场"), (14, "acb", None), (180, "acb", "笔记：旧分段"),
                (46, "wrb", "新分段"), (36, "wrb", "任务卡"), (88, "wrb", "最近 40K")],
        "legend": ["从缓存读取", "写入缓存"],
        "orig": ["原文都还在", "每条消息都留在会话里；", "recall 按关键词检索，", "或按 #from–#to 取原文"],
        "foot": "兜底、手动 /compact、溢出、打开会话、空闲等其他情况，见下文。",
    },
    "levels": {
        "title": "按上下文用量，什么时候压缩",
        "ticks": [(40, "0", ""), (150, "60K", "idleMinTokens"), (330, "200K", "triggerTokens"), (560, "500K", "hardTokens"), (760, "窗口", "")],
        "cards": [
            ("bx", "空闲（默认关）", ["一轮结束后空闲 29 分钟，", "且用量 ≥ 60K 就压缩，", "回来时第一次请求很小"]),
            ("blb", "后台压缩", ["一轮或一步结束时", "用量 ≥ 200K：后台写", "笔记，你照常干活"]),
            ("wrb", "兜底", ["用量到 500K（不超过", "窗口的 75%）：等后台", "任务，或当场原地压缩"]),
            ("erb", "溢出", ["请求放不进窗口：只留", "2K，重试一次；仍失败", "就用 Pi 自带的摘要，", "让会话继续"]),
        ],
        "other": ["和用量无关的情况", "手动 /compact：立即压缩，要等结果", "打开会话：估算 ≥ 200K 就先压缩再发送"],
    },
    "cut": {
        "title": "每次压缩从哪里切",
        "zones": ["已在之前的分段里", "总结成一个新分段", "原样保留（约 40K）"],
        "cut": ["切分点（Pi 的 findCutPoint）", "不会把工具调用和它的结果拆开"],
        "cards": [
            ("单独一轮太长", ["在这一轮内部切开（split turn），", "并把这一轮的用户请求原文", "复制进任务卡。"]),
            ("历史大到一次调用放不下", ["按顺序分块总结，每次调用一块、", "各成一个分段，开头的部分不会被跳过。"]),
        ],
        "foot": "#n 是消息在当前分支上的位置；笔记和 recall 用同一套编号。",
    },
    "thinking": {
        "title": "按 thinking 设置，哪些 thinking 会被发回",
        "legend": ["保留的 thinking", "已丢弃"],
        "rows": [("compaction（默认）", "两次压缩之间缓存完整命中"), ("turn", "上下文最小；每轮重写上一轮"), ("keep", "与 Pi 默认相同")],
        "turns": ["第1轮", "第2轮", "第3轮", "第4轮", "第5轮", "当前"],
        "marker": "最近一次压缩",
        "foot": "当前这一轮的 thinking 从不丢弃：工具循环进行中必须原样回传。",
    },
    "loop": {
        "title": "循环保护：同一工具、参数完全相同，连续调用",
        "steps": [("第 1 次", ["照常执行"]), ("第 2 次", ["照常执行"]), ("第 3 次", ["照常执行，", "附一句警告"]), ("第 4 次", ["照常执行，", "附一句警告"]),
                  ("第 5 次", ["拒绝", "（terminate）"]), ("再来一次", ["中止运行"])],
        "reset": ["什么时候重新计数",
                  "工具或参数不同、来了新的用户消息、切换分支（/tree）时，都重新计数。",
                  "codemode 脚本里发出的调用不计数：脚本里的重复调用可能是正常的，比如轮询。"],
    },
}

for suffix, L in [("", EN), (".zh-CN", ZH)]:
    for name, key, fn in [("how-it-works", "how", how), ("cache", "cache", cache), ("features", "features", features), ("flow", "flow", flow),
                           ("levels", "levels", levels), ("cut", "cut", cut), ("thinking", "thinking", thinking), ("loop-guard", "loop", loop),
                           ("request", "request", request)]:
        w, h, s = fn(L[key])
        fname = f"{name}{suffix}.svg"
        (OUT / fname).write_text(s, encoding="utf-8", newline="\n")
        print(fname, w, h)
