// Session-local, on-demand diagnostics. Only Pi entries actually present in
// the branch count; a prepared, cancelled or rejected result never does.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateBranchTokens } from "./compact.ts";
import { isNumbered } from "./history.ts";

type Cut = { id: string; index: number; from: number; to: number; before?: number; after?: number };

function previousCut(branch: SessionEntry[], before = branch.length): number {
  for (let i = before - 1; i >= 0; i--) if (branch[i]!.type === "compaction") return i;
  return -1;
}

export class RecallActivity {
  total = 0;
  queries = 0;
  ranges = 0;
  hits = 0;
  private initial?: string;
  private latest?: Cut;

  private active = true;

  reset(branch?: SessionEntry[]): void {
    this.total = this.queries = this.ranges = this.hits = 0;
    this.active = branch !== undefined;
    this.initial = branch?.[previousCut(branch)]?.id;
    this.latest = undefined;
  }

  // Work out what disappeared THIS time, not the full history covered by a
  // merged segment. A missing boundary is unknown, never a positive hit.
  cut(branch: SessionEntry[]): Cut | undefined {
    if (!this.active) return;
    const index = previousCut(branch);
    const entry = branch[index];
    if (entry?.type !== "compaction" || entry.id === this.initial) return;
    if (this.latest?.id === entry.id && this.latest.index === index) return this.latest;
    const previous = branch[previousCut(branch, index)];
    const start = previous?.type === "compaction" ? branch.findIndex(e => e.id === previous.firstKeptEntryId) : 0;
    const end = branch.findIndex(e => e.id === entry.firstKeptEntryId);
    let from = 1, to = 0;
    if (start >= 0 && start < end && end < index) {
      for (let i = 0; i < end; i++) {
        if (isNumbered(branch[i]!)) {
          if (i < start) from++;
          to++;
        }
      }
    }
    return this.latest = { id: entry.id, index, from, to };
  }

  lines(branch: SessionEntry[]): string[] {
    const lines = [`recall: ${this.total} calls · ${this.queries} query · ${this.ranges} range · ${this.hits} range hits on the latest cut`];
    const cut = this.cut(branch);
    if (cut) {
      // Freeze both estimates at the actual commit boundary, excluding later
      // turns. Never render history on the main request path just for stats.
      cut.before ??= estimateBranchTokens(branch.slice(0, cut.index));
      cut.after ??= estimateBranchTokens(branch.slice(0, cut.index + 1));
      lines.push(`last compaction: ~${cut.before} → ~${cut.after} visible text tokens (net saved ~${cut.before - cut.after}; excludes system/tools)`);
    }
    return lines;
  }
}
