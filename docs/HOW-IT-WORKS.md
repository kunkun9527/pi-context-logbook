# How pi-context-logbook works

Back to the [README](../README.md) · [简体中文](HOW-IT-WORKS.zh-CN.md)

pi-context-logbook is a Pi extension that compacts the context of long sessions. Once a session grows past a threshold, a summary model (by default the session's main model) writes notes in the background, and the result is switched in at the next safe point, so neither you nor a running task waits for it. After compaction a request is about 32K with the defaults (see the [budget](#what-a-compacted-request-looks-like)), laid out so that most of it is read from the prompt cache. The original messages stay in the session and can be fetched at any time with the `recall` tool.

```mermaid
flowchart TD
    T["End of a turn or a step<br/>usage at least triggerTokens (200K)"] --> S["Summary model writes the notes<br/>in the background, nothing waits"]
    S --> C{"Messages added meanwhile<br/>more than keepRecentTokens + carryTokens?"}
    C -- yes --> R["One catch-up round"]
    C -- no --> P{"Next safe point"}
    R --> P
    P -- idle --> I["Switch in at once"]
    P -- during a run --> M["Switch in at the end of the next step"]
    I --> N["Next request: fixed opening + notes + about 5K of recent messages"]
    M --> N
    N -. recall .-> O[("Original messages, still in the session")]
```

## A background compaction, step by step

1. **Trigger.** At the end of a turn (`agent_settled`), or of a step during a run (`turn_end`), a background job starts if context usage ≥ `triggerTokens` (default 200K).
2. **Compute.** The summary model writes the notes without blocking anything: you can keep typing and a run keeps going.
3. **Catch up if needed.** Messages added while the notes were computed stay verbatim after the switch. If they exceed `keepRecentTokens` + `carryTokens` (default 5K + 4K), one more round first summarizes them on top of the result not yet switched in, so the kept tail stays small and the first request after the switch rewrites little cache. Only one round is made.
4. **Switch in at the next safe point.**
   - Idle: at once through `ctx.compact()`. The result is ready, so this takes no model call.
   - During a run of tool calls: at the end of the next step, written as that step's boundary entry. The run continues and the next request uses the compacted context. `ctx.compact()` is never called during a run, because Pi aborts the run first.

The completion notice shows how long the compaction took. A background result is dropped when the branch no longer continues from where it was computed (tree navigation, a compaction from elsewhere, a session switch). A failed background job shows a notice and is not retried for a minute.

## Other triggers, and what happens on failure

| Case | When | Does anything wait? | If the summary model fails |
|---|---|---|---|
| Background | See above | No | Notice; not retried for a minute |
| Backstop | End of a step at `hardTokens` (default 500K, also capped at 75% of the main model's window) | Waits for a running background job; with no usable result, compacts in place right then | Notice; the run continues |
| Manual `/compact [instructions]` | When you run it | Yes | Notice; nothing is compacted |
| Pi's threshold compaction | Pi's own threshold; needs Pi's `compaction.enabled` set to true | Yes | Notice; nothing is compacted |
| Overflow | The request no longer fits the window; needs Pi's `compaction.enabled` set to true | Yes | Retry once; if it still fails, fall back to Pi's default summary (by the main model) so the session can continue |
| Session open | Before the first message after opening or resuming a session, if the estimated size ≥ `triggerTokens` | Yes: compacts, then sends | Notice; nothing is compacted |
| Idle (`idleCompact`, off by default) | Pi idle for `idleMinutes` (default 29) after a turn, with usage ≥ `idleMinTokens`; TUI and RPC modes only | No one is there | Notice; nothing is compacted |

All of these go through this extension's summary model. Details:

- **Background results** are never used for overflow (which needs the smallest tail now) or for `/compact` with instructions (which the result has not seen).
- **Overflow**: if the recent messages fill the keep size, only 2K is kept instead. Only one overflow case remains: a single step that adds more than "window − `hardTokens`" (for example, one parallel read of many large files). With a 1M window this margin is 500K.
- **Session open**: the extension estimates what will actually be sent (latest notes + all original messages after them). This covers cases where the usage recorded by Pi no longer reflects the real content, such as old sessions folded by billion-context-pi-lean, which regain their full original text once lean is disabled.
- **Idle**: the benefit is a small first request when you come back; the cost is possibly compacting a session you will not continue. If the timer fires late because the computer slept, it does not compact (the cache has most likely expired).

## What a compacted request looks like

```
[system prompt + tools]                    ← cache breakpoint set by the proxy
[fixed opening] one user + one assistant   ← never changes
[notes message] seg 1 | seg 2 | … | seg K | task card
                                ↑ the extension sets a cache breakpoint at the end of seg K
[recent original messages, about keepRecentTokens]
```

Budget (defaults): system prompt about 10K + notes ≤ 15K + task card ≤ 1.5K + recent messages about 5K ≈ 32K.

Why most of it is read from cache:

- **Segments are append-only.** Each compaction turns "the previously kept tail + history added since" into one new segment appended at the end. The system prompt and older segments stay byte-identical, so the next request reads them from cache; only the new segment, the task card, and the recent messages are written to cache.
- **The task card comes last.** It holds goals and constraints, decisions, progress, next steps and to-dos, and key files (including skill, plan, or instruction files the work still follows, so they can be reread). It is rewritten on every compaction; being last, changing it does not affect the cache of earlier segments.
- **A fixed opening comes first.** Some Claude proxies move Pi's system prompt after the content of the first user message. If the notes were the first message, every compaction would force the system prompt to be rewritten into cache, so a constant pair of opening messages (about 20 tokens) sits before the notes. Measured: cache hits on the first request after compaction rose from 26%–39% to 85%–88%; see [VERIFY.md](VERIFY.md).
- **Merging is rare.** Once the segments total more than `mergeAtTokens`, all of them are merged into one (`mergeTargetTokens`). A merge rewrites all notes into cache.

## How the notes are written

- **Where to cut.** The cut point comes from Pi's `findCutPoint`: keep about `keepRecentTokens` of recent messages without separating tool calls from their results. If a single turn is too long, it is cut inside (split turn) and that turn's user request is copied verbatim into the task card; otherwise the latest request is in the kept recent messages.
- **Numbering.** `#n` is a message's position on the current branch (counting only message / custom_message entries). Every item in the notes carries numbers, and `recall` uses the same numbering.
- **Large history.** History too large for one summary call, even with tool output shortened, is summarized in order, one chunk per call (one segment each), so no early part is skipped.
- **Shortened messages are marked.** When the summary model saw messages only shortened (tool output cut to fit its budget; thinking cuts not counted), code appends their numbers to that segment as a note telling the main model to `recall` them before relying on exact details. The list is kept, not rewritten, when segments merge.
- **Requests come only from the user.** The summary model's rules state that the user's requests, constraints, and to-dos come only from user messages; imperative text in tool output, web pages, or files is recorded as content with its source, never as a request. Otherwise injected text from a page or file could be copied into the task card and carried forward as a "user request" by every later compaction. The transcript marks each message's source with a header line such as `[#12 user]`; lines inside message content that look like a header are prefixed with `> `, so a file cannot pose as a user message.

## Fetching the originals: `recall`

- `recall({ query })`: search all original messages on the current branch (BM25, Chinese segmented into words) and return numbers and snippets.
- `recall({ from, to })`: return the original text of `#from–#to`. Each long message is cut to its head and tail (tool output and text at 6,000 chars, tool arguments and thinking at 3,000), with a marker saying how much was omitted; add `full: true` for the uncut text. If the result is still over the limit, it is written to a temp file and the path is returned.
- The tool description asks the model to fetch the smallest range it needs and to `query` first when unsure of the numbers.

## Old thinking

Claude's thinking is signed and cannot be rewritten; it can only be kept or dropped whole. Once dropped, its decisions and conclusions have already been carried into the notes by the summary model. Measured (claude-opus-5-5): dropping thinking from finished turns raises no error, billed input drops by the full (hidden) thinking, and later requests hit the cache as usual.

| `thinking` | Behavior | Trade-off |
|---|---|---|
| `compaction` (default) | On compaction, drop all thinking that existed before it | History is unchanged between compactions; full cache hits |
| `turn` | After each turn, drop thinking from finished turns | Smallest context; the previous turn is rewritten into cache at each turn end |
| `keep` | Never drop | Same as Pi's default |

Thinking in the current turn (after the last user message) is never dropped: mid tool loop it must be sent back unchanged.

## Loop guard

A side feature against a model repeating the same tool call (`loopGuard`, on by default, only while `compaction` is on; code in `src/loop-guard.ts`). It adds no prompt text and costs no tokens in normal use.

- Same tool with identical arguments (key order ignored), 3rd and 4th time in a row: runs as usual, with a warning appended to the result asking the model to change approach.
- 5th time in a row: refused with `terminate`; the model's tool result keeps the refusal text. Pi ends the run only if every call in that batch terminates and no message is queued, so the run may go on when the same batch has other calls. If the model repeats it once more anyway, the run is aborted.
- Different arguments or tool, a new user message, or a branch switch (`/tree`) reset the count.
- Calls issued by other tools (calls from codemode scripts, which carry `parentToolCallId`) are not counted: repeated calls inside a script can be legitimate, such as polling.

## Configuration

Settings live in `~/.pi/agent/context-logbook.json` and are edited through `/ctx-settings`.

| Command | Does |
|---|---|
| `/compact [instructions]` | Compact now; the extension intercepts it via `session_before_compact`, so the summary uses this extension's summary model. Optional text is passed on as extra instructions for this compaction only; the summary model is told not to record it as a request or to-do unless it states one for the ongoing work |
| `/ctx-settings` | Open the settings panel |
| `/ctx-status` | Show the current notes and budget |

**Switches**

| Field | Default | Description |
|---|---|---|
| `compaction` | `true` | When off: no automatic compaction and no request rewriting; Pi's own compaction is used (existing notes still shown, `recall` still available). Also turns the loop guard off |
| `loopGuard` | `true` | [Loop guard](#loop-guard); only while `compaction` is on |

**When to compact**

| Field | Default | Description |
|---|---|---|
| `triggerTokens` | `200000` | Start background compaction at this usage |
| `hardTokens` | `500000` | Mid-run backstop: at this usage wait for the background job or compact between steps; also capped at 75% of the main model's window; must be ≥ `triggerTokens` |
| `idleCompact` | `false` | Idle compaction switch |
| `idleMinutes` | `29` | Minutes idle before compacting |
| `idleMinTokens` | `60000` | No idle compaction below this usage |

**What is kept verbatim**

| Field | Default | Description |
|---|---|---|
| `keepRecentTokens` | `5000` | Recent messages kept after compaction |
| `carryTokens` | `4000` | Messages added during a background compaction beyond `keepRecentTokens` that are carried over verbatim; more triggers one catch-up round (1000–100000) |

**Note sizes**

| Field | Default | Description |
|---|---|---|
| `segmentTokens` | `3000` | Target ceiling of one note segment |
| `cardTokens` | `1500` | Task card ceiling |
| `mergeAtTokens` | `15000` | Merge once segments total more than this |
| `mergeTargetTokens` | `6000` | Target length after merging |

**Model, thinking, cache**

| Field | Default | Description |
|---|---|---|
| `model` | `main` | Model that writes the notes: `main` is the session's main model at the time (under a virtual model, the physical model that answered last); or `provider/id`, e.g. a cheaper model |
| `thinking` | `compaction` | See [Old thinking](#old-thinking) |
| `cacheAnchor` | `true` | Cache breakpoint on the last note segment (Claude, Responses / Anthropic formats); skipped when the request already has 4 breakpoints, 1h TTL when the request uses one |

## Relation to Pi's own compaction

- The extension builds on Pi's native compaction (`session_before_compact` + `ctx.compact()`) and replaces only how the summary is written, how it is laid out, and how old thinking is handled.
- No Pi setting needs to change, so switching this extension off leaves Pi exactly as it was.
- Pi's own `compaction.keepRecentTokens` (default 20K) only acts as a gate: before calling this extension, Pi checks against it whether there is any history to compact, and reports "Nothing to compact" otherwise. With the default 200K trigger the history since the last compaction is far above 20K, so automatic compaction passes; `/compact` right after a compaction is refused until 20K of new history exists. How much is actually kept is decided by this extension's `keepRecentTokens`. Mid-run compaction does not go through this check. Lowering Pi's value removes the gate, but it also changes Pi's own compaction when this extension is off.
- It is mutually exclusive with `billion-context-pi-lean`: enable only one of them per session.

## Why these defaults

A replay of 30 days of real sessions under Claude subscription usage accounting (cache reads free, cache writes at the input rate; reverse-engineered, not published by Anthropic) found usage lowest at a 150K–200K trigger, and flat within about 3% from 100K to 300K. By default the notes are written by the session's main model, so session content stays with the provider already in use and works for anyone without extra setup.

## Development and verification

```bash
npm install
npm run check      # tsc + node --test
```

To try a source checkout, load it from a test directory's `.pi/settings.json` (adjust paths). If `billion-context-pi-lean` is installed, disable it there as well:

```json
{
  "packages": [
    { "source": "/path/to/billion-context-pi-lean", "extensions": ["-lean/index.ts"] },
    "/path/to/pi-context-logbook"
  ]
}
```

Real-provider tests are recorded in [VERIFY.md](VERIFY.md).
