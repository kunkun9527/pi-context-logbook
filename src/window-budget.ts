import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { BudgetConfig } from "./config.ts";
import { readBoundedJson } from "./json-file.ts";

type Limits = Pick<BudgetConfig, "triggerTokens" | "hardTokens">;
type Model = { contextWindow: number; provider: string; id: string };
const DEFAULT_RESERVE = 16_384;
const record = (x: unknown): Record<string, unknown> | undefined =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : undefined;
const tokens = (x: unknown): number | undefined =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined;

function readCompaction(path: string) {
  try { return record(record(readBoundedJson(path))?.compaction); }
  catch { return undefined; }
}

/** Resolves only the reserve field. A project can override an ordinary field without
 * deleting a global per-model field (Pi deep-merges the objects before model lookup). */
function reserveFor(layers: (Record<string, unknown> | undefined)[], model?: Model): number {
  const key = model && `${model.provider}/${model.id}`;
  let ordinary = DEFAULT_RESERVE;
  let specific: number | undefined;
  for (const layer of layers) {
    ordinary = tokens(layer?.reserveTokens) ?? ordinary;
    if (key) specific = tokens(record(record(layer?.modelOverrides)?.[key])?.reserveTokens) ?? specific;
  }
  return specific ?? ordinary;
}

export function effectiveWindow(cfg: Limits, window: number | undefined, reserve: number) {
  // No model yet: retain the configured scheduler, but don't claim a known safe window.
  if (!window || !Number.isSafeInteger(window) || window < 3) {
    return { trigger: cfg.triggerTokens, hard: cfg.hardTokens, usableWindow: 0, hostUsableWindow: 0, nearWindow: Infinity, reserve: 0, hostReserve: 0 };
  }
  const hostReserve = tokens(reserve) ?? DEFAULT_RESERVE;
  const hostUsableWindow = Math.max(0, window - hostReserve);
  // It is impossible to schedule three distinct positive boundaries in two tokens.
  // Use a local scheduling fallback, never that fallback as evidence a Pi request fits.
  reserve = hostUsableWindow >= 3 ? hostReserve : Math.min(DEFAULT_RESERVE, Math.floor(window / 4));
  const usableWindow = window - reserve;
  // Keep the original 75% cap; don't race Pi's own threshold with a large reserve.
  const nearWindow = Math.floor(Math.min(window * 0.75, usableWindow * 7 / 8));
  const hard = Math.min(cfg.hardTokens, nearWindow);
  // Leave at least a third of the window-derived backstop for the background
  // job. Explicit smaller user thresholds remain intact if they fit in order.
  const trigger = Math.min(cfg.triggerTokens, Math.floor(nearWindow * 2 / 3), hard - 1);
  return { trigger, hard, usableWindow, hostUsableWindow, nearWindow, reserve, hostReserve };
}

/** Current Pi exposes effective settings; never reintroduce a project setting Pi
 * intentionally omitted (e.g. untrusted project). Legacy file I/O is once per cwd/session. */
export function windowPolicy(getSettings: () => unknown) {
  let cached: { cwd: string; layers: ReturnType<typeof readCompaction>[] } | undefined;
  return {
    reset() { cached = undefined; },
    budget(cfg: Limits, model: Model | undefined, cwd: string | undefined) {
      if (!model) return effectiveWindow(cfg, undefined, DEFAULT_RESERVE);
      let live: Record<string, unknown> | undefined;
      try { live = record(getSettings()); } catch { /* older/uninitialized host */ }
      if (live) return effectiveWindow(cfg, model.contextWindow, reserveFor([record(live.compaction)], model));
      cwd ??= process.cwd();
      if (!cached || cached.cwd !== cwd) {
        cached = { cwd, layers: [readCompaction(join(getAgentDir(), "settings.json")), readCompaction(join(cwd, ".pi", "settings.json"))] };
      }
      return effectiveWindow(cfg, model.contextWindow, reserveFor(cached.layers, model));
    },
  };
}
