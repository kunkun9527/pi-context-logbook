// pi-context-logbook: budgeted compaction written in the background,
// with recall of the original messages. See README.md.
import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RecallActivity } from "./src/activity.ts";
import { summarize } from "./src/attempts.ts";
import { applyAnchor } from "./src/anchor.ts";
import { NoteJob, NoteFailure, NoteSetupFailure, NotSent, publicFailureReason, type LogbookHooks } from "./src/job.ts";
export type { Attempt, AttemptUsage } from "./src/attempts.ts";
export { summarize as summarizeAttempts } from "./src/attempts.ts";
export type { LogbookHooks } from "./src/job.ts";
import { estimateOpenTokens, estimateRetainedTokens, hasCompressibleGain, noteRequest, planCompaction, registryCaller, replayCaller, runCompaction, summaryModel, tokensFrom, type CallModel, type CompactOutcome, type CompactPlan } from "./src/compact.ts";
import { loadConfig, type BudgetConfig } from "./src/config.ts";
import { estimateTextTokens } from "./src/history.ts";
import { openPanel } from "./src/panel.ts";
import { createRecallIndex, fetchRange } from "./src/recall.ts";
import { registerLoopGuard } from "./src/loop-guard.ts";
import { canDeferCatchUp, latestState, type BudgetDetails, type ReplayRejectReason } from "./src/state.ts";
export { CAPTURE_REJECT_REASONS, REPLAY_REJECT_REASONS, type CaptureRejectReason, type ReplayRejectReason } from "./src/request-snapshot.ts";
import { captureRequests } from "./src/request-snapshot.ts";
import { buildView, OPENING_ASSISTANT, OPENING_USER } from "./src/view.ts";
import { windowPolicy } from "./src/window-budget.ts";

const TAG = "[context-logbook]";
const STATUS_KEY = "context-logbook";
const FOREGROUND_COOLDOWN_MS = 60_000;
const MAX_FOREGROUND_COOLDOWN_MS = 600_000;

/** A computed compaction, not yet written to the session. */
interface Ready {
  source: Source;
  budget: NoteJob;
  plan: CompactPlan;
  out: CompactOutcome;
  /** First #n covered (a catch-up round's plan starts later). */
  from: number;
  ms: number;
  rounds: number;
  background: boolean;
}

// A job sees the whole original prefix, including the tail used to write its
// task card. Entry IDs alone cannot detect an edit in place or across forks.
interface Source {
  session: string;
  generation: number;
  length: number;
  digest: string;
}

const digest = (branch: SessionEntry[]) => createHash("sha256").update(JSON.stringify(branch)).digest("hex");

function failureLabel(reason: ReturnType<typeof publicFailureReason>): string {
  if (reason === "format") return "(format): invalid note sections or source numbers";
  if (reason === "model-unavailable") return "(model-unavailable): choose a summary model in /ctx-settings";
  if (reason === "unchanged-cut") return "(unchanged-cut): automatic retry skipped; run /compact to try again";
  return `(${reason})`;
}

function status(ctx: ExtensionContext, phase: "background" | "foreground" | "handoff",
  reason: "done" | "host" | ReturnType<typeof publicFailureReason>, ms: number, rounds = 0, replayReject?: ReplayRejectReason) {
  if (!ctx.hasUI && process.env.PI_CONTEXT_LOGBOOK_STATUS === "1") {
    console.error(TAG, JSON.stringify({ phase, reason, ms, rounds, ...(replayReject && { replayReject }) }));
  }
}

export default function (pi: ExtensionAPI, hooks?: LogbookHooks, monotonicNow: () => number = () => performance.now()) {
  const activity = new RecallActivity();
  const recallIndex = createRecallIndex();
  let cfg: BudgetConfig = loadConfig().config;
  const windows = windowPolicy(() => pi.getSettings?.());
  const windowBudget = (ctx: ExtensionContext) => windows.budget(cfg, ctx.model, ctx.cwd);
  // The loop guard is part of this extension: it runs only while compaction is on.
  const loopGuardOn = (c: BudgetConfig) => c.compaction && c.loopGuard;
  const resetLoopGuard = registerLoopGuard(pi, () => loopGuardOn(cfg));
  let generation = 0;
  let foreground: AbortController | undefined;
  let compacting: symbol | undefined;
  // Retain only one opaque key, not a branch or the model response. An
  // explicit new /compact instruction supersedes an automatic request.
  let lastAttempt: string | undefined;
  // Overflow forbids replay and background reuse. A normal attempt at the same
  // cut is not an overflow attempt; a repeated identical overflow still is.
  let lastOverflow: string | undefined;
  const sourceOf = (ctx: ExtensionContext, branch: SessionEntry[]): Source => ({
    session: ctx.sessionManager.getSessionId(), generation, length: branch.length, digest: digest(branch),
  });
  const valid = (ctx: ExtensionContext, source: Source, exact = false) => {
    if (generation !== source.generation || ctx.sessionManager.getSessionId() !== source.session) return false;
    const live = ctx.sessionManager.getBranch();
    if (exact && live.length !== source.length) return false;
    if (live.slice(source.length).some(e => e.type === "compaction" || e.type === "branch_summary")) return false;
    return live.length >= source.length && digest(live.slice(0, source.length)) === source.digest;
  };
  const keyOf = (source: Source, plan: CompactPlan) => JSON.stringify([source.session, source.generation, source.digest, plan.firstKeptEntryId]);
  // Pi checks images.blockImages during conversion, even mid-session.
  const imagePolicy = () => {
    try { return (pi as ExtensionAPI & { getSettings?: () => { images?: { blockImages?: unknown } } }).getSettings?.()?.images?.blockImages; }
    catch { return undefined; } // Unknown host policy stays conservative.
  };
  const requests = captureRequests(
    () => [pi.getThinkingLevel?.(), pi.getActiveTools?.(), hooks?.requestKey?.()],
    imagePolicy,
  );

  const details = (ctx: ExtensionContext): BudgetDetails | undefined => latestState(ctx.sessionManager.getBranch())?.details;

  const showStatus = (ctx: ExtensionContext, d = details(ctx)) => {
    if (!ctx.hasUI) return;
    if (!cfg.compaction) return ctx.ui.setStatus(STATUS_KEY, "compaction off");
    if (job) return ctx.ui.setStatus(STATUS_KEY, "compacting in the background…");
    if (!d) return ctx.ui.setStatus(STATUS_KEY, undefined);
    const tokens = d.segments.reduce((n, s) => n + estimateTextTokens(s.text), 0) + estimateTextTokens(d.card);
    ctx.ui.setStatus(STATUS_KEY, `notes ${d.segments.length} seg ~${Math.round(tokens / 100) / 10}K`);
  };

  const reload = (ctx?: ExtensionContext) => {
    const loaded = loadConfig();
    cfg = loaded.config;
    if (ctx?.hasUI && loaded.warnings.length) ctx.ui.notify(`${TAG} config: ${loaded.warnings.join("; ")}`, "warning");
  };

  // Opening a session: provider usage may describe a much smaller context than
  // what will be sent (e.g. a session folded by another extension that is now
  // off), so measure the branch once and compact before the first request.
  let checkOnFirstInput = false;
  // Unlike source receipts, a queued first input must survive its own
  // session_compact event, but never a tree switch, restart or shutdown.
  let inputEpoch = 0;

  // Idle compaction timer (opt-in): compact before the prompt cache expires.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  pi.on("session_start", async (_e, ctx) => {
    inputEpoch++;
    invalidate();
    preparing = false;
    reload(ctx);
    windows.reset();
    showStatus(ctx);
    checkOnFirstInput = true;
    recallIndex.clear();
    activity.reset(ctx.sessionManager.getBranch());
    requests.start(ctx);
  });
  pi.on("session_shutdown", async () => {
    inputEpoch++;
    recallIndex.clear();
    activity.reset();
    requests.close();
    invalidate();
  });
  pi.on("agent_start", async () => {
    clearIdle();
    preparing = false;
  });
  pi.on("before_provider_request", async () => { if (!noteRequest.getStore()) clearIdle(); });

  // Outbound view: summary as separate parts; drop closed-turn thinking.
  pi.on("context", async (event, ctx) => {
    if (!cfg.compaction) return;
    const view = buildView(event.messages, ctx.sessionManager.getBranch(), cfg.thinking);
    return view ? { messages: view.messages } : undefined;
  });

  pi.on("context_with_system", async (_event, ctx) => {
    if (!cfg.compaction) return;
    const segments = details(ctx)?.segments;
    const anchor = cfg.cacheAnchor && /claude/i.test(ctx.model?.id ?? "") ? segments?.at(-1)?.id : undefined;
    requests.mark(ctx, anchor);
  });

  pi.on("before_provider_request", async (event, ctx) => {
    const note = noteRequest.getStore();
    if (note) return note.anchor === undefined ? undefined : applyAnchor(event.payload, note.anchor).payload;
    if (!cfg.compaction || !cfg.cacheAnchor || !/claude/i.test(ctx.model?.id ?? "")) return;
    const d = details(ctx);
    const last = d?.segments[d.segments.length - 1];
    if (!last) return;
    return applyAnchor(event.payload, last.id).payload;
  });

  /** Summary-model caller (with optional /compact instructions) and the transcript budget. */
  const summaryCaller = (ctx: ExtensionContext, branch: SessionEntry[], plan: CompactPlan, source: Source, overflow = false, customInstructions?: string) => {
    const model = summaryModel(ctx, cfg.model);
    if (!model) throw new NoteSetupFailure("model-unavailable");
    const withInstructions = (base: CallModel): CallModel => {
      const send: CallModel = (system, user, max, sig) => {
        if (!valid(ctx, source)) throw new NotSent("stale");
        return base(system, !customInstructions?.trim() ? user :
          `${user}\n\n## Additional user instructions for this compaction\nFollow them when writing these notes. They are about this compaction only: do not record them as a user request, constraint, or to-do, unless they state one for the ongoing work itself.\n\n${customInstructions}`,
          max, sig);
      };
      send.sourceMap = base.sourceMap;
      Object.defineProperty(send, "replayReject", { get: () => base.replayReject });
      return send;
    };
    let replayReject: ReplayRejectReason | undefined;
    const replay = replayCaller(ctx, model, branch, requests.latest(), overflow, {
      captureReason: requests.rejectReason(),
      onReject: (reason, stage) => {
        replayReject = reason;
        try { hooks?.onReplayReject?.(reason, stage); } catch { /* observer isolation */ }
      },
    })?.(plan);
    // The transcript is rendered to fit this budget (long tool outputs shortened first).
    return { call: withInstructions(registryCaller(ctx, model, cfg.model, cfg.modelThinking)), reuse: replay && withInstructions(replay),
      replayReject,
      inputBudget: Math.min(400_000, Math.floor((model.contextWindow || 128_000) * 0.6)) };
  };

  /** Plan and write a compaction now. Throws with a readable message.
   *  `urgent` (overflow / mid-run): if the kept recent part leaves nothing to
   *  summarize, keep less; recover incomplete answers inside the same budget. */
  const compactNow = async (ctx: ExtensionContext, branch: SessionEntry[], urgent: boolean, signal?: AbortSignal, customInstructions?: string, overflow = false, explicitRetry = false): Promise<Ready> => {
    const plan = planCompaction(branch, cfg.keepRecentTokens) ?? (urgent ? planCompaction(branch, 2_000) : undefined);
    if (!plan) throw new NoteSetupFailure("no-older-history");
    const source = sourceOf(ctx, branch);
    const key = keyOf(source, plan);
    if (!explicitRetry && !customInstructions && key === (overflow ? lastOverflow : lastAttempt)) throw new NoteSetupFailure("unchanged-cut");
    const { call, inputBudget, reuse, replayReject } = summaryCaller(ctx, branch, plan, source, overflow, customInstructions);
    lastAttempt = key;
    if (overflow) lastOverflow = key;
    const started = Date.now();
    const budget = new NoteJob(cfg, hooks);
    const out = await runCompaction(plan, cfg, call, inputBudget, signal, reuse, budget, "segment", urgent, replayReject);
    return { source, budget, plan, out, from: plan.from, ms: Date.now() - started, rounds: 1, background: false };
  };

  // Only a failed optional round needs this conservative placement check. Keep
  // every original from the first cut; include the current prompt and tools.
  const retainedFits = (ctx: ExtensionContext, r: Ready) => {
    try {
      const live = ctx.sessionManager.getBranch();
      const active = new Set(pi.getActiveTools?.() ?? []);
      const tools = pi.getAllTools?.().filter(t => active.has(t.name)).map(({ name, description, parameters }) =>
        ({ name, description, parameters }));
      // Count the actual opening and allow for message/provider framing; the
      // 1024-token packing margin matches the side-request fit check.
      const fixed = estimateTextTokens(ctx.getSystemPrompt?.() ?? "") + estimateTextTokens(tools?.length ? JSON.stringify(tools) : "") +
        estimateTextTokens(OPENING_USER) + estimateTextTokens(OPENING_ASSISTANT) + 1024;
      const kept = estimateRetainedTokens(live, r.plan.firstKeptEntryId);
      return kept !== undefined && kept + fixed + estimateTextTokens(r.out.summary) < windowBudget(ctx).hostUsableWindow;
    } catch { return false; } // Unknown fit must not install a fallback.
  };

  /** One more round over the messages added after `r`'s cut while it was computed,
   *  if they outgrew keepRecentTokens + carryTokens; keeps the verbatim tail small. */
  const catchUp = async (ctx: ExtensionContext, branch: SessionEntry[], r: Ready, signal?: AbortSignal): Promise<Ready> => {
    // Catch-up is optional; do not discard a valid cut just because an
    // optional merge used the remaining time or attempts. The caller still
    // validates the cut and keeps every newer original message visible.
    if (r.budget.attempts.length >= r.budget.limit || !r.budget.hasRetryTime() ||
        r.rounds > 1 || r.out.details.catchUpDeferred || tokensFrom(branch, r.plan.firstKeptEntryId) <= cfg.keepRecentTokens + cfg.carryTokens) return r;
    const plan = planCompaction(branch, cfg.keepRecentTokens, { firstKeptEntryId: r.plan.firstKeptEntryId, details: r.out.details });
    if (!plan) return r;
    const source = sourceOf(ctx, branch);
    lastAttempt = keyOf(source, plan);
    const started = Date.now();
    let out: CompactOutcome;
    try {
      const { call, inputBudget, reuse, replayReject } = summaryCaller(ctx, branch, plan, source);
      out = await runCompaction(plan, cfg, call, inputBudget, signal, reuse, r.budget, "catchup", false, replayReject);
    } catch (error) {
      const reason = error instanceof NoteFailure && error.providerStopped ? "provider-aborted" : publicFailureReason(error);
      if (signal?.aborted) throw new NoteFailure("aborted");
      if (!valid(ctx, source) || !valid(ctx, r.source)) throw new NoteFailure("stale");
      if (!canDeferCatchUp(reason)) throw error;
      if (!retainedFits(ctx, r)) throw new NoteFailure("window");
      // Content and cut stay exactly as first validated, but accounting now
      // includes *every* SDK call, including unsuccessful refinement attempts.
      const { usage, noteUsage, notesCacheRead, notesBreakdown } = summarize(r.budget.attempts, r.budget.sdkAttempts);
      const details: BudgetDetails = { ...r.out.details, notesCacheRead, notesBreakdown,
        usageSource: usage ? "sdk_normalized" : undefined, catchUpDeferred: reason };
      return { ...r, ms: r.ms + Date.now() - started, out: { ...r.out, usage, noteUsage, details } };
    }
    if (r.out.details.notesPath !== out.details.notesPath) out.details.notesPath = "mixed";
    if (!out.details.replayReject && r.out.details.replayReject && out.details.notesPath !== "main-cache") {
      out.details.replayReject = r.out.details.replayReject;
    }
    return {
      ...r,
      source,
      plan,
      out: { ...out, merged: r.out.merged || out.merged },
      ms: r.ms + Date.now() - started,
      rounds: r.rounds + 1,
    };
  };

  const notesLabel = (d: BudgetDetails) => {
    const base = d.notesBreakdown
      ? `${d.notesPath ?? "unknown path"} · known-input cache read ${d.notesCacheRead === undefined ? "unknown" : d.notesCacheRead + "%"} · ${d.notesBreakdown}`
      : `${d.notesPath ?? "unknown path"} · cache read ${d.notesCacheRead === undefined ? "unknown" : `${d.notesCacheRead}%`}`;
    const path = d.replayReject && d.notesPath !== "main-cache" ? `${base} · replay skipped (${d.replayReject})` : base;
    return d.catchUpDeferred ? `${path} · catch-up deferred (${d.catchUpDeferred}); original tail kept` : path;
  };

  const notifyDone = (ctx: ExtensionContext, r: Ready) => {
    const d = r.out.details;
    if (!ctx.hasUI) return status(ctx, r.background ? "background" : "foreground", "done", r.ms, r.rounds, d.notesPath !== "main-cache" ? d.replayReject : undefined);
    const segTokens = d.segments.reduce((n, s) => n + estimateTextTokens(s.text), 0);
    const how = r.background ? ` in the background${r.rounds > 1 ? ` (+${r.rounds - 1} catch-up round)` : ""}` : "";
    const hint = d.segments.some(s => s.to >= r.from && s.mixedOmission)
      ? "; a mixed-source item was omitted, use recall to check the original messages" : "";
    const deferred = d.mergeDeferred ? "; note consolidation deferred (" + d.mergeDeferred + ")" : "";
    ctx.ui.notify(`${TAG} compacted #${r.from}–#${r.plan.to}: notes ${d.segments.length} seg ~${segTokens} tokens, card ~${estimateTextTokens(d.card)}${r.out.merged ? " (merged)" : ""}, took ${Math.round(r.ms / 1000)}s${how}; ${notesLabel(d)}${hint}${deferred}`, "info");
  };

  // Background compaction: started once usage reaches the trigger, never blocks;
  // its result is switched in at the next safe point (turn_end during a run, or
  // ctx.compact() while idle, which session_before_compact answers at once).
  let job: { ctrl: AbortController; promise: Promise<void> } | undefined;
  let ready: Ready | undefined;
  let retryAfter = -Infinity;
  let foregroundRetryAfter = -Infinity;
  let foregroundFailures = 0;
  // A submitted prompt is in Pi's preflight (input hooks, auth) until agent_start;
  // isIdle() is still true then, but ctx.compact() would race the starting run.
  let preparing = false;

  const cancelBackground = () => {
    const old = job;
    job = undefined;
    ready = undefined;
    old?.ctrl.abort();
  };

  const invalidate = () => {
    generation++;
    clearIdle();
    retryAfter = -Infinity;
    preparing = false;
    foregroundRetryAfter = -Infinity;
    foregroundFailures = 0;
    lastAttempt = lastOverflow = undefined;
    const old = foreground;
    foreground = undefined;
    compacting = undefined;
    cancelBackground();
    old?.abort();
  };

  const needsFitCheck = (r: Ready) => Boolean(r.out.details.catchUpDeferred || r.out.details.mergeDeferred === "provider-aborted");

  const usableReady = (ctx: ExtensionContext): Ready | undefined => {
    // The main model or tail may change between background completion and handoff.
    if (ready && (!valid(ctx, ready.source) || (needsFitCheck(ready) && !retainedFits(ctx, ready)))) ready = undefined;
    return ready;
  };

  const takeReady = (ctx: ExtensionContext): Ready | undefined => {
    const r = usableReady(ctx);
    ready = undefined;
    return r;
  };

  /** Wait for a running background job; resolves early if `signal` aborts. */
  const waitJob = async (signal?: AbortSignal) => {
    const running = job?.promise;
    if (!running) return;
    await new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        signal?.removeEventListener("abort", done);
        resolve();
      };
      signal?.addEventListener("abort", done, { once: true });
      void running.then(done, done);
    });
  };

  const startBackground = (ctx: ExtensionContext, why: string, budget = windowBudget(ctx)) => {
    if (foreground || job || ready || monotonicNow() < retryAfter || monotonicNow() < foregroundRetryAfter) return;
    const branch = ctx.sessionManager.getBranch();
    const plan = planCompaction(branch, cfg.keepRecentTokens);
    if (!plan) return;
    const tokens = ctx.getContextUsage()?.tokens ?? 0;
    const nearWindow = tokens >= budget.nearWindow;
    if (!nearWindow && !hasCompressibleGain(plan, cfg.carryTokens)) return;
    const source = sourceOf(ctx, branch);
    const key = keyOf(source, plan);
    if (lastAttempt === key) return;
    const ctrl = new AbortController();
    const started = Date.now();
    // Publish the token *and* its promise before even synchronous model lookup.
    const self = { ctrl, promise: Promise.resolve() };
    job = self;
    self.promise = Promise.resolve().then(async () => {
      try {
        if (ctrl.signal.aborted || !valid(ctx, source)) return;
        const { call, inputBudget, reuse, replayReject } = summaryCaller(ctx, branch, plan, source);
        lastAttempt = key;
        const budget = new NoteJob(cfg, hooks);
        const out = await runCompaction(plan, cfg, call, inputBudget, ctrl.signal, reuse, budget, "segment", false, replayReject);
        if (ctrl.signal.aborted) return;
        let r: Ready = { source, budget, plan, out, from: plan.from, ms: Date.now() - started, rounds: 1, background: true };
        if (!valid(ctx, source)) return;
        const now = ctx.sessionManager.getBranch();
        r = await catchUp(ctx, now, r, ctrl.signal);
        if (ctrl.signal.aborted || !valid(ctx, r.source)) return;
        ready = r;
      } catch (e) {
        if (ctrl.signal.aborted || !valid(ctx, source)) return;
        retryAfter = monotonicNow() + 60_000;
        const reason = publicFailureReason(e);
        status(ctx, "background", reason, Date.now() - started);
        if (ctx.hasUI) ctx.ui.notify(`${TAG} background compaction failed ${failureLabel(reason)}; automatic retry on new material in a minute at the earliest`, "warning");
      } finally {
        if (job === self) {
          job = undefined;
          showStatus(ctx);
        }
      }
      // Idle now: switch it in. Never call ctx.compact() during a run: it aborts the run.
      if (!foreground && !compacting && !preparing && ctx.isIdle() && usableReady(ctx)) void startCompaction(ctx, "background result ready");
    });
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `compacting in the background (${why})…`);
  };

  const compactionEntry = (r: Ready) => ({
    type: "compaction" as const,
    summary: r.out.summary,
    firstKeptEntryId: r.plan.firstKeptEntryId,
    details: r.out.details,
    usage: r.out.usage,
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!cfg.compaction) return;
    if (foreground || event.signal?.aborted) return { cancel: true };
    const overflow = event.reason === "overflow";
    const custom = event.customInstructions?.trim();
    const source = sourceOf(ctx, event.branchEntries);
    const ctrl = new AbortController();
    foreground = ctrl;
    const signal = event.signal ? AbortSignal.any([ctrl.signal, event.signal]) : ctrl.signal;
    const started = Date.now();
    const stale = () => signal.aborted || !valid(ctx, source, true);
    try {
      if (stale()) return { cancel: true };
      let r: Ready | undefined;
      if (!custom && !overflow) {
        if (job) await waitJob(signal);
        if (stale()) {
          if (foreground === ctrl) cancelBackground();
          return { cancel: true };
        }
        r = takeReady(ctx);
        if (r) r = await catchUp(ctx, event.branchEntries, r, signal);
      }
      if (!r) {
        cancelBackground();
        // Pi also calls our automatic ctx.compact() handoffs "manual". Only a
        // fresh external request grants a new attempt budget at the identical cut.
        const explicitRetry = event.reason === "manual" && !compacting;
        r = await compactNow(ctx, event.branchEntries, overflow, signal, custom, overflow, explicitRetry);
      }
      if (stale()) return { cancel: true };
      if (needsFitCheck(r) && !retainedFits(ctx, r)) throw new NoteFailure("window");
      notifyDone(ctx, r);
      const { type: _type, ...compaction } = compactionEntry(r);
      if (stale()) return { cancel: true };
      return { compaction: { ...compaction, tokensBefore: event.preparation.tokensBefore } };
    } catch (e) {
      if (stale()) return { cancel: true };
      if (e instanceof NoteFailure && e.kind === "aborted") {
        // A provider can stop its own stream without Pi/the user aborting the hook.
        status(ctx, "foreground", "aborted", Date.now() - started);
        if (ctx.hasUI) ctx.ui.notify(`${TAG} compaction failed (aborted): summary request stopped before completion; retry /compact`, "error");
        return { cancel: true };
      }
      // Only a live overflow may fall back to Pi's own compaction.
      const reason = publicFailureReason(e);
      status(ctx, "foreground", reason, Date.now() - started);
      if (ctx.hasUI) ctx.ui.notify(`${TAG} compaction failed ${failureLabel(reason)}${overflow ? "; falling back to Pi's default compaction by the main model this time" : ""}`, "error");
      return overflow ? undefined : { cancel: true };
    } finally {
      if (foreground === ctrl) foreground = undefined;
    }
  });

  // During a run (Pi is never idle in a tool loop): switch in a ready background
  // result at the end of a step, start one at the trigger, and at hardTokens
  // (≤ 75% of the main window) wait for it or compact now as a backstop.
  // A compaction entry from a turn_end boundary is applied without aborting the run.
  pi.on("turn_end", async (event, ctx) => {
    if (!cfg.compaction || compacting || foreground || ctx.signal?.aborted || event.outcome !== "completed") return;
    const tokens = ctx.getContextUsage()?.tokens;
    const budget = windowBudget(ctx);
    const { hard, trigger } = budget;
    let r = takeReady(ctx);
    if (!r && tokens != null && tokens >= hard) {
      // Distinct cuts can arrive each turn; exact-plan deduplication alone cannot
      // bound repeated foreground failures. Native overflow and explicit manual
      // compaction remain independent of this finite automatic cooldown.
      if (monotonicNow() < foregroundRetryAfter) return;
      const ctrl = new AbortController();
      foreground = ctrl;
      const signal = ctx.signal ? AbortSignal.any([ctrl.signal, ctx.signal]) : ctrl.signal;
      const started = Date.now();
      try {
        if (job) {
          if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `waiting for background compaction (${k(tokens)} ≥ ${k(hard)})…`);
          await waitJob(signal);
          if (signal.aborted) {
            if (foreground === ctrl) cancelBackground();
            return;
          }
          r = takeReady(ctx);
        }
        if (!r) {
          const branch = ctx.sessionManager.getBranch();
          const nearWindow = tokens >= budget.nearWindow;
          const candidate = planCompaction(branch, cfg.keepRecentTokens) ?? planCompaction(branch, 2_000);
          if (!candidate || (!nearWindow && !hasCompressibleGain(candidate, cfg.carryTokens))) return;
          if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `compacting (mid-run ${k(tokens)} ≥ ${k(hard)})…`);
          r = await compactNow(ctx, branch, true, signal);
        }
        if (signal.aborted || !valid(ctx, r.source)) return;
      } catch (e) {
        if (!signal.aborted) {
          const reason = publicFailureReason(e);
          if (e instanceof NoteFailure && reason !== "aborted" && reason !== "stale" && reason !== "unchanged-cut") {
            foregroundFailures++;
            foregroundRetryAfter = monotonicNow() + Math.min(MAX_FOREGROUND_COOLDOWN_MS, FOREGROUND_COOLDOWN_MS * (2 ** (foregroundFailures - 1)));
          }
          status(ctx, "foreground", reason, Date.now() - started);
          if (ctx.hasUI) ctx.ui.notify(`${TAG} mid-run compaction failed ${failureLabel(reason)}; the run continues`, "warning");
        }
        return; // Do not immediately run a second budget at triggerTokens.
      } finally {
        if (foreground === ctrl) {
          foreground = undefined;
          showStatus(ctx);
        }
      }
    }
    if (r) {
      if (needsFitCheck(r) && !retainedFits(ctx, r)) return;
      if (ctx.signal?.aborted || !valid(ctx, r.source)) return;
      notifyDone(ctx, r);
      showStatus(ctx, r.out.details); // the entry is not on the branch yet, and no session_compact follows
      foregroundRetryAfter = -Infinity;
      foregroundFailures = 0;
      return { entries: [...event.entries, compactionEntry(r)] };
    }
    if (tokens != null && tokens >= trigger) startBackground(ctx, `mid-run ${k(tokens)} ≥ ${k(trigger)}`, budget);
  });

  // A compaction from elsewhere (manual, Pi's own, another branch) makes a pending result stale.
  pi.on("session_compact", async (_e, ctx) => {
    recallIndex.clear();
    requests.clear();
    invalidate();
    showStatus(ctx);
  });
  pi.on("session_tree", async (_e, ctx) => {
    inputEpoch++;
    activity.reset(ctx.sessionManager.getBranch());
    recallIndex.clear();
    requests.clear();
    invalidate();
    showStatus(ctx);
  });

  /** Compact via Pi (manual-style). Resolves when done or failed. */
  const startCompaction = (ctx: ExtensionContext, why: string, customInstructions?: string): Promise<void> => new Promise((resolve) => {
    if (compacting || foreground) return resolve();
    const token = Symbol();
    compacting = token;
    const started = Date.now();
    const finish = (err?: Error) => {
      resolve();
      if (compacting !== token) return;
      compacting = undefined;
      showStatus(ctx);
      if (!err || /cancelled|Already compacted/.test(err.message)) return;
      status(ctx, "handoff", "host", Date.now() - started);
      const hint = /Nothing to compact/.test(err.message) ? "; the history since the last compaction is within Pi's own compaction.keepRecentTokens" : "";
      if (ctx.hasUI) ctx.ui.notify(`${TAG} compaction failed (host)${hint}`, "error");
    };
    try {
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `compacting (${why})…`);
      ctx.compact({
        ...(customInstructions ? { customInstructions } : {}),
        onComplete: () => finish(),
        onError: finish,
      });
    } catch {
      finish(new Error("compaction failed"));
    }
  });

  const k = (n: number) => `${Math.round(n / 1000)}K`;

  // Compact at idle once usage crosses the trigger; otherwise arm the idle timer.
  pi.on("agent_settled", async (event, ctx) => {
    clearIdle();
    preparing = false;
    if (!cfg.compaction || event.aborted || compacting || foreground) return;
    // A background result that finished during the run: switch it in now (instant).
    if (usableReady(ctx)) return void startCompaction(ctx, "background result ready");
    if (job) return;
    const tokens = ctx.getContextUsage()?.tokens;
    if (tokens == null) return;
    const budget = windowBudget(ctx);
    if (tokens >= budget.trigger) {
      startBackground(ctx, `${k(tokens)} ≥ ${k(budget.trigger)}`, budget);
      return;
    }
    if (!cfg.idleCompact || tokens < cfg.idleMinTokens || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
    const due = Date.now() + cfg.idleMinutes * 60_000;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      // Woke much later than planned (machine slept): the cache is likely gone already.
      if (Date.now() - due > 60_000 || !cfg.compaction || preparing || !ctx.isIdle()) return;
      const now = ctx.getContextUsage()?.tokens;
      if (now == null || now < cfg.idleMinTokens) return;
      void startCompaction(ctx, `idle ${cfg.idleMinutes} min, ${k(now)}`);
    }, cfg.idleMinutes * 60_000);
  });

  // First input after opening a session: compact first if the branch is already large.
  // ctx.compact() aborts whatever is in flight, including the prompt being submitted,
  // so swallow this message and resend it once compaction finishes. Print mode exits
  // as soon as prompt() returns, so it would never see the resent message: skip it.
  pi.on("input", async (event, ctx) => {
    if (event.streamingBehavior) return;
    clearIdle();
    preparing = true;
    if (!checkOnFirstInput) return;
    checkOnFirstInput = false;
    if (!cfg.compaction || compacting || foreground || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
    const tokens = estimateOpenTokens(ctx.sessionManager.getBranch(), imagePolicy());
    if (tokens < windowBudget(ctx).trigger) return;
    const content = event.images?.length ? [{ type: "text" as const, text: event.text }, ...event.images] : event.text;
    const epoch = inputEpoch;
    const session = ctx.sessionManager.getSessionId();
    void startCompaction(ctx, `history ~${k(tokens)} on session open`).then(() => {
      try {
        if (epoch !== inputEpoch) return;
        if (session !== ctx.sessionManager.getSessionId()) { preparing = false; return; }
        preparing = true;
        pi.sendUserMessage(content);
      } catch (e) {
        if (epoch === inputEpoch) preparing = false;
        if (ctx.hasUI) ctx.ui.notify(`${TAG} failed to resend your message; please send it again`, "error");
      }
    });
    return { action: "handled" as const };
  });

  pi.registerTool({
    name: "recall",
    label: "Recall",
    description:
      "Retrieve original messages of this session that were compacted away. #n in the summary is a message number. Use query to search by keywords (returns numbers and snippets); use from/to to fetch the original text of #from–#to. Fetch the smallest range you need; query first if unsure of the numbers. Long messages are cut to head and tail unless full is true. Use only when the summary lacks a detail you need (exact wording, specific output, code, error messages).",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Space-separated keywords." })),
      from: Type.Optional(Type.Integer({ minimum: 1, description: "First message number #n." })),
      to: Type.Optional(Type.Integer({ minimum: 1, description: "Last message number (inclusive). Defaults to from." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "Max search results. Default 8." })),
      full: Type.Optional(Type.Boolean({ description: "With from/to: do not cut long messages." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const branch = ctx.sessionManager.getBranch();
      let text: string;
      activity.total++;
      if (params.from !== undefined) {
        activity.ranges++;
        const cut = activity.cut(branch);
        let hit = false;
        text = fetchRange(branch, params.from, params.to ?? params.from, ctx.sessionManager.getSessionId(), params.full === true,
          cut && (n => { if (n >= cut.from && n <= cut.to) hit = true; }));
        if (hit) activity.hits++;
      } else if (params.query?.trim()) {
        activity.queries++;
        text = recallIndex.search(branch, params.query, params.limit ?? 8, ctx.sessionManager.getSessionId());
      } else text = "Provide query, or from (optionally with to).";
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerCommand("ctx-status", {
    description: "Show compaction notes and context budget",
    handler: async (_args, ctx) => {
      const d = details(ctx);
      const usage = ctx.getContextUsage();
      const main = cfg.model === "main" ? summaryModel(ctx, "main") : undefined;
      const modelLabel = (cfg.model !== "main" ? cfg.model : `main (${main ? `${main.provider}/${main.id}` : "none yet"})`) +
        (cfg.modelThinking === "default" ? "" : ` (thinking: ${cfg.modelThinking})`);
      const budget = windowBudget(ctx);
      const narrowed = budget.trigger !== cfg.triggerTokens || budget.hard !== cfg.hardTokens;
      const exceptional = budget.hostReserve !== budget.reserve
        ? `; Pi reserve ${budget.hostReserve} leaves no schedulable window, local reserve ${budget.reserve}` : "";
      const adjustment = narrowed ? ` (narrowed from ${cfg.triggerTokens}/${cfg.hardTokens}; usable ${budget.usableWindow}, reserve ${budget.reserve}${exceptional})` : exceptional;
      const lines = [
        `compaction: ${cfg.compaction ? "on" : "off"} · loop guard: ${loopGuardOn(cfg) ? "on" : "off"} · trigger ${budget.trigger} · hard ${budget.hard}${adjustment} · keep recent ${cfg.keepRecentTokens} · model ${modelLabel} · thinking ${cfg.thinking}`,
        `current context: ${usage?.tokens ?? "unknown"} tokens`,
      ];
      lines.push(...activity.lines(ctx.sessionManager.getBranch()));
      if (d) {
        for (const s of d.segments) lines.push(`  segment ${s.id} #${s.from}–#${s.to}${s.merged ? " (merged)" : ""} ~${estimateTextTokens(s.text)} tokens`);
        lines.push(`  task card ~${estimateTextTokens(d.card)} tokens`);
        if (d.notesPath) lines.push(`  last note call: ${notesLabel(d)}`);
      } else lines.push("  no notes from this extension yet");
      return ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("ctx-settings", {
    description: "Open compaction settings",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      await openPanel(ctx, (next) => {
        if (loopGuardOn(next) !== loopGuardOn(cfg)) resetLoopGuard();
        invalidate();
        requests.clear();
        cfg = next;
        showStatus(ctx);
      });
    },
  });
}
