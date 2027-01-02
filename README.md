<div align="center">

# pi-context-logbook

**Background, cache-friendly compaction for long Pi sessions — and the original messages are never lost.**

[简体中文](README_zh-CN.md) · Details: [How it works](docs/HOW-IT-WORKS.md)

</div>

<p align="center"><img src="assets/features.svg" alt="Features: runs in the background, cache hits after compaction, originals one call away, no history left out, your requirements survive, light and easy to undo" width="800"></p>

Context compaction for the [Pi coding agent](https://github.com/earendil-works/pi-coding-agent). When the context reaches a threshold, older messages are written up as notes in the background and switched in at the next safe point: when Pi is idle, or between two steps of a run. Notes are only appended, so the prefix before them stays cached. The original messages stay in the session, and the model can fetch them with `recall`. The notes are written by the session's main model by default; to save cost, pick a cheaper one in `/ctx-settings` (the tests below used Claude Haiku 5.5).

## Install

Requires Pi 1.2.0 or later (developed and tested on 1.7 and later) and Node.js 22.19.0 or later.

```bash
pi install npm:pi-context-logbook
```

Append `@<version>` to pin a version from [Releases](https://github.com/kunkun9527/pi-context-logbook/releases). Installing from git works too: `pi install git:github.com/kunkun9527/pi-context-logbook`.

Then start Pi (or run `/reload` in a running session) and run `/ctx-status`: a first line starting with `compaction: on` means the extension is loaded.

Notes:

- Do not enable it together with `billion-context-pi-lean`: both take over compaction.
- It changes no Pi setting. Turning `compaction` off in `/ctx-settings`, or removing the package, brings back Pi's own compaction.

## What’s new in 0.6.0

- Hardened `recall` and session safety: oversized exports now write to exclusive, owner-only temporary files with immutable paths, search indexes are isolated per extension instance, and malformed content blocks are marked unreadable without breaking neighboring search or fetch results.
- Stronger compaction and replay reliability: main requests dispatch strictly once even if capture bypass throws synchronously; upstream provider stops during optional merge or catch-up now keep validated segments when still current, uncancelled, and fitting the host window; explicit non-retryable HTTP statuses (such as 401/403) are no longer misclassified by ambiguous body text.
- Safer settings, scheduling, and compatibility: damaged settings JSON is never silently overwritten when editing a field, preflight/handoff/cooldown scheduling edge cases are fixed, first-input pre-compaction accounts for visible images, and future diagnostic enum values no longer invalidate trusted segment chains.

## How it works

<p align="center"><img src="assets/how-it-works.svg" alt="Four steps of a compaction: context fills up, background notes, switch in safely, next request" width="800"></p>

## Why it is cache-friendly

<p align="center"><img src="assets/cache.svg" alt="Between two compactions the prefix is byte-identical; cache hits on the first request after a compaction rose from 26–39% to 85–88%" width="800"></p>

With Pi 1.7 or later and the same notes model as the active main model, writing the notes can reuse the main request’s prompt-cache prefix. See [when it reuses the request and when it falls back](docs/HOW-IT-WORKS.md#how-the-note-call-uses-the-prompt-cache).

Between two compactions the prefix (system prompt, a fixed opening and the notes written so far) stays byte-identical and is read from cache; only the new segment, the task card and the recent messages are written. In real-provider tests the first request after a compaction hit the cache 85–88% (26–39% before the fixed opening was added), and turns without a compaction hit 97–100%.

## Commands

| Command | Description |
| --- | --- |
| `/compact [instructions]` | Compact now, also with the notes model; extra text applies to this compaction only |
| `/ctx-settings` | Open the settings panel |
| `/ctx-status` | Show the current notes, budget, recall usage and estimated savings from the last cut |

If `/compact` says `Command cancelled.`, check the Logbook notice. For example, `(format)` means invalid note sections or source numbers. `Nothing to compact (session too small)` is a separate check Pi can make **before** it calls Logbook. See [how the two settings differ](docs/HOW-IT-WORKS.md#relation-to-pis-own-compaction).

## Main settings

Stored in `~/.pi/agent/context-logbook.json`; usually edited through `/ctx-settings`. A malformed settings file is left untouched: repair it or explicitly reset it before saving.

| Field | Default | Description |
| --- | --- | --- |
| `compaction` | `true` | Main switch. When off, Pi's own compaction is used; existing notes and `recall` still work |
| `triggerTokens` | `200000` | Background trigger; smaller model windows can lower it |
| `hardTokens` | `500000` | Mid-run backstop; leaves room for Pi’s reserved tokens and background work |
| `keepRecentTokens` | `5000` | Recent messages kept after compaction |
| `model` | `main` | Model that writes the notes: `main` (the session's main model) or `provider/id` |
| `modelThinking` | `default` | Thinking level for standalone note calls (`default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); cached same-model replays keep the main request's level |
| `thinking` | `compaction` | When old thinking is dropped: `compaction`, `turn` or `keep` |

At 1M context the defaults stay 200K/500K. On smaller windows, check the effective thresholds in `/ctx-status`. Long tool output in note transcripts and non-full recall gets a bounded preview; `recall({from, full: true})` still fetches the original. Large exports use a new private temporary file for each request, retained for later reads. If exporting fails, request a smaller range or a preview.

All fields: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md#configuration).

## Tested

Real-provider runs with Claude Haiku 5.5 are recorded in [docs/VERIFY.md](docs/VERIFY.md): after 6 compactions, questions about all 12 files were still answered correctly, and 6 compactions inside one run did not interrupt it. In the 0.2.1 rerun, all 18 compactions across three runs reused the main request, including the first compaction in each run.

## Compared with similar extensions

Checked on 2026-12-10 against billion-context 0.1.219 and pi-blackhole 0.5.20, from their READMEs and published packages.

| | pi-context-logbook | billion-context | pi-blackhole |
| --- | --- | --- | --- |
| When it compacts | In the background once the threshold is reached; notes are switched in when Pi is idle or between two steps of a run | The main model calls compression tools itself, in its own turns, as the context grows; a backstop fires when the input exceeds the window | When a run ends past the threshold, and on Pi's own triggers (overflow, `/compact`) |
| Who writes the summary | A model you choose: the main model by default, or a cheaper one | The session's main model | A deterministic extractor, with no model call; three background workers (separate model calls) add observations |
| Cache after compaction | Notes are only appended; the first request after a compaction hit the cache 85–88% in real-provider tests | Described as prefix-cache friendly (no figure checked here) | By default the old conversation is replaced by one block; append mode is opt-in |
| Original messages | Stay in the session; fetched with `recall` | Restored with `decompress`, searched with `search_context` | `recall` searches the raw session file |
| Fixed prompt added to every request (measured) | 234 | 4,009, of which 1,969 are built-in subagent tools that can be turned off | 510 |
| Works with | Pi | Pi, OpenCode, Codex, Claude Code and others | Pi |

The fixed prompt is the tool definitions and system-prompt text an extension adds to every request. Each extension was loaded alone into Pi 1.7.0 and counted as characters ÷ 4, rounded up; these are estimates, not billed tokens, and exclude Pi's built-in tools and the conversation itself.

Where the others are stronger: billion-context works with many agents and lets the model choose what to fold; pi-blackhole's compaction itself costs no model call, while this extension makes one model call per compaction.

## Development

```bash
git clone https://github.com/kunkun9527/pi-context-logbook.git && cd pi-context-logbook
npm ci
npm run check      # tsc + node --test
python scripts/diagrams.py assets   # regenerate the diagrams
```

## License

MIT
