# Changelog

## [0.6.0] - 2027-01-02

- Export large recall results to exclusive private files with stable paths; isolate search indexes per extension and mark unreadable blocks without hiding neighboring text.
- Dispatch the main stream exactly once even when capture is bypassed and the host throws synchronously.
- Defer provider-stopped optional merge or catch-up only when the validated result remains current, uncancelled and fits the host window.
- Refuse overwrites of damaged settings, validate model references, label idle minutes correctly, show the active config path in `/ctx-settings`, and prefer explicit HTTP status over ambiguous error text.
- Reset stale preflight state, recheck deferred handoffs before dispatch, use monotonic automatic cooldowns, and include images in the first-input estimate.
- Read future diagnostic enums without invalidating trusted segment chains; share cut-cost and task-card heading rules, and document job budget settings and structured citations.

## [0.5.2] - 2026-12-31

- Allow explicit manual `/compact` retries on an unchanged cut (even without extra instructions) after a previous compaction failure, while keeping automatic threshold triggers and first-input handoffs deduplicated on identical cuts.
- Distinguish provider-side stream aborts (`stopReason: "aborted"`) from external `AbortSignal` cancellations during foreground compaction, surfacing a clear error notice (`compaction failed (aborted): summary request stopped before completion; retry /compact`) instead of cancelling silently.

## [0.5.1] - 2026-12-26

- Add `modelThinking` setting (editable in `/ctx-settings` as **Summary thinking**, shown in `/ctx-status` when non-default) to configure the thinking level (`default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) for standalone note calls (separate model, transcript fallback, and segment merge), while keeping cached same-model replays aligned with the main request's thinking level so the prompt cache stays valid.

## [0.5.0] - 2026-12-26

- Adapt effective background trigger and mid-run hard thresholds to the model's usable window after subtracting Pi's configured `compaction.reserveTokens` (including per-model `compaction.modelOverrides`), so 128K–272K models trigger background compaction ahead of the hard backstop while 1M defaults stay at 200K / 500K.
- Render error-aware log excerpts (surfacing the first hidden diagnostic with its original line number) and structured JSON / NDJSON shape previews for oversized tool and bash outputs in note transcripts and default `recall`, without altering Pi's persisted original messages, `recall(..., full: true)`, or BM25 search indexing.
- Separate live overflow recovery from running or ready background jobs, keep validated first-round cuts when an optional catch-up round fails safely (only when source validity, cancellation, and host window checks pass), and require segment merges to strictly reduce estimated size (picking the smaller of up to two valid candidates or deferring with `mergeDeferred = "no-gain"`).
- Add dedicated task-card sections for verified facts/parameters and working artifacts, scale segment/card ceilings on spans above ~150K tokens, accept minor format variants (outer code fences, single-quoted sources, semicolon lists), and apply automatic foreground cooldown on `NotSent` failures too.
- Bound settings reads to regular files up to 1 MiB, publish config updates via private random temp files (`0600`, `wx`) with atomic replace (plus bounded Windows file-lock retry), and protect new note bodies against stray outer wrapper tags without altering persisted legacy segment bytes.
- Report session `recall` activity and latest committed compaction cut estimates in `/ctx-status`, and add offline guardrails for fixed prompt token budget, package manifest, dependencies, and published source hygiene.

## [0.4.5] - 2026-12-23

- Keep every to-do the user explicitly asked for in the task card's next steps until it is done, cancelled, or replaced, even when a newer request is about something else. Improvements the user did not ask for and finished work stay out, and the card says "None — ready to respond." when nothing is open.
- Record decisions made after inspecting files or running tools as settled, with their rationale; only claims that were never checked are marked "unverified".
- Record dead ends and ruled-out approaches in the notes and the task card, and keep them when segments are merged, so they are not retried.
- Let a separate notes model see more of the preserved tail when it updates the task card: up to 60K tokens or a third of its input budget, whichever is smaller (was 30K or a quarter).

## [0.4.4] - 2026-12-17

- Support structured `<item sources="a-b">…</item>` entries inside `<segment>` and leading `<sources>…</sources>` inside `<card>` so domain `#number` prose (e.g. `#4 rebar`, `AWG #10`, `Permit #2025`, `#0`) no longer collides with strict message-citation validation, while keeping full backward compatibility with legacy `#n` responses and AST-level preserved-tail item recovery.
- Gate automatic post-compaction triggers (`turn_end` and `startBackground`) on real compressible gain (`hasCompressibleGain`: either evicting an image or exceeding `carryTokens` of text when below 75% of the context window), and apply exponential backoff (60s → 120s → 240s, capped at 10m, reset on success) on consecutive automatic foreground failures without affecting manual `/compact` or live overflow.
- Fix `sendOptions` context token estimation to count image blocks at a bounded image estimate (`1,600` tokens) instead of raw base64 byte length, preventing false replay window rejections on 128K–256K models when captured prefixes contain images.

## [0.4.3] - 2026-12-16

- Add body-free replay rejection reason enums (`CAPTURE_REJECT_REASONS`, `REPLAY_REJECT_REASONS`) across capture, prepare, and send stages, exposed via `prepareReplayWithReason`, `LogbookHooks.onReplayReject`, `BudgetDetails.replayReject`, headless `PI_CONTEXT_LOGBOOK_STATUS=1` logs, and compaction notices without ever recording prompts or payloads.
- Match image-bearing `toolResult` / `user` source entries during replay source-map lookup when an outbound `context` extension replaces older image blocks in-place with text placeholders (e.g. image-window eviction) or omits image blocks while keeping message identity and all non-image blocks byte-identical; text-only edits, mutated non-image blocks, ambiguous identities, and appended raw images remain strictly rejected.

## [0.4.2] - 2026-12-16

- Keep validated compaction notes when optional segment consolidation (`merge`) or catch-up runs out of shared job time/attempts or returns invalid output, marking `mergeDeferred` instead of discarding the verified segment and card; external cancellation and stale-source guards still abort the job.
- Scope historical image checks for cached replay to entries still within an SDK-proven active context projection (`buildContextEntries`), and reject replay across newly appended `context_edit` entries, so compacted-out images no longer permanently disable main-request cache reuse while ambiguous scopes stay fail-closed.
- Clarify replay source-map and citation prompts to distinguish new segment ranges from card-only preserved tail entries and ordinary numbers, without relaxing strict citation validation.
- Classify rejected note formats with a closed category enum (`format_issue`) and issue targeted retry instructions without logging model text or relaxing validation.
- Add optional `minRetryRemainingMs` (default `0`) to skip retries and post-failure transcript fallbacks when insufficient time remains in the shared job deadline.
- Add a 60-second monotonic cooldown after automatic mid-run foreground compaction failures so growing branches do not repeatedly wait out full deadlines; ready results, manual compaction, and native overflow remain unaffected.
- Show complete observed `input`, `cacheRead`, and `output` totals per transport in `notesBreakdown` even when `cacheWrite` is missing, while keeping the strict observed cache rate separate.

## [0.4.1] - 2026-12-15

- Recover independently sourced notes when the summary model also lists messages that Pi will keep verbatim. Mixed items get the existing correction when available; unresolved omissions are marked for `recall`. Citation numbers and retry budgets do not change.
- Retry a recognized premature response-stream closure within the existing transport budget, even when the SDK does not report an HTTP status.
- Show a safe failure category in compaction notices without exposing model output or raw errors.
- Clarify Pi's version-dependent history threshold for manual compaction and the tradeoff of lowering it.

## [0.4.0] - 2026-12-15

- Verify the transformed provider request prefix (`messages` / `input` / `contents`, ignoring independent output token caps and cache breakpoint markers, which Anthropic-style adapters move to the new last message) and `images.blockImages` policy before sending a cached replay; reject opaque bodies, `previous_response_id` continuations, and mid-session prefix drift before dispatch without charging a model attempt.
- Disclose exact clipped or omitted preserved-tail message ranges in the task card (`[Source coverage: ...]`), label split-turn in-progress user requests with their source message number and `(full text)` / `(excerpt)`, and attribute suffix-cut truncation only to entries actually shortened or dropped.
- Extend `LogbookHooks` with optional `onAttemptStart`, `observeUsage`, `requestKey`, and the `sdkUsage` argument on `onAttempt`; keep observed cache/usage rollups separate from SDK-normalized Pi compatibility usage (`BudgetDetails.usageSource = "sdk_normalized"`).

## [0.3.0] - 2026-12-13

- Bound each compaction job to one shared attempt budget and deadline. Failed synchronous attempts no longer restart the same job in the background.
- Enforce the model's actual output and context limits for cached requests, standalone transcripts, and merge requests.
- Add an optional per-attempt accounting hook and a missing-aware usage summary for hosts. Failed and retried requests remain visible without exposing prompts or credentials.
- Revalidate cached request identity before sending, reject incomplete or mixed tool responses, and isolate saved notes, recall results, and queued input to their original session and branch.

## [0.2.1] - 2026-12-12

- Fix: the first compaction of a session now reuses the main request too. Pi's opening system message could not be located in the replayed request, so that compaction always fell back to the standalone transcript.

## [0.2.0] - 2026-12-12

- Reuse the recent main request for same-model notes on compatible Pi versions; keep the standalone transcript as a fallback.
- Show the final note path and its cache-read share in compaction notifications and `/ctx-status`.

## [0.1.0] - 2026-12-10

First public release.

- Background compaction: notes are written in the background and switched in at the next safe point (when Pi is idle, or between two steps of a run), so work is not interrupted.
- Cache-friendly: notes are only appended and a fixed opening sits before them, so the prefix stays cached across compactions.
- `recall` fetches the original messages behind any note; nothing is deleted from the session.
- The notes model defaults to the session's main model; a cheaper one can be picked in `/ctx-settings`.
- Keeps about 5K tokens of recent messages after compaction. Requires Pi 1.2.0 or later.
