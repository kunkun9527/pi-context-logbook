// One job spans replay, transcript fallback, emergency recovery, chunks, merges
// and catch-up. No nested caller owns another retry budget.
import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { makeAttempt, type Attempt, type AttemptUsage, type Failure } from "./attempts.ts";
import type { FormatIssue } from "./sections.ts";
import type { BudgetConfig } from "./config.ts";
import type { ReplayRejectReason } from "./request-snapshot.ts";

export interface LogbookHooks {
  /** One terminal event per SDK invocation; never contains prompts or provider errors. */
  onAttempt?: (event: Attempt, signal: AbortSignal, sdkUsage?: AttemptUsage | null) => void | Promise<void>;
  /** Replace SDK-normalized counts with observed fields before aggregating. */
  observeUsage?: (usage: ModelCall["usage"], signal: AbortSignal) => AttemptUsage | undefined;
  /** Correlation only. A rejected plan never reaches the SDK or emits a terminal event. */
  onAttemptStart?: (id: string, signal: AbortSignal, started_ms: number, phase: Attempt["phase"],
    previous: readonly Attempt[]) => void;
  /** Body-free diagnostic enum emitted when replay cannot be used. */
  onReplayReject?: (reason: ReplayRejectReason, stage: "capture" | "prepare" | "send") => void;
  /** Optional host-scoped replay identity key (e.g. role or active feature toggles). */
  requestKey?: () => unknown;
}

export interface ModelCall {
  text: string;
  usage?: AssistantMessage["usage"];
  invalid?: boolean;
  failure?: Failure;
}

export class NoteFailure extends Error {
  readonly kind: Failure;
  readonly providerStopped: boolean;
  constructor(kind: Failure, providerStopped = false) {
    super(`summary segment/merge failed: ${kind}`);
    this.kind = kind;
    this.providerStopped = providerStopped;
  }
}

/** Setup can fail before there is a model attempt to account for. */
export class NoteSetupFailure extends Error {
  readonly kind: "model-unavailable" | "no-older-history" | "unchanged-cut";
  constructor(kind: NoteSetupFailure["kind"]) {
    super(kind);
    this.kind = kind;
  }
}

/** Only fixed categories, never exception text, may reach the host UI. */
export function publicFailureReason(error: unknown) {
  const kind = error instanceof NoteFailure || error instanceof NoteSetupFailure ? error.kind : undefined;
  switch (kind) {
    case "length": case "error": case "aborted": case "empty": case "format":
    case "tool": case "transient": case "window": case "deadline": case "budget":
    case "stale": case "model-unavailable": case "no-older-history": case "unchanged-cut":
      return kind;
    default:
      return "internal";
  }
}

/** A rejected plan is not a request: no attempt record or budget charge. */
export class NotSent extends NoteFailure {}

// The SDK can surface a dropped response stream only as an error message,
// with no HTTP status. Recognize known terminal markers, not every stream error.
const STREAM_ERROR_PREFIX = /^(?:Error Code (?:undefined|null|stream_error): (?:stream error: )?|stream error: )/i;
const PREMATURE_STREAM_END = [
  /^stream disconnected before completion(?:: stream closed before response\.completed)?[.!]?$/i,
  /^(?:WebSocket )?stream closed before response\.completed[.!]?$/i,
  /^OpenAI Responses stream ended before a terminal response event[.!]?$/i,
];

export function failureKind(err: unknown): Failure {
  if (err instanceof NoteFailure) return err.kind;
  const e = err as { name?: string; status?: number; code?: string; message?: string } | null;
  if (e?.name === "AbortError") return "aborted";
  // Classify locally; never put the provider's message or payload on an event.
  const reason = typeof err === "string" ? err : typeof e?.message === "string" ? e.message : "";
  const status = e?.status ?? 0;
  const transientStatus = [408, 429, 500, 502, 503, 504].includes(status);
  const windowError = /context[_ ]length[_ ]exceeded|context (window|limit)|prompt (is )?too long|too many input tokens/i.test(reason);
  if (status !== 0 && status !== 200) {
    if (transientStatus) return "transient";
    // A provider can report an oversized request as 400 or payload too large.
    return (status === 400 || status === 413) && windowError ? "window" : "error";
  }
  if (windowError) return "window";
  if (/^(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT)$/.test(e?.code ?? "") ||
      /\b(?:408|429|50[0234]|rate[_ ]limit(?:ed)?|timed out|temporarily unavailable|ECONNRESET|ETIMEDOUT)\b/i.test(reason)) return "transient";
  const message = reason.trim().replace(STREAM_ERROR_PREFIX, "");
  if (PREMATURE_STREAM_END.some(pattern => pattern.test(message))) return "transient";
  return "error";
}

export class NoteJob {
  readonly id = randomUUID();
  readonly attempts: Attempt[] = [];
  readonly sdkAttempts: Attempt[] = [];
  readonly deadline: number;
  readonly limit: number;
  private readonly prepare?: LogbookHooks["onAttemptStart"];
  private readonly observe?: LogbookHooks["onAttempt"];
  private readonly observeUsage?: LogbookHooks["observeUsage"];
  private transient: number;
  private corrected = false;
  private readonly minRetryRemainingMs: number;
  private recovered = false;

  constructor(cfg: BudgetConfig, hooks?: LogbookHooks) {
    this.deadline = Date.now() + cfg.jobTimeoutMs;
    this.limit = cfg.maxAttempts;
    this.minRetryRemainingMs = cfg.minRetryRemainingMs ?? 0;
    this.transient = cfg.transportRetries;
    this.prepare = hooks?.onAttemptStart;
    this.observe = hooks?.onAttempt;
    this.observeUsage = hooks?.observeUsage;
  }

  hasRetryTime(now = Date.now()): boolean {
    const remaining = this.deadline - now;
    return remaining > 0 && remaining >= this.minRetryRemainingMs;
  }

  /** Called by a parser before request() charges the in-flight attempt. */
  canCorrectAfterCurrent(): boolean {
    return !this.corrected && this.attempts.length + 1 < this.limit && this.hasRetryTime();
  }

  retry(kind: Failure, emergency: boolean): boolean {
    if (this.attempts.length >= this.limit || !this.hasRetryTime()) return false;
    if (kind === "format" && !this.corrected) return this.corrected = true;
    if (kind === "transient" && this.transient > 0) { this.transient--; return true; }
    if (emergency && !this.recovered && (kind === "length" || kind === "empty" || kind === "window")) return this.recovered = true;
    return false;
  }

  async request(phase: Attempt["phase"], transport: Attempt["transport"],
    invoke: (signal: AbortSignal) => Promise<ModelCall>,
    parse: (text: string, reject: (issue: FormatIssue) => void) => string[] | undefined, signal?: AbortSignal) {
    if (signal?.aborted) throw new NoteFailure("aborted");
    const started_ms = Date.now();
    if (started_ms >= this.deadline) throw new NoteFailure("deadline");
    if (this.attempts.length >= this.limit) throw new NoteFailure("budget");
    // Recheck at dispatch. Transcript packing can cross the floor after
    // a fallback was chosen. Propagate the actual failure, not a new attempt.
    const last = this.attempts.at(-1);
    if (last?.phase === phase && last.error_kind && !this.hasRetryTime(started_ms)) {
      throw new NoteFailure(last.error_kind);
    }
    const request_id = randomUUID();
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    // A background timeout must not keep Pi alive after the host has exited.
    const timer = setTimeout(stop, this.deadline - started_ms).unref();
    let interrupt: (() => void) | undefined;
    signal?.addEventListener("abort", stop, { once: true });
    let res: ModelCall | undefined;
    let parts: string[] | undefined;
    let kind: Failure | null = null;
    let formatIssue: FormatIssue | undefined;
    try {
      // Let a cooperative registry report final usage on abort; don't wait for
      // one which ignores the signal. In the latter case usage remains absent.
      const interrupted = new Promise<never>((_, reject) => {
        interrupt = () => { setImmediate(() => reject(new NoteFailure("aborted"))); };
        ctrl.signal.addEventListener("abort", interrupt, { once: true });
      });
      try { this.prepare?.(request_id, ctrl.signal, started_ms, phase, this.attempts.slice()); } catch { /* observer isolation */ }
      res = await Promise.race([invoke(ctrl.signal), interrupted]);
      if (res.failure) kind = res.failure;
      else if (res.invalid) kind = "tool";
      else if (!res.text?.trim()) kind = "empty";
      else if (!(parts = parse(res.text, issue => { formatIssue = issue; }))) kind = "format";
    } catch (e) {
      if (e instanceof NotSent) throw e;
      kind = failureKind(e);
      const usage = (e as { usage?: ModelCall["usage"] } | null)?.usage;
      if (!res && usage) res = { text: "", usage };
    } finally {
      clearTimeout(timer);
      if (interrupt) ctrl.signal.removeEventListener("abort", interrupt);
      signal?.removeEventListener("abort", stop);
    }
    const ended_ms = Date.now();
    if (signal?.aborted) kind = "aborted";
    else if (ctrl.signal.aborted || ended_ms >= this.deadline) kind = "deadline";
    const identity: Omit<Attempt, "usage" | "presence"> = {
      job_id: this.id, request_id, phase, transport, attempt: this.attempts.length + 1,
      started_ms, ended_ms, outcome: kind ? "error" : "ok", error_kind: kind,
      ...(kind === "format" && formatIssue ? { format_issue: formatIssue } : {}),
    };
    const sdk = res?.usage;
    const sdkRow = makeAttempt(identity, sdk);
    let row = sdkRow;
    if (this.observeUsage) {
      // An unavailable observation is unknown, never an SDK-zero sample.
      let observed: AttemptUsage | undefined;
      try { observed = this.observeUsage(sdk, ctrl.signal); } catch { /* observer isolation */ }
      row = makeAttempt(identity, observed);
    }
    this.sdkAttempts.push(sdkRow);
    this.attempts.push(row);
    try { void Promise.resolve(this.observe?.(row, ctrl.signal, sdkRow.usage)).catch(() => {}); } catch { /* observer isolation */ }
    if (kind) throw new NoteFailure(kind, kind === "aborted" && !signal?.aborted && !ctrl.signal.aborted);
    return parts!;
  }
}
