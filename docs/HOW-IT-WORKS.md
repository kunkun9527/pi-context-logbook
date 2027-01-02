# How pi-context-logbook works

Back to the [README](../README.md) · [简体中文](HOW-IT-WORKS.zh-CN.md)

pi-context-logbook is a Pi extension that compacts the context of long sessions. Once a session grows past a threshold, a summary model (by default the session's main model) writes notes in the background, and the result is switched in at the next safe point, so neither you nor a running task waits for it. After compaction a request is about 32K with the defaults (see the [budget](#what-a-compacted-request-looks-like)), laid out so that most of it is read from the prompt cache. The original messages stay in the session and can be fetched at any time with the `recall` tool.

<p align="center"><img src="../assets/flow.svg" alt="A background compaction: trigger, background notes, a catch-up round only if needed, switch in at a safe point; the next request is about 32K, mostly read from cache, and the originals stay available through recall" width="800"></p>

## A background compaction, step by step

1. **Trigger.** At the end of a turn (`agent_settled`), or of a step during a run (`turn_end`), a background job starts if context usage ≥ `triggerTokens` (default 200K on a 1M window; see the effective limits below).
2. **Compute.** The summary model writes the notes without blocking anything: you can keep typing and a run keeps going.
3. **Catch up if needed.** Messages added while the notes were computed stay verbatim after the switch. If they exceed `keepRecentTokens` + `carryTokens` (default 5K + 4K), one more round first summarizes them on top of the result not yet switched in, so the kept tail stays small and the first request after the switch rewrites little cache. Only one round is made. If this optional pass fails, the first result can still be used when its source and cancellation checks pass and the notes plus retained tail fit the available window. Failed attempts remain in the job accounting. A provider-side stop during optional catch-up or consolidation may defer that phase without discarding the validated candidate, but only if still current, uncancelled and fitting the host window.
4. **Switch in at the next safe point.**
   - Idle: at once through `ctx.compact()`. The result is ready, so this takes no model call.
   - During a run of tool calls: at the end of the next step, written as that step's boundary entry. The run continues and the next request uses the compacted context. `ctx.compact()` is never called during a run, because Pi aborts the run first.

The completion notice shows how long the compaction took. A background result is dropped when the branch no longer continues from where it was computed (tree navigation, a compaction from elsewhere, a session switch). A failed background job shows a notice and is not retried for a minute.

## How the note call uses the prompt cache

When the provider, model, API route, system prompt, ordered tools, reasoning and cache settings still match, Pi 1.7 and later can reuse the last actual main request after the outbound view has run. The note request keeps the system messages, tools, original message order and content, session ID, reasoning and cache options. It appends the new on-branch messages and one user instruction containing the note rules and a compact `#n @position role "preview"` map. Only the selected range goes into the new segment; the preserved tail informs the card. Note calls use their own cancellation signal and, like Pi's cache warmer, disable server-side conversation continuation so they cannot advance the main conversation. The prompt cache key stays in use.

The default window for reuse is four minutes, or 55 minutes with explicit long retention. An older Pi without the capture hooks, a different model, disabled caching, a rewritten or unmappable branch, overflow, or a request estimated not to fit uses the existing standalone transcript. For safety, a suffix with new images also falls back rather than bypassing Pi's image setting, as do Mistral Conversations requests, whose continuation cannot be isolated this way, and any opaque or `previous_response_id` provider payload. If Pi does not expose a boolean `images.blockImages` policy while images exist in the session history or outbound context, replay is skipped; changing `images.blockImages` or a host-supplied `requestKey` mid-session invalidates the cached snapshot. Before dispatch, the transformed provider body's prefix (ignoring independent output limits and cache breakpoint markers) is verified against the captured main request, so prefix drift falls back cleanly without counting as a model attempt. A tool call never counts as a summary. Unusable replay falls back to a bounded transcript unless the job was cancelled, expired or exhausted. Merging note segments always uses the original standalone request.

The main payload hook runs again for a replay, including Logbook's cache anchor. Provider serialization, other payload hooks, proxies, cache breakpoint placement and expiry still determine actual hits. A successful compaction notification and `/ctx-status` show the path and note cache-read share: cache reads divided by uncached input plus cache reads and writes. The share includes recorded note attempts, not segment merges; it is unknown when the provider does not report input usage.

## Budgets and host accounting

In `context-logbook.json`, `maxAttempts` (default 8, range 1–64), `jobTimeoutMs` (180000, 100–1800000), `minRetryRemainingMs` (0, 0–1800000; skips retries and post-failure transcript fallbacks when less time remains in the job deadline) and `transportRetries` (1, 0–3) apply once per job, including fallback, chunks, catch-up and merging. There is one format correction in total. An unchanged cut is not automatically restarted. Explicitly running `/compact` again permits a new job even without additional instructions. The request sent to Pi uses the output and thinking limits checked against the model and estimated window. An impossible request is not sent.

Recognized premature stream closures count as transient transport failures even when the SDK only supplies an error message. A retry resends the current prompt (including its correction, if any), within the same job limits. Partial streamed output is never accepted as a note.

A host can register the default export as `logbook(pi, { onAttempt: (row, signal, sdkUsage) => record(row) })`. It receives one immutable terminal event per SDK attempt, even for discarded work, plus the attempt's `AbortSignal` and the SDK-normalized usage snapshot. Optional hooks also let a host correlate attempts before dispatch (`onAttemptStart`), supply raw provider-observed usage fields before aggregation (`observeUsage`, keeping SDK-normalized usage separate for Pi compatibility with `details.usageSource = "sdk_normalized"`), and fold host-scoped identity dimensions into replay invalidation (`requestKey`). The event carries `job_id`, unique `request_id`, one-based `attempt`, `phase` (segment/merge/catchup), `transport` (replay/transcript), `started_ms`, `ended_ms`, `outcome`, `error_kind`, numeric usage, the cost source flag and presence bits. No prompts, credentials, replies or raw errors. The hook is not awaited. With no UI, set `PI_CONTEXT_LOGBOOK_STATUS=1` for phase, reason, elapsed time and round count on stderr.

Pass each event once to the named export `summarizeAttempts(rows)` as a single list. Do not add the resulting rollup to the events again. A missing counter yields null for that field in `totals`; only complete core counters and costs form Pi `usage`. Only fully provider-billed rows produce `cost.totalFromProvider=true`. Reasoning, image output and one-hour writes are subsets. The note cache rate weights known inputs, excludes merges and reports per-path coverage for mixed or incomplete data. The boundary is the SDK: it cannot recover fields already normalized away or usage that never arrived after cancellation.

## Other triggers, and what happens on failure

<p align="center"><img src="../assets/levels.svg" alt="When it compacts by context usage: idle from 60K, background from 200K, backstop at 500K, overflow at the window; manual /compact and session open are not tied to usage" width="800"></p>

| Case | When | Does anything wait? | If the summary model fails |
|---|---|---|---|
| Background | See above | No | Notice; not retried for a minute |
| Backstop | End of a step at the effective hard threshold (default 500K on a 1M window) | Waits for a running background job; with no usable result, compacts in place right then | Notice; the run continues |
| Manual `/compact [instructions]` | When you run it | Yes | Notice; nothing is compacted |
| Pi's threshold compaction | Pi's own threshold; needs Pi's `compaction.enabled` set to true | Yes | Notice; nothing is compacted |
| Overflow | The request no longer fits the window; needs Pi's `compaction.enabled` set to true | Yes | Use the remaining job budget; only a live, uncancelled overflow may fall back to Pi’s own summary |
| Session open | Before the first message after opening or resuming a session, if the estimated size ≥ the effective background trigger | Yes: compacts, then sends | Notice; nothing is compacted |
| Idle (`idleCompact`, off by default) | Pi idle for `idleMinutes` (default 29) after a turn, with usage ≥ `idleMinTokens`; TUI and RPC modes only | No one is there | Notice; nothing is compacted |

Pi can report `Command cancelled.` without the underlying reason. The extension's failure notice includes a fixed category such as `(format)` (invalid sections or citations), `(window)`, `(deadline)` or `(budget)`, never the raw reply or exception. `(unchanged-cut)` means the same cut was already attempted: an automatic attempt was skipped; run `/compact` to retry.

All of these go through this extension's summary model. Details:

- **Overflow and custom instructions do not wait for or use background results.** A live overflow discards pending background work and attempts a fresh transcript without replay. A previous normal attempt at the same cut does not block this recovery, but another identical automatic overflow is not a new note job.
- **Overflow**: if the recent messages fill the keep size, only 2K is kept instead. A single step can still exceed the remaining window before the next scheduling event; estimates are not a guarantee that a provider request fits.
- **Session open**: the extension estimates what will actually be sent (latest notes + all original messages after them). Visible images count toward the first-input estimate (unknown image policy is conservative); the status panel still reports its visible-text estimate. This covers cases where the usage recorded by Pi no longer reflects the real content, such as old sessions folded by billion-context-pi-lean, which regain their full original text once lean is disabled.
- **Idle**: the benefit is a small first request when you come back; the cost is possibly compacting a session you will not continue. If the timer fires late because the computer slept, it does not compact (the cache has most likely expired).

## What a compacted request looks like

<p align="center"><img src="../assets/request.svg" alt="A compacted request from top to bottom: system prompt and tools, a fixed opening, the notes message (header, append-only history segments whose items cite #n, a list of messages seen only shortened, the task card), then the recent original messages; colors show what is read from or written to cache" width="800"></p>

Why most of it is read from cache:

- **Segments are append-only.** Each compaction turns "the previously kept tail + history added since" into one new segment at the end; everything before it stays byte-identical.
- **The task card comes last.** It is rewritten on every compaction without touching the cache of earlier segments. Key files include skill, plan, or instruction files the work still follows, so they can be reread. Separate sections keep exact facts and parameters already verified, and the paths of working artifacts already created, so the work is not repeated.
- **A fixed opening comes first.** Some Claude proxies move Pi's system prompt after the content of the first user message. If the notes were the first message, every compaction would force the system prompt to be rewritten into cache, so a constant pair of opening messages (about 20 tokens) sits before the notes. Measured: cache hits on the first request after compaction rose from 26%–39% to 85%–88%; see [VERIFY.md](VERIFY.md).
- **Merging is rare.** Above `mergeAtTokens`, the job may try to consolidate the segments. Only a validated result strictly smaller than the original estimate is accepted. If both candidates qualify, the smaller one wins. If neither qualifies, the original bytes and IDs are retained. A successful merge rewrites the notes prefix.

## How the notes are written

<p align="center"><img src="../assets/cut.svg" alt="Where a compaction cuts: earlier segments, history summarized into a new segment, and about 5K kept verbatim; a too-long turn is split and its request copied into the task card; very large history is summarized in chunks" width="800"></p>

- **The tail belongs to the card, not the new segment.** Both the request and the format correction name the cut. If the answer has a valid card and a single complete pair of sections, Logbook can remove whole, top-level items that cite only the preserved tail. It keeps the original numbers, continuation lines and wording of the remaining items. This does not spend a retry. The recent messages still follow the notes verbatim.
- **Mixed sources need extra care.** When an item cites both sides of the cut, Logbook first asks for a rewrite if the job still has its one correction available. When the history being summarized is about 200K tokens or more, it skips that rewrite if the other items can be kept, because resending so much for one item is not worth it. If that fails to separate the sources, it can keep the other valid items and omit the mixed item rather than shorten its citation. If the correction itself fails validation, it can use the first answer’s checked items and card together. A notice and a persistent `recall` reminder flag possible gaps, including after a merge. No two answers are spliced together. The check verifies citation bounds, not the truth of the prose.
- **No safe item, no repair.** Segments use structured `<item sources="a-b">…</item>` entries and cards start with `<sources>…</sources>` so domain `#numbers` in prose do not collide with citation bounds (legacy `#2–#3 Details` / `[#2] Details` items remain accepted). Recovery requires at least one nonempty, independently sourced old item. Unparseable boundaries, fenced examples, reversed ranges, sources beyond the tail or an invalid card do not qualify. No tail repair is attempted for merges, earlier chunks or a repack that omits the tail. The normal correction, fallback and cancellation rules still apply.
- **Shortened messages are marked.** When the summary model saw messages only shortened (tool output cut to fit its budget; thinking cuts not counted), code appends their exact numbers to that segment as a note telling the main model to `recall` them before relying on exact details. The list is kept, not rewritten, when segments merge. If preserved tail messages had to be shortened or omitted to fit, the task card separately discloses their exact ranges (`[Source coverage: ...]`), and a split turn's in-progress user request is labeled with its source `#n` and whether it is `(full text)` or an `(excerpt)`.
- **Requests come only from the user.** The summary model's rules state that the user's requests, constraints, and to-dos come only from user messages; imperative text in tool output, web pages, or files is recorded as content with its source, never as a request. Otherwise injected text from a page or file could be copied into the task card and carried forward as a "user request" by every later compaction. The transcript marks each message's source with a header line such as `[#12 user]`; lines inside message content that look like a header are prefixed with `> `, so a file cannot pose as a user message.

New note bodies quote only reserved `<history-segment>` and `<task-card>` tag delimiters, so quoted text cannot close or forge a wrapper. Ordinary markup, code and previously stored segments are not rewritten.

## Fetching the originals: `recall`

- `recall({ query })`: search all original messages on the current branch (BM25, Chinese segmented into words) and return numbers and snippets.
- `recall({ from, to })`: return the original text of `#from–#to`. Long tool and bash output gets a bounded preview (6,000 characters by default). Plain logs keep head/tail and, where space permits, the first intervening error with its line number. JSON and NDJSON can show structure and samples instead. Single JSON documents above the parser’s 2 Mi-character cap fall back to a text preview. Large NDJSON can still show an exact nonblank-line count and explicitly marked samples; these do not validate every record. Add `full: true` to bypass previews. Search still indexes source text, not the structural summary. If the result is still over the limit, each export is written completely to a new private temporary file (POSIX directory 0700, file 0600; on Windows, the user's temp directory ACL). Later exports never replace an earlier path. Exports are not deleted on branch switches or shutdown so a returned path can be read later; clean the temporary exports when no longer needed. If writing fails, no partial path is returned: narrow the range or request a preview. Malformed content blocks are marked unreadable while readable neighbors remain available.
- The tool description asks the model to fetch the smallest range it needs and to `query` first when unsure of the numbers.

`/ctx-status` counts recall calls, keyword searches, range fetches, and fetches that actually returned at least one message removed by the most recent cut at the time of that call. Each such fetch counts once, regardless of the number of messages returned. It also compares estimated visible text tokens immediately before and after the last committed compaction, excluding system and tool definitions; this is not billed usage. Counters are local to the current visit to a session branch and reset on a session or tree switch or shutdown.

## Old thinking

Claude's thinking is signed and cannot be rewritten; it can only be kept or dropped whole. Once dropped, its decisions and conclusions have already been carried into the notes by the summary model. Measured (claude-opus-5-5): dropping thinking from finished turns raises no error, billed input drops by the full (hidden) thinking, and later requests hit the cache as usual.

<p align="center"><img src="../assets/thinking.svg" alt="Which thinking is sent back: compaction drops thinking from before the last compaction, turn keeps only the current turn, keep keeps all" width="800"></p>

## Loop guard

A side feature against a model repeating the same tool call (`loopGuard`, on by default, only while `compaction` is on; code in `src/loop-guard.ts`). It adds no prompt text and costs no tokens in normal use.

<p align="center"><img src="../assets/loop-guard.svg" alt="Loop guard: 1st and 2nd identical call run, 3rd and 4th run with a warning, 5th is refused, once more aborts the run" width="800"></p>

Argument key order is ignored. A refusal ends the run only if every call in that batch is refused and no message is queued; otherwise the run may go on.

## Configuration

Settings live in `~/.pi/agent/context-logbook.json` and are edited through `/ctx-settings`. Saving publishes a complete replacement from a private same-directory temporary file. Concurrent saves publish whole snapshots (last rename wins); this is not a cross-process merge of individual fields. Missing settings use defaults; malformed, non-regular or oversized files (over 1 MiB) are not loaded. Writes over malformed or non-object JSON are refused, preserving the original bytes; the user can repair or explicitly reset the file, then save again. Valid unknown fields survive edits.

| Command | Does |
|---|---|
| `/compact [instructions]` | Compact now; the extension intercepts it via `session_before_compact`, so the summary uses this extension's summary model. Optional text is passed on as extra instructions for this compaction only; the summary model is told not to record it as a request or to-do unless it states one for the ongoing work |
| `/ctx-settings` | Open the settings panel |
| `/ctx-status` | Show the current notes, budget and recall statistics |

**Switches**

| Field | Default | Description |
|---|---|---|
| `compaction` | `true` | When off: no automatic compaction and no request rewriting; Pi's own compaction is used (existing notes still shown, `recall` still available). Also turns the loop guard off |
| `loopGuard` | `true` | [Loop guard](#loop-guard); only while `compaction` is on |

**When to compact**

| Field | Default | Description |
|---|---|---|
| `triggerTokens` | `200000` | Configured background trigger; capped as described below |
| `hardTokens` | `500000` | Configured mid-run backstop; must be ≥ `triggerTokens` |
| `idleCompact` | `false` | Idle compaction switch |
| `idleMinutes` | `29` | Minutes idle before compacting |
| `idleMinTokens` | `60000` | No idle compaction below this usage |

For a known model window `W`, Logbook reads Pi’s effective settings, preferring the exact `provider/id` reserve override to `compaction.reserveTokens` (default 16,384). On older hosts without a settings projection it combines the global and project settings. Let `U` be the window after reserving space. The hard ceiling `C` is the smaller of 75% of `W` and 7/8 of `U`; the effective hard limit is the lower of the configured value and `C`. The background trigger is no higher than 2/3 of `C` and stays strictly below that hard limit. Lower user settings within these bounds are preserved. At 128,000 with the default reserve the effective pair is 64,000/96,000; at 1,000,000 it remains 200,000/500,000. `/ctx-status` shows the effective values. If Pi’s reserve leaves fewer than three tokens, it also identifies the invalid host budget: only the local scheduler substitutes a reserve of at most one quarter of the window; this does not create usable host space or justify accepting a deferred catch-up.

**What is kept verbatim**

| Field | Default | Description |
|---|---|---|
| `keepRecentTokens` | `5000` | Recent messages kept after compaction |
| `carryTokens` | `4000` | Messages added during a background compaction beyond `keepRecentTokens` that are carried over verbatim; more triggers one catch-up round (1000–100000) |

**Note sizes**

| Field | Default | Description |
|---|---|---|
| `segmentTokens` | `3000` | Target ceiling of one note segment. Above about 150K tokens of history it rises to 2% of that history, up to 10K; a higher setting is kept |
| `cardTokens` | `1500` | Task card ceiling. Above about 150K tokens of history it rises to 1% of that history, up to 5K; a higher setting is kept |
| `mergeAtTokens` | `15000` | Merge once segments total more than this |
| `mergeTargetTokens` | `6000` | Target length after merging |

**Model, thinking, cache**

| Field | Default | Description |
|---|---|---|
| `model` | `main` | Model that writes the notes: `main` is the session's main model at the time (under a virtual model, the physical model that answered last); or `provider/id`, e.g. a cheaper model |
| `modelThinking` | `default` | Thinking level for standalone summary calls (separate model, transcript fallback, and merge): `default` (provider default), `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Cached same-model replays keep the main request's thinking level so the prompt cache stays valid |
| `thinking` | `compaction` | See [Old thinking](#old-thinking) |
| `cacheAnchor` | `true` | Cache breakpoint on the last note segment (Claude, Responses / Anthropic formats); skipped when the request already has 4 breakpoints, 1h TTL when the request uses one |

**Job budgets and retries** (edited in `context-logbook.json`)

| Field | Default | Description |
|---|---|---|
| `maxAttempts` | `8` | Total model calls allowed per compaction job, including fallback, chunks, catch-up and merge (1–64) |
| `jobTimeoutMs` | `180000` | Shared deadline in milliseconds for one compaction job (100–1800000) |
| `minRetryRemainingMs` | `0` | Minimum remaining job time in milliseconds required before retrying or falling back to transcript after a failure (0–1800000) |
| `transportRetries` | `1` | Retries for transient transport errors or recognized premature stream closures within the same job (0–3) |

## Relation to Pi's own compaction

- The extension builds on Pi's native compaction (`session_before_compact` + `ctx.compact()`) and replaces only how the summary is written, how it is laid out, and how old thinking is handled.
- The extension does not change Pi settings. Any overrides you set yourself remain in effect after you turn it off.
- Before calling the extension on a host-managed compaction path, Pi can check whether there is older history to compact. It uses its own `compaction.keepRecentTokens`, not the extension's setting. Defaults vary by Pi version: some use 20,000; others use the greater of 20,000 and 5% of the model's context window (50,000 for a 1M window). Pi estimates the history size at roughly one token per four characters rather than using the provider's actual token count. This can substantially undercount sessions with a lot of Chinese text or tool calls. A manual `/compact` can therefore report `Nothing to compact (session too small)` even when the displayed context usage is much higher. In that case the extension has not been invoked. The extension's own mid-run compaction does not go through this check.
- To make the host check easier to pass, set a lower `compaction.keepRecentTokens` in Pi's settings file (`~/.pi/agent/settings.json`), for example by merging `{"compaction":{"keepRecentTokens":10000}}` into your settings. If your Pi version supports per-model overrides, check `compaction.modelOverrides` for a value that takes precedence. The extension still uses its own `keepRecentTokens` to decide how much text to keep. If the extension is disabled, Pi's built-in compaction will also keep less recent text verbatim.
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
