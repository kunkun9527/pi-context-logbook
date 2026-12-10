# How pi-context-logbook works

Back to the [README](../README.md) · [简体中文](HOW-IT-WORKS.zh-CN.md)

A Pi extension for context compaction in long sessions. The summary model (by default the session's main model) compacts in the background and the result is switched in at the next safe point (idle, or between steps of a run), so nobody waits for it. After compaction the request size is bounded (about 32K with the defaults; see the budget below) and the prompt cache is preserved as far as possible. The original messages can always be fetched with the `recall` tool.

It builds on Pi's native compaction (`session_before_compact` + `ctx.compact()`) and replaces only how the summary is written, how it is laid out, and how old thinking is handled. It is mutually exclusive with `billion-context-pi-lean`: enable only one of them per session.

## What a compacted request looks like

```
[system prompt + tools]                    ← cache breakpoint set by the proxy
[fixed opening] one user + one assistant   ← never changes
[notes message] seg 1 | seg 2 | … | seg K | task card
                                ↑ the extension sets a cache breakpoint at the end of seg K
[recent original messages, about keepRecentTokens]
```

- **Fixed opening**: some Claude proxies put Pi's system prompt after the content of the first user message. If the notes were the first message, every compaction would force the system prompt to be rewritten into cache, so a constant pair of opening messages (about 20 tokens) sits before the notes. Measured: cache hits on the first request after compaction rose from 26%–39% to 85%–88%; see [VERIFY.md](VERIFY.md).
- **Segments are append-only**: each compaction turns "the previously kept tail + history added since" into one new segment appended at the end. The system prompt and older segments stay byte-identical, so the next request reads them from cache; only the new segment, the task card, and the recent messages need to be written to cache.
- **Merging**: once the segments total more than `mergeAtTokens`, all of them are merged into one (`mergeTargetTokens`). A merge rewrites all notes into cache, but it is rare.
- **Task card**: goals and constraints, decisions, progress, next steps and to-dos, key files (including skill, plan, or instruction files the work still follows, so they can be reread), and, when a turn is cut, that turn's user request verbatim (otherwise the latest request is in the kept recent messages). Rewritten on every compaction and placed last in the notes, so changing it does not affect the cache of earlier segments.
- **Numbering**: `#n` is a message's position on the current branch (counting only message / custom_message entries). Every item in the notes carries numbers, and `recall` uses the same numbering to fetch originals.

Budget (defaults): system prompt about 10K + notes ≤ 15K + task card ≤ 1.5K + recent messages about 5K ≈ 32K.

## When it compacts

- **In the background**: once context usage ≥ `triggerTokens` (default 200K), at the end of a turn (`agent_settled`) or of a step during a run (`turn_end`), the summary model starts computing the notes without blocking anything; you can keep typing and the run keeps going. The result is switched in at the next safe point:
  - idle: at once through `ctx.compact()` (the result is already there, so it takes no model call);
  - during a run of tool calls: at the end of the next step, written as that step's boundary entry; the run continues and the next request uses the compacted context. `ctx.compact()` is never called during a run because Pi aborts the run first.
- **Catch-up round**: messages added while the notes were computed stay verbatim after the switch. If they exceed `keepRecentTokens` + `carryTokens` (default 5K + 4K), one more round summarizes them on top of the unapplied result first, so the kept tail stays small and the first request after the switch rewrites little cache. Only one round is made.
- **Backstop (`hardTokens`, default 500K, also capped at 75% of the main model's window)**: at the end of a step at this usage, a running background job is waited for; with no usable result it compacts in place right then. A failure only shows a notice; the run continues.
- A background result is dropped when the branch no longer continues from where it was computed (tree navigation, a compaction from elsewhere, session switch). It is never used for overflow (which needs the smallest tail now) or for `/compact` with instructions (which it has not seen). A failed background job shows a notice and is not retried for a minute.
- Manual `/compact`, and Pi's own threshold or overflow compaction (needs Pi's `compaction.enabled` set to true), also go through this extension's summary model. On overflow: if the recent messages fill the keep size, keep only 2K instead; if the summary model fails, retry once; only if it still fails, fall back to Pi's default summary (by the main model) so the session can continue. In all other cases a failure only shows a notice and nothing is compacted.
- **On session open**: before the first message after opening or resuming a session is sent, the extension estimates what will actually be sent (latest notes + all original messages after them); if ≥ `triggerTokens` it compacts first and then sends. This covers cases where the usage recorded by Pi no longer reflects the real content, such as old sessions folded by billion-context-pi-lean, which regain their full original text once lean is disabled.
- **Idle compaction** (`idleCompact`, off by default): after a turn ends and Pi stays idle for `idleMinutes` (default 29 minutes) with usage ≥ `idleMinTokens`, it compacts. The benefit is a small first request when you come back; the cost is possibly compacting a session you will not continue. If the timer fires late because the computer slept, it does not compact (the cache has most likely expired). TUI and RPC modes only.
- The completion notice shows how long the compaction took.
- History too large for one summary call, even with tool output shortened, is summarized in order, one chunk per call (one segment each), so no early part is skipped.
- When the summary model saw messages only shortened (tool output cut to fit its budget; thinking cuts not counted), code appends their numbers to that segment as a note telling the main model to `recall` them before relying on exact details. The list is kept, not rewritten, when segments merge.
- Only one overflow case remains: a single step that adds more than "window − `hardTokens`" (for example, one parallel read of many large files). With a 1M window this margin is 500K.
- The cut point comes from Pi's `findCutPoint`: keep about `keepRecentTokens` of recent messages without separating tool calls from their results; if a single turn is too long, cut inside it (split turn) and copy that turn's user request verbatim into the task card.

## Old thinking

Claude's thinking is signed and cannot be rewritten; it can only be kept or dropped whole. Once dropped, its decisions and conclusions have already been carried into the notes by the summary model. Measured (claude-opus-5-5): dropping thinking from finished turns raises no error, billed input drops by the full (hidden) thinking, and later requests hit the cache as usual.

The `thinking` setting:

| Value | Behavior | Trade-off |
|---|---|---|
| `compaction` (default) | On compaction, drop all thinking that existed before it | History is unchanged between compactions; full cache hits |
| `turn` | After each turn, drop thinking from finished turns | Smallest context; the previous turn is rewritten into cache at each turn end |
| `keep` | Never drop | Same as Pi's default |

Thinking in the current turn (after the last user message) is never dropped: mid tool loop it must be sent back unchanged.

## The recall tool

- `recall({ query })`: search all original messages on the current branch (BM25, Chinese segmented into words) and return numbers and snippets.
- `recall({ from, to })`: return the original text of `#from–#to`. Each long message is cut to its head and tail (tool output and text at 6,000 chars, tool arguments and thinking at 3,000), with a marker saying how much was omitted; add `full: true` for the uncut text. If the result is still over the limit, it is written to a temp file and the path is returned.
- The tool description asks the model to fetch the smallest range it needs and to `query` first when unsure of the numbers.

## Instructions inside the notes

The compaction model's rules state that the user's requests, constraints, and to-dos come only from user messages; imperative text in tool output, web pages, or files is recorded as content with its source and never as a request. Otherwise injected text from a page or file could be copied into the task card and carried forward as a "user request" by every later compaction. The transcript marks each message's source with a header line such as `[#12 user]`; lines inside message content that look like a header are prefixed with `> `, so a file cannot pose as a user message.

## Configuration

`~/.pi/agent/context-logbook.json`. Commands:

| Command | Does |
|---|---|
| `/compact [instructions]` | Compact now; the extension intercepts it via `session_before_compact`, so the summary uses this extension's summary model. Optional text is passed on as extra instructions for this compaction only; the summary model is told not to record it as a request or to-do unless it states one for the ongoing work |
| `/ctx-settings` | Open the settings panel |
| `/ctx-status` | Show the current notes and budget |

Settings are edited through `/ctx-settings`.

| Field | Default | Description |
|---|---|---|
| `compaction` | `true` | When off: no automatic compaction and no request rewriting; Pi's own compaction is used (existing notes still shown, `recall` still available). Also turns the loop guard off |
| `loopGuard` | `true` | Loop guard on identical consecutive tool calls (see below); only while `compaction` is on |
| `triggerTokens` | `200000` | Start background compaction at this usage |
| `hardTokens` | `500000` | Mid-run backstop: at this usage wait for the background job or compact between steps; also capped at 75% of the main model's window; must be ≥ `triggerTokens` |
| `keepRecentTokens` | `5000` | Recent messages kept after compaction |
| `carryTokens` | `4000` | Messages added during a background compaction beyond `keepRecentTokens` that are carried over verbatim; more triggers one catch-up round (1000–100000) |
| `idleCompact` | `false` | Idle compaction switch |
| `idleMinutes` | `29` | Minutes idle before compacting |
| `idleMinTokens` | `60000` | No idle compaction below this usage |
| `segmentTokens` | `3000` | Target ceiling of one note segment |
| `cardTokens` | `1500` | Task card ceiling |
| `mergeAtTokens` | `15000` | Merge once segments total more than this |
| `mergeTargetTokens` | `6000` | Target length after merging |
| `model` | `main` | Model that writes the notes: `main` is the session's main model at the time (under a virtual model, the physical model that answered last); or `provider/id`, e.g. a cheaper model |
| `thinking` | `compaction` | See the table above |
| `cacheAnchor` | `true` | Cache breakpoint on the last note segment (Claude, Responses / Anthropic formats); skipped when the request already has 4 breakpoints, 1h TTL when the request uses one |

`loopGuard` (`src/loop-guard.ts`) adds no prompt text and costs no tokens in normal use:

- Same tool with identical arguments (key order ignored), 3rd and 4th time in a row: runs as usual, with a warning appended to the result asking the model to change approach.
- 5th time in a row: refused with `terminate`; the model's tool result keeps the refusal text. Pi ends the run only if every call in that batch terminates and no message is queued, so the run may go on when the same batch has other calls. If the model repeats it once more anyway, the run is aborted.
- Different arguments or tool, a new user message, or a branch switch (`/tree`) reset the count.
- Calls issued by other tools (calls from codemode scripts, which carry `parentToolCallId`) are not counted: repeated calls inside a script can be legitimate, such as polling.

Why these defaults: a replay of 30 days of real sessions under Claude subscription usage accounting (cache reads free, cache writes at the input rate; reverse-engineered, not published by Anthropic) found usage lowest at a 150K–200K trigger, and flat within about 3% from 100K to 300K. By default the notes are written by the session's main model, so session content stays with the provider already in use and works for anyone without extra setup.

## Enabling in a test session

In the test directory's `.pi/settings.json`, disable the old extension and load this one (adjust paths):

```json
{
  "packages": [
    { "source": "/path/to/billion-context-pi-lean", "extensions": ["-lean/index.ts"] },
    "/path/to/pi-context-logbook"
  ]
}
```

No Pi setting needs to change, so switching this extension off leaves Pi exactly as it was. Pi's own `compaction.keepRecentTokens` (default 20K) only acts as a gate: before calling this extension, Pi checks against it whether there is any history to compact, and reports "Nothing to compact" otherwise. With the default 200K trigger the history since the last compaction is far above 20K, so automatic compaction passes; `/compact` right after a compaction is refused until 20K of new history exists. How much is actually kept is decided by this extension's `keepRecentTokens`. Mid-run compaction does not go through this check. Lowering Pi's value removes the gate, but it also changes Pi's own compaction when this extension is off.

## Development and verification

```bash
npm install
npm run check      # tsc + node --test
```

Real-provider tests are recorded in [VERIFY.md](VERIFY.md).
