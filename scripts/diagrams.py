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
@media (prefers-color-scheme: dark){
.fg{fill:#e6edf3}.mu{fill:#9198a1}.bx{fill:#151b23;stroke:#3d444d}
.ac{fill:#3fb950}.acb{fill:#0f2d1a;stroke:#3fb950}
.bl{fill:#4493f8}.blb{fill:#0d2240;stroke:#4493f8}
.wr{fill:#d29922}.wrb{fill:#2e2410;stroke:#d29922}
.ar{stroke:#6e7681}.arf{fill:#6e7681}.tr{fill:#262c36}}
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


EN = {
    "how": {
        "title": "How a compaction happens",
        "steps": [
            ("bx", "Context fills up", ["usage ≥ triggerTokens", "(default 200K), checked", "at the end of a turn", "and between steps"]),
            ("blb", "Background notes", ["the notes model writes", "one new segment and", "the task card; you keep", "typing, the run goes on"]),
            ("bx", "Switch in safely", ["idle: applied at once,", "no extra model call", "mid-run: written at the", "end of the next step"]),
            ("acb", "Next request", ["system prompt, opening,", "notes and recent tail;", "originals stay in the", "session for recall"]),
        ],
        "side": [
            ("Catch-up round", ["Messages added meanwhile exceed", "keepRecentTokens + carryTokens (5K + 4K)?", "One more round summarizes them first."]),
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
}

ZH = {
    "how": {
        "title": "一次压缩是怎么发生的",
        "steps": [
            ("bx", "上下文涨满", ["用量 ≥ triggerTokens", "（默认 200K）", "每轮结束、每步之间", "都会检查"]),
            ("blb", "后台写笔记", ["笔记模型写一个新分段", "并更新任务卡；", "你照常输入，", "运行也照常继续"]),
            ("bx", "在安全点换入", ["空闲时：立刻应用，", "不再调用模型", "运行中：在下一步", "结束时写入"]),
            ("acb", "下一次请求", ["系统提示 + 固定开场", "+ 笔记 + 最近消息；", "原文仍在会话里，", "可用 recall 取回"]),
        ],
        "side": [
            ("追赶轮", ["压缩期间新增的消息超过", "keepRecentTokens + carryTokens（5K + 4K）时，", "先再总结一轮，保留的尾巴保持很小。"]),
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
}

for suffix, L in [("", EN), (".zh-CN", ZH)]:
    for name, key, fn in [("how-it-works", "how", how), ("cache", "cache", cache), ("features", "features", features)]:
        w, h, s = fn(L[key])
        fname = f"{name}{suffix}.svg"
        (OUT / fname).write_text(s, encoding="utf-8", newline="\n")
        print(fname, w, h)
