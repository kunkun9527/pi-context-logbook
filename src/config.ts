import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MAX_SETTINGS_BYTES, readBoundedJson, retryWinBusy } from "./json-file.ts";

export type ThinkingMode = "compaction" | "turn" | "keep";
export const THINKING_MODES: readonly ThinkingMode[] = ["compaction", "turn", "keep"];
export type ModelThinkingLevel = "default" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const MODEL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "default", "off", "minimal", "low", "medium", "high", "xhigh", "max",
];

export interface BudgetConfig {
  /** Compaction: everything except the loop guard (the recall tool stays available for existing notes). */
  compaction: boolean;
  /** Break loops of identical tool calls (src/loop-guard.ts). */
  loopGuard: boolean;
  /** Compact at idle once context usage reaches this many tokens. */
  triggerTokens: number;
  /** Compact during a run (between tool steps) once usage reaches this; also capped by the main model's window and Pi's reserve (min of 75% of window and 7/8 of usable window). */
  hardTokens: number;
  /** Compact after idleMinutes without activity (before the prompt cache expires). */
  idleCompact: boolean;
  idleMinutes: number;
  /** Idle compaction only when usage is at least this. */
  idleMinTokens: number;
  /** Recent original history kept verbatim after a compaction. */
  keepRecentTokens: number;
  /** A background compaction that finishes with more than keepRecentTokens + this of messages after its cut
   *  summarizes them in one more round before it is applied, so the kept tail stays small. */
  carryTokens: number;
  /** Target ceiling for one summary segment. */
  segmentTokens: number;
  /** Target ceiling for the task card. */
  cardTokens: number;
  /** Merge all segments into one once their total exceeds this. */
  mergeAtTokens: number;
  /** Target length of the merged segment. */
  mergeTargetTokens: number;
  /** Shared by every model invocation in a logical job, including fallback and catch-up. */
  maxAttempts: number;
  jobTimeoutMs: number;
  /** Minimum time left to retry a failed dispatch; zero preserves compatibility. */
  minRetryRemainingMs?: number;
  transportRetries: number;
  /** Summary model: "main" (the session's main model) or "provider/id". */
  model: string;
  /** Thinking level for standalone summary calls (separate model, transcript fallback, merge). */
  modelThinking: ModelThinkingLevel;
  thinking: ThinkingMode;
  /** Cache breakpoint on the last summary segment (Claude). */
  cacheAnchor: boolean;
}

export const DEFAULT_CONFIG: Readonly<BudgetConfig> = Object.freeze({
  compaction: true,
  loopGuard: true,
  triggerTokens: 200_000,
  hardTokens: 500_000,
  idleCompact: false,
  idleMinutes: 29,
  idleMinTokens: 60_000,
  keepRecentTokens: 5_000,
  carryTokens: 4_000,
  segmentTokens: 3_000,
  cardTokens: 1_500,
  mergeAtTokens: 15_000,
  mergeTargetTokens: 6_000,
  maxAttempts: 8,
  jobTimeoutMs: 180_000,
  minRetryRemainingMs: 0,
  transportRetries: 1,
  model: "main",
  modelThinking: "default",
  thinking: "compaction",
  cacheAnchor: true,
});

/** Valid range per numeric field (inclusive). */
export const NUMBER_RANGES: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  maxAttempts: [1, 64],
  jobTimeoutMs: [100, 1_800_000],
  minRetryRemainingMs: [0, 1_800_000],
  transportRetries: [0, 3],
  triggerTokens: [20_000, 2_000_000],
  hardTokens: [20_000, 2_000_000],
  idleMinutes: [1, 240],
  idleMinTokens: [10_000, 2_000_000],
  keepRecentTokens: [2_000, 200_000],
  carryTokens: [1_000, 100_000],
  segmentTokens: [500, 20_000],
  cardTokens: [300, 8_000],
  mergeAtTokens: [2_000, 100_000],
  mergeTargetTokens: [1_000, 50_000],
});

export function configPath(): string {
  return join(getAgentDir(), "context-logbook.json");
}

export interface ParsedConfig {
  config: BudgetConfig;
  warnings: string[];
}

/** Merge a raw JSON value over the defaults; invalid fields fall back to the default with a warning. */
export function parseConfig(raw: unknown): ParsedConfig {
  const config: BudgetConfig = { ...DEFAULT_CONFIG };
  const warnings: string[] = [];
  if (raw === undefined || raw === null) return { config, warnings };
  if (typeof raw !== "object" || Array.isArray(raw)) return { config, warnings: ["config is not a JSON object; using defaults"] };
  const r = raw as Record<string, unknown>;
  for (const [key, value] of Object.entries(r)) {
    if (!(key in DEFAULT_CONFIG)) {
      warnings.push(`unknown field "${key}" ignored`);
      continue;
    }
    const range = NUMBER_RANGES[key];
    if (range) {
      if (typeof value === "number" && Number.isFinite(value) && value >= range[0] && value <= range[1]) {
        (config as unknown as Record<string, unknown>)[key] = Math.round(value);
      } else warnings.push(`"${key}" must be a number in ${range[0]}..${range[1]}; using ${(DEFAULT_CONFIG as unknown as Record<string, unknown>)[key]}`);
    } else if (key === "compaction" || key === "loopGuard" || key === "cacheAnchor" || key === "idleCompact") {
      if (typeof value === "boolean") config[key] = value;
      else warnings.push(`"${key}" must be true or false`);
    } else if (key === "model") {
      const ref = typeof value === "string" ? value.trim() : "";
      const slash = ref.indexOf("/");
      if (ref === "main" || (slash > 0 && ref.slice(0, slash).trim() && ref.slice(slash + 1).trim() && !ref.endsWith("/"))) config.model = ref;
      else warnings.push(`"model" must be "main" or "provider/id"`);
    } else if (key === "modelThinking") {
      if (MODEL_THINKING_LEVELS.includes(value as ModelThinkingLevel)) config.modelThinking = value as ModelThinkingLevel;
      else warnings.push(`"modelThinking" must be one of ${MODEL_THINKING_LEVELS.join(", ")}`);
    } else if (key === "thinking") {
      if (THINKING_MODES.includes(value as ThinkingMode)) config.thinking = value as ThinkingMode;
      else warnings.push(`"thinking" must be one of ${THINKING_MODES.join(", ")}`);
    }
  }
  if (config.mergeTargetTokens >= config.mergeAtTokens) {
    warnings.push("mergeTargetTokens must be below mergeAtTokens; using defaults for both");
    config.mergeAtTokens = DEFAULT_CONFIG.mergeAtTokens;
    config.mergeTargetTokens = DEFAULT_CONFIG.mergeTargetTokens;
  }
  if (config.hardTokens < config.triggerTokens) {
    warnings.push("hardTokens must not be below triggerTokens; using triggerTokens");
    config.hardTokens = config.triggerTokens;
  }
  return { config, warnings };
}

export function loadConfig(path = configPath()): ParsedConfig {
  try {
    return parseConfig(readBoundedJson(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return parseConfig(undefined);
    const reason = e instanceof SyntaxError ? "invalid JSON" : (e as Error).message;
    return { config: { ...DEFAULT_CONFIG }, warnings: [`${path}: ${reason}; using defaults`] };
  }
}

function readRaw(path: string): Record<string, unknown> {
  try {
    const parsed = readBoundedJson(path);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    throw new Error("settings are not a JSON object; repair or explicitly reset the file before saving");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    // Defaults are safe for reading, but saving them would destroy recoverable bytes.
    if (e instanceof SyntaxError) throw new Error("invalid settings JSON; repair or explicitly reset the file before saving");
    throw e;
  }
}

/** Warnings that writing this field would add (e.g. a cross-field conflict); empty when it is safe to save. */
export function fieldWarnings(key: keyof BudgetConfig, value: unknown, path = configPath()): string[] {
  const current = readRaw(path);
  const before = new Set(parseConfig(current).warnings);
  return parseConfig({ ...current, [key]: value }).warnings.filter((w) => !before.has(w));
}

/** Write one field into the config file, keeping the other fields as they are. */
export function saveConfigField(key: keyof BudgetConfig, value: unknown, path = configPath()): void {
  const current = readRaw(path);
  current[key] = value;
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify(current, null, 2) + "\n";
  if (Buffer.byteLength(text) > MAX_SETTINGS_BYTES) throw new Error("settings file exceeds 1 MiB");
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, text, "utf8");
    } finally {
      closeSync(fd); // release the handle before replacing on Windows
    }
    retryWinBusy(() => renameSync(tmp, path));
    published = true;
  } finally {
    // Remove only a temp file whose exclusive create succeeded.
    if (!published) try { unlinkSync(tmp); } catch { /* best effort */ }
  }
}
