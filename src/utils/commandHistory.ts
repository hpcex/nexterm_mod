import { backend, currentWindowLabel } from "../services/backend";
import type { HistoryEntry, HistorySettings, SessionConfig } from "../types/domain";
import { DEFAULT_HISTORY } from "./settingsDefaults";
import { safeForCompletion } from "./completionSafety";
import { cwdKey, directoryBound, normalizeCwd } from "./directoryCompletion";

type Change = { op: "add"; entry: HistoryEntry } | { op: "remove"; command: string; key?: string; cwd?: string } | { op: "clear" };

/**
 * Which session a command belongs to: the connection target, so the same server keeps its
 * history whether it is opened from a saved session or the quick connect bar.
 */
export function historyKeyOf(s: SessionConfig): string {
  const target = targetKey(s);
  return s.node?.trim() ? "node:" + s.node.trim() + "/" + target : target;
}

function targetKey(s: SessionConfig): string {
  switch (s.protocol) {
    case "ssh":
    case "telnet":
    case "tcp":
      return `${s.protocol}://${(s.username || "").trim()}@${s.host.trim().toLowerCase()}:${s.port}`;
    case "serial":
      return `serial://${s.host.trim()}`;
    case "api":
      return `api://${s.api?.folder?.trim().toLowerCase() || (s.api?.drafts ? "_drafts" : s.id)}`;
    case "files":
      return `files://${s.files?.backend ?? ""}/${(s.username || "").trim()}@${s.host.trim().toLowerCase()}:${s.port}`;
    case "database":
      return `database://${s.db?.engine ?? ""}/${(s.username || "").trim()}@${s.host.trim().toLowerCase()}:${s.port}/${s.db?.file ?? ""}`;
    default:
      return `${s.protocol}:${(s.shellCommand || "").trim()}`;
  }
}

/**
 * Entries recorded before right-hand prompts were recognised can end with the prompt
 * (e.g. "ls   Thu Nov 12 17:37:33 2026"): drop text after a long run of blanks.
 */
export function cleanLegacyCommand(command: string): string {
  return command.replace(/\s{6,}\S.*$/, "").replace(/\s+$/, "");
}

export const historyId = (e: Pick<HistoryEntry, "key" | "command" | "cwd">) => JSON.stringify([e.key ?? "", cwdKey(e.cwd), e.command]);

const sameEntry = (e: HistoryEntry, command: string, key?: string, cwd?: string) =>
  e.command === command && (e.key ?? "") === (key ?? "") && cwdKey(e.cwd) === cwdKey(cwd);

export interface HistoryContext {
  key: string;
  cwd?: string;
  perSession: boolean;
}

export function sameDirectory(e: HistoryEntry, ctx: HistoryContext): boolean {
  return Boolean(ctx.cwd && e.key === ctx.key && cwdKey(e.cwd) === cwdKey(ctx.cwd));
}

// Entries are replaced on update. Avoid re-parsing thousands of unrelated scripts
// on each keystroke and let pruned history be collected with its classification.
const boundCommands = new WeakMap<HistoryEntry, boolean>();
function boundToDirectory(e: HistoryEntry): boolean {
  let bound = boundCommands.get(e);
  if (bound === undefined) {
    bound = directoryBound(e.command);
    boundCommands.set(e, bound);
  }
  return bound;
}

/** Rank within each scope. A busy unrelated directory must not crowd out older
 * local matches, even when the history panel is set to show all hosts. */
export function historyMatches(entries: readonly HistoryEntry[], prefix: string, limit: number, ctx: HistoryContext): HistoryEntry[] {
  if (limit <= 0) return [];
  const buckets: HistoryEntry[][] = [[], [], []];
  const seen = buckets.map(() => new Set<string>());
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const sameHost = e.key === ctx.key;
    if (!sameHost && ctx.perSession) continue;
    if (!e.command.startsWith(prefix) || e.command === prefix) continue;
    const rank = sameDirectory(e, ctx) ? 0 : sameHost ? 1 : 2;
    if (buckets[rank].length >= limit * 4 || seen[rank].has(e.command)) continue;
    if (rank && (!sameHost || ctx.cwd || e.cwd) && boundToDirectory(e)) continue;
    if (!safeForCompletion(e.command)) continue;
    buckets[rank].push(e);
    seen[rank].add(e.command);
    if (buckets[0].length >= limit * 4) break;
  }
  const now = Date.now();
  const score = (e: HistoryEntry) => Math.log2(1 + e.count) + 2 / (1 + Math.max(0, now - e.time) / 86_400_000);
  const out: HistoryEntry[] = [];
  const emitted = new Set<string>();
  for (const bucket of buckets) {
    for (const e of bucket.sort((a, b) => score(b) - score(a))) {
      if (emitted.has(e.command)) continue;
      emitted.add(e.command);
      out.push(e);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Command history shared by every terminal of the app (WindTerm: terminal.commandHistory.*).
 *
 * Each window keeps a copy in memory; changes are broadcast to the other windows and the
 * main window (which lives as long as the app) writes command_history.json.
 */
export class CommandHistoryStore {
  private entries: HistoryEntry[] = [];
  private settings: HistorySettings = DEFAULT_HISTORY;
  private listeners = new Set<() => void>();
  private saveTimer = 0;
  private loaded = false;
  private readonly owner = currentWindowLabel() === "main";

  constructor() {
    void backend.onBroadcast<{ from: string; change: Change }>("command-history", (p) => {
      if (p.from === currentWindowLabel()) return;
      this.apply(p.change, false);
    });
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const saved = await backend.loadDataFile<HistoryEntry[]>("command_history");
    if (Array.isArray(saved)) {
      const cleaned = new Map<string, HistoryEntry>();
      for (const e of saved) {
        if (!e || typeof e.command !== "string") continue;
        const command = e.key ? e.command : cleanLegacyCommand(e.command);
        if (!command.trim()) continue;
        const entry = { ...e, command, cwd: typeof e.cwd === "string" ? normalizeCwd(e.cwd) : undefined };
        cleaned.set(historyId(entry), entry);
      }
      // Keep what was added before the file finished loading.
      for (const entry of this.entries) cleaned.delete(historyId(entry));
      this.entries = [...cleaned.values(), ...this.entries];
      this.prune();
      this.emit();
    }
  }

  /** Read the file again (an import or sync replaced it). */
  async reload(): Promise<void> {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = 0;
    this.loaded = false;
    this.entries = [];
    await this.load();
    this.emit();
  }

  configure(settings: HistorySettings): void {
    this.settings = settings;
    if (this.prune()) {
      this.emit();
      this.scheduleSave();
    }
  }

  get enabled(): boolean {
    return this.settings.enabled;
  }

  /** Oldest first. */
  all(): readonly HistoryEntry[] {
    return this.entries;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  add(command: string, session?: string, key?: string, directory?: string): void {
    const text = command.replace(/\s+$/, "");
    if (!this.settings.enabled || !safeForCompletion(command) || (key && !safeForCompletion(key))) return;
    const cwd = directory && safeForCompletion(directory) ? normalizeCwd(directory) : undefined;
    const prev = this.entries.find((e) => sameEntry(e, text, key, cwd));
    const entry: HistoryEntry = { command: text, time: Date.now(), count: (prev?.count ?? 0) + 1, session, key, cwd };
    this.apply({ op: "add", entry }, true);
  }

  remove(command: string, key?: string, cwd?: string): void {
    this.apply({ op: "remove", command, key, cwd }, true);
  }

  clear(): void {
    this.apply({ op: "clear" }, true);
  }

  /** Commands starting with the typed text, ordered by scope, usage and recency. */
  search(prefix: string, limit: number, ctx: HistoryContext): HistoryEntry[] {
    return historyMatches(this.entries, prefix, limit, ctx);
  }

  private apply(change: Change, local: boolean): void {
    if (change.op === "add") {
      const { command, key, cwd } = change.entry;
      this.entries = this.entries.filter((e) => !sameEntry(e, command, key, cwd));
      this.entries.push(change.entry);
      this.prune();
    } else if (change.op === "remove") {
      this.entries = this.entries.filter((e) => !sameEntry(e, change.command, change.key, change.cwd));
    } else {
      this.entries = [];
    }
    if (local) void backend.broadcast("command-history", { from: currentWindowLabel(), change });
    this.emit();
    this.scheduleSave();
  }

  /** Drop entries past the age / count limits. True when something was removed. */
  private prune(): boolean {
    const before = this.entries.length;
    const minTime = this.settings.days > 0 ? Date.now() - this.settings.days * 86_400_000 : 0;
    this.entries = this.entries.filter((e) => e.time >= minTime);
    const max = Math.max(1, this.settings.size || DEFAULT_HISTORY.size);
    if (this.entries.length > max) this.entries = this.entries.slice(this.entries.length - max);
    return this.entries.length !== before;
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  private scheduleSave(): void {
    if (!this.owner) return;
    window.clearTimeout(this.saveTimer);
    // WindTerm: application.autoSaveHistoryInterval (5 s).
    this.saveTimer = window.setTimeout(() => {
      void backend.saveDataFile("command_history", this.settings.enabled ? this.entries : []);
    }, 5000);
  }

  /** Write pending changes now (before quitting). */
  flush(): void {
    if (!this.owner || !this.saveTimer) return;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = 0;
    void backend.saveDataFile("command_history", this.settings.enabled ? this.entries : []);
  }
}

export const commandHistory = new CommandHistoryStore();
