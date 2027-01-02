// /ctx-settings panel over the active agent dir's context-logbook.json.
import { homedir } from "node:os";
import { getSelectListTheme, getSettingsListTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, Input, SelectList, SettingsList, Text, fuzzyFilter, getKeybindings, type Component, type SettingItem } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG, MODEL_THINKING_LEVELS, NUMBER_RANGES, THINKING_MODES, configPath, fieldWarnings, loadConfig, saveConfigField, type BudgetConfig } from "./config.ts";

const k = (n: number) => (n % 1000 === 0 ? `${n / 1000}K` : String(n));

function displayConfigPath(): string {
  const path = configPath().replace(/\\/g, "/");
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  return home && (path === home || path.startsWith(home + "/")) ? `~${path.slice(home.length)}` : path;
}

interface Field {
  id: keyof BudgetConfig;
  label: string;
  description: string;
}

const FIELDS: Field[] = [
  { id: "compaction", label: "Compaction", description: "The extension's main switch. When off: no automatic compaction and no request rewriting (Pi's own compaction is used), and no loop guard; existing notes are kept." },
  { id: "loopGuard", label: "Loop guard", description: "Identical tool call (same arguments) 3rd and 4th time in a row: warn; 5th: refuse it (ends the run unless other calls in the same batch ran); once more: abort the run. Only while Compaction is on." },
  { id: "triggerTokens", label: "Trigger tokens", description: "Once context reaches this size (at the end of a turn or between tool steps), compact in the background without blocking; the result is switched in at the next safe point. Smaller windows lower this threshold; see /ctx-status." },
  { id: "hardTokens", label: "Mid-run trigger", description: "Backstop: if a run of tool calls reaches this size before the background compaction is ready, wait for it (or compact now) between steps. Limited by the model window and Pi’s token reserve; see /ctx-status. Must not be below the trigger." },
  { id: "idleCompact", label: "Idle compaction", description: "After you step away, compact before the prompt cache expires, so the first request on return need not rewrite the whole long context into cache. Costs more if you come back soon; off by default." },
  { id: "idleMinutes", label: "Idle minutes", description: "Compact after this many minutes with no request; set slightly below the prompt cache lifetime." },
  { id: "idleMinTokens", label: "Idle minimum", description: "Idle compaction only when context is at least this size." },
  { id: "keepRecentTokens", label: "Keep recent", description: "Recent conversation kept verbatim after compaction." },
  { id: "carryTokens", label: "Catch-up above", description: "Compaction runs in the background; messages added meanwhile stay verbatim. If they exceed Keep recent + this, one more quick round summarizes them before the switch, so less is rewritten into cache." },
  { id: "segmentTokens", label: "Segment size", description: "Target length of the note segment written by each compaction." },
  { id: "cardTokens", label: "Card size", description: "Target length of the task card (goals, decisions, progress, to-dos, key files)." },
  { id: "mergeAtTokens", label: "Merge at", description: "Merge all segments into one once their total exceeds this; a merge rewrites all notes into cache." },
  { id: "mergeTargetTokens", label: "Merge target", description: "Target length of the merged segment; must be below Merge at." },
  { id: "model", label: "Summary model", description: "Model that writes the notes. main = the session's main model at the time; a cheaper one costs less." },
  { id: "modelThinking", label: "Summary thinking", description: "Thinking level for standalone summary calls (separate model, transcript fallback, and merge). default leaves the provider's own setting untouched; cached same-model replays keep the main request's thinking level so the prompt cache stays valid." },
  { id: "thinking", label: "Old thinking", description: "compaction: drop thinking from before the compaction point when compacting (most cache-stable); turn: drop thinking of finished turns after each turn (smallest, but rewrites cache every turn); keep: never drop." },
  { id: "cacheAnchor", label: "Notes cache anchor", description: "Put a cache breakpoint on the last note segment (Claude)." },
];

function display(cfg: BudgetConfig, id: keyof BudgetConfig): string {
  const v = cfg[id];
  if (typeof v === "boolean") return v ? "on" : "off";
  if (typeof v === "number") return k(v);
  return String(v);
}

/** Typed number: "20000", "20K" or "20k". */
export function parseTokens(text: string, id: string): { value: number } | { error: string } {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kK])?\s*$/.exec(text);
  const n = m ? Math.round(Number(m[1]) * (m[2] ? 1000 : 1)) : NaN;
  const [min, max] = NUMBER_RANGES[id]!;
  if (!Number.isFinite(n)) return { error: id === "idleMinutes" ? "Enter minutes, e.g. 29" : "Enter a number, e.g. 200000 or 200K" };
  if (n < min || n > max) return { error: `Range ${k(min)}–${k(max)}` };
  return { value: n };
}

class NumberEditor implements Component {
  private readonly input = new Input();
  private error = "";

  // Plain fields, not parameter properties: Node's type stripping (tests) rejects those.
  private readonly id: string;
  private readonly close: (value?: string) => void;
  private readonly dim: (t: string) => string;

  constructor(id: string, current: string, close: (value?: string) => void, dim: (t: string) => string) {
    this.id = id;
    this.close = close;
    this.dim = dim;
    this.input.focused = true;
    this.input.setValue(current);
    this.input.onSubmit = (text) => {
      const r = parseTokens(text, this.id);
      if ("error" in r) this.error = r.error;
      else this.close(k(r.value));
    };
    this.input.onEscape = () => this.close();
  }

  render(width: number): string[] {
    const [min, max] = NUMBER_RANGES[this.id]!;
    const label = this.id === "idleMinutes" ? `Minutes (${min}–${max})` : `Tokens (${k(min)}–${k(max)}, 200K works)`;
    return [this.dim(`${label} · Enter save · Esc back`), ...this.input.render(width), ...(this.error ? [this.error] : [])];
  }

  invalidate(): void {
    this.input.invalidate();
  }

  handleInput(data: string): void {
    this.error = "";
    this.input.handleInput(data);
  }
}

class ModelPicker implements Component {
  private readonly input = new Input();
  private list!: SelectList;

  private readonly choices: string[];
  private readonly close: (value?: string) => void;
  private readonly dim: (t: string) => string;

  constructor(choices: string[], current: string, close: (value?: string) => void, dim: (t: string) => string) {
    this.choices = choices;
    this.close = close;
    this.dim = dim;
    this.input.focused = true;
    this.rebuild("");
    this.list.setSelectedIndex(Math.max(0, choices.indexOf(current)));
  }

  private rebuild(query: string): void {
    const matches = query ? fuzzyFilter(this.choices, query, (c) => c) : this.choices;
    this.list = new SelectList(matches.map((value) => ({ value, label: value === "main" ? "main (session's main model)" : value })), 12, getSelectListTheme());
    this.list.onSelect = (picked) => this.close(picked.value);
    this.list.onCancel = () => this.close();
  }

  render(width: number): string[] {
    return [this.dim("Type to filter · ↑↓ select · Enter confirm · Esc back"), ...this.input.render(width), ...this.list.render(width)];
  }

  invalidate(): void {
    this.input.invalidate();
    this.list.invalidate();
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"].some((id) => kb.matches(data, id as never))) {
      this.list.handleInput(data);
      return;
    }
    const before = this.input.getValue();
    this.input.handleInput(data);
    const after = this.input.getValue();
    if (after !== before) this.rebuild(after);
  }
}

/** Stored value for a panel string. */
function toStored(id: keyof BudgetConfig, shown: string): unknown {
  if (typeof DEFAULT_CONFIG[id] === "boolean") return shown === "on";
  if (typeof DEFAULT_CONFIG[id] === "number") return shown.endsWith("K") ? Number(shown.slice(0, -1)) * 1000 : Number(shown);
  return shown;
}

export async function openPanel(ctx: ExtensionCommandContext, onSaved: (cfg: BudgetConfig) => void): Promise<void> {
  const models = ["main", ...ctx.modelRegistry.getAll().map((m) => `${m.provider}/${m.id}`)];
  await ctx.ui.custom<void>((tui, theme, _kb, done) => {
    let cfg = loadConfig().config;
    const dim = (t: string) => theme.fg("dim", t);
    const items: SettingItem[] = FIELDS.map((f) => {
      const item: SettingItem = {
        id: f.id,
        label: f.label,
        description: `${f.description}\nDefault: ${display(DEFAULT_CONFIG, f.id)}`,
        currentValue: display(cfg, f.id),
      };
      if (typeof DEFAULT_CONFIG[f.id] === "boolean") item.values = ["on", "off"];
      else if (f.id === "modelThinking") item.values = [...MODEL_THINKING_LEVELS];
      else if (f.id === "thinking") item.values = [...THINKING_MODES];
      else if (f.id === "model") item.submenu = (current, close) => new ModelPicker(models, current, close, dim);
      else item.submenu = (current, close) => new NumberEditor(f.id, current, close, dim);
      return item;
    });
    const container = new Container();
    container.addChild(new Text(theme.fg("accent", theme.bold("Context Logbook settings")) + dim(`  Saved to ${displayConfigPath()}; applies immediately`), 0, 0));
    const list = new SettingsList(
      items,
      items.length + 2,
      getSettingsListTheme(),
      (id, value) => {
        try {
          const key = id as keyof BudgetConfig;
          const stored = toStored(key, value);
          // Check before writing: a value that conflicts with another field would
          // otherwise be saved and then reset both fields to their defaults.
          const problems = fieldWarnings(key, stored);
          if (problems.length) {
            list.updateValue(id, display(cfg, key));
            ctx.ui.notify(`[context-logbook] Not saved: ${problems.join("; ")}`, "warning");
            tui.requestRender();
            return;
          }
          saveConfigField(key, stored);
          const loaded = loadConfig();
          cfg = loaded.config;
          for (const f of FIELDS) list.updateValue(f.id, display(cfg, f.id));
          if (loaded.warnings.length) ctx.ui.notify(`[context-logbook] ${loaded.warnings.join("; ")}`, "warning");
          onSaved(cfg);
        } catch (e) {
          list.updateValue(id, display(cfg, id as keyof BudgetConfig));
          ctx.ui.notify(`[context-logbook] Save failed: ${(e as Error).message}`, "error");
        }
        tui.requestRender();
      },
      () => done(undefined),
    );
    container.addChild(list);
    return {
      render: (w: number) => [...container.render(w)],
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => {
        list.handleInput(data);
        tui.requestRender();
      },
    };
  });
}
