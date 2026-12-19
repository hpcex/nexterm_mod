import type { QuickBarSettings, QuickCommand } from "../types/domain";

/**
 * Icon shapes and colors of quick commands. WindTerm writes `quick.icon` as
 * "session::<shape>-<color>" (shapes tag / square / heart / star / circle / pinwheel /
 * waterdrop / wifi, CSS color names); we keep "<shape>-<color>".
 */
export const QUICK_ICON_SHAPES = [
  "tag",
  "square",
  "circle",
  "heart",
  "star",
  "pinwheel",
  "waterdrop",
  "wifi",
  "bookmark",
  "flag",
  "zap",
  "terminal",
  "rocket",
  "bug",
  "cloud",
  "database",
  "server",
  "container",
  "box",
  "key",
  "wrench",
  "folder",
  "branch",
  "cpu",
] as const;
export type QuickIconShape = (typeof QUICK_ICON_SHAPES)[number];

export const QUICK_ICON_COLORS = [
  "coral",
  "gold",
  "yellowgreen",
  "mediumseagreen",
  "darkturquoise",
  "dodgerblue",
  "mediumpurple",
  "hotpink",
  "silver",
] as const;

export const DEFAULT_QUICK_ICON = "tag-coral";

export function parseQuickIcon(icon: string | undefined): { shape: QuickIconShape; color: string } {
  const raw = (icon || DEFAULT_QUICK_ICON).replace(/^session::/, "");
  const dash = raw.indexOf("-");
  const shape = (dash > 0 ? raw.slice(0, dash) : raw) as QuickIconShape;
  const color = dash > 0 ? raw.slice(dash + 1) : "coral";
  return {
    shape: QUICK_ICON_SHAPES.includes(shape) ? shape : "tag",
    // A CSS color name or hex; anything else falls back.
    color: /^(#[0-9a-f]{3,8}|[a-z]+)$/i.test(color) ? color : "coral",
  };
}

const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  f: "\f",
  v: "\v",
  "0": "\0",
  "\\": "\\",
};

/**
 * Backslash escapes as WindTerm sends them: \n \r \t \a \b \e \f \v \0 \\, \xHH and
 * \uHHHH. Anything else (`\.`, a truncated `\x4`) is sent as typed.
 */
export function unescapeQuickText(text: string): string {
  return text.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\s\S])/g, (all, esc: string) => {
    if (esc.length > 1) return String.fromCharCode(parseInt(esc.slice(1), 16));
    return SIMPLE_ESCAPES[esc] ?? all;
  });
}

/**
 * The text as edited in the dialog (lines with \n) and whether Enter follows it. A
 * trailing line break of imported WindTerm commands is shown as "Enter at the end".
 */
export function toEditor(qc: QuickCommand): { text: string; enter: boolean } {
  const text = qc.command.replace(/\r\n|\r/g, "\n");
  if (text.endsWith("\n")) return { text: text.slice(0, -1), enter: true };
  return { text, enter: qc.appendNewline };
}

/** Back from the dialog: line breaks stored as CR, like WindTerm. */
export function fromEditor(text: string, enter: boolean): { command: string; appendNewline: boolean } {
  return { command: text.replace(/\r\n|\n/g, "\r"), appendNewline: enter };
}

/** Groups in display order: the saved order first, then groups only commands mention. */
export function quickGroups(commands: QuickCommand[], bar: QuickBarSettings | undefined, fallback: string): string[] {
  const out: string[] = [];
  const add = (g: string) => {
    if (!out.includes(g)) out.push(g);
  };
  (bar?.groups ?? []).forEach((g) => g && add(g));
  commands.forEach((c) => add(c.group || fallback));
  return out;
}

/** Commands of one group, in their own order or by label. */
export function commandsOf(commands: QuickCommand[], group: string, fallback: string, sortAlpha?: boolean): QuickCommand[] {
  const list = commands.filter((c) => (c.group || fallback) === group);
  return sortAlpha ? [...list].sort((a, b) => a.label.localeCompare(b.label, "zh")) : list;
}

/** Swap a command with its neighbour inside its group (the list keeps other groups' positions). */
export function moveInGroup(commands: QuickCommand[], id: string, dir: -1 | 1, fallback: string): QuickCommand[] {
  const me = commands.find((c) => c.id === id);
  if (!me) return commands;
  const group = me.group || fallback;
  const idx = commands.map((c, i) => ((c.group || fallback) === group ? i : -1)).filter((i) => i >= 0);
  const pos = idx.indexOf(commands.indexOf(me));
  const other = idx[pos + dir];
  if (other === undefined) return commands;
  const next = [...commands];
  [next[idx[pos]], next[other]] = [next[other], next[idx[pos]]];
  return next;
}

/** Quick bar height: rows of 26px chips 4px apart, plus 5px padding and a 1px border top and bottom. */
export const QUICKBAR_MAX_ROWS = 8;
const QUICKBAR_ROW = 30;

export function quickBarHeight(rows: number): number {
  return 8 + QUICKBAR_ROW * clampQuickBarRows(rows);
}

export function clampQuickBarRows(rows: number): number {
  if (!Number.isFinite(rows)) return 1;
  return Math.min(QUICKBAR_MAX_ROWS, Math.max(1, Math.round(rows)));
}

/** Rows after dragging the bar's top edge by `dy` pixels (up is negative, makes it taller). */
export function quickBarRowsAfterDrag(startRows: number, dy: number): number {
  return clampQuickBarRows((quickBarHeight(startRows) - dy - 8) / QUICKBAR_ROW);
}

/** Sentinel group key for showing all quick command groups at once. */
export const QUICKBAR_ALL_GROUP = "__all__";

/** Resolve which quick-command group to show for the active session (or global default). */
export function resolveQuickBarGroup(
  bar: QuickBarSettings | undefined,
  groups: string[],
  fallback: string,
  sessionKey: string | null
): { group: string; isAll: boolean } {
  const valid = (v: string | undefined): string | null => {
    if (!v) return null;
    if (v === QUICKBAR_ALL_GROUP) return groups.length > 1 ? QUICKBAR_ALL_GROUP : null;
    return groups.includes(v) ? v : null;
  };
  const remembered = sessionKey ? valid(bar?.sessionGroups?.[sessionKey]) : null;
  const picked = remembered ?? valid(bar?.defaultGroup) ?? (groups[0] ?? fallback);
  return { group: picked, isAll: picked === QUICKBAR_ALL_GROUP };
}

/** Persist the selected quick-command group for `sessionKey` (or global default when no session is active). */
export function rememberQuickBarGroup(
  bar: QuickBarSettings | undefined,
  sessionKey: string | null,
  group: string
): QuickBarSettings {
  const base: QuickBarSettings = { ...(bar ?? {}) };
  if (sessionKey) {
    base.sessionGroups = { ...(base.sessionGroups ?? {}), [sessionKey]: group };
  } else {
    base.defaultGroup = group;
  }
  return base;
}

/** Remap remembered session/default groups when a group is renamed (`to` string) or deleted (`to` null). */
export function remapQuickBarSessionGroups(
  bar: QuickBarSettings | undefined,
  from: string,
  to: string | null
): QuickBarSettings {
  if (!bar) return {};
  const next: QuickBarSettings = { ...bar };
  if (bar.sessionGroups) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(bar.sessionGroups)) {
      if (v === from) {
        if (to !== null) out[k] = to;
      } else {
        out[k] = v;
      }
    }
    next.sessionGroups = out;
  }
  if (bar.defaultGroup === from) {
    next.defaultGroup = to ?? undefined;
  }
  return next;
}

/**
 * Variables in a text command: `{{name}}` is asked before sending, `{{name:default}}` with
 * a default; `{{$host}}` and the other built-ins are filled in from the terminal (asked
 * only when the terminal has no value). Names have no spaces or colons and do not start
 * with "." or contain braces, so Go / Jinja templates (`{{.State}}`, `{{json .}}`) and an
 * unknown `{{$x}}` go out as typed.
 */
export const QUICK_BUILTIN_VARS = ["cwd", "host", "port", "user", "session", "clipboard", "date", "time", "timestamp"] as const;
export type QuickBuiltinVar = (typeof QUICK_BUILTIN_VARS)[number];

export interface QuickVariable {
  name: string;
  /** Built-in name without the "$" (filled in from the terminal). */
  builtin?: QuickBuiltinVar;
  /** Default after the colon (first occurrence that has one). */
  defaultValue?: string;
}

const VAR_RE = /\{\{\s*([^\s{}:.][^\s{}:]*)(?::([^{}\r\n]*))?\s*\}\}/g;

function builtinOf(name: string): QuickBuiltinVar | undefined | null {
  if (!name.startsWith("$")) return undefined;
  const b = name.slice(1) as QuickBuiltinVar;
  return QUICK_BUILTIN_VARS.includes(b) ? b : null;
}

/** The variables a text uses, in order of first use, each once. */
export function quickVariables(text: string): QuickVariable[] {
  const out: QuickVariable[] = [];
  for (const m of text.matchAll(VAR_RE)) {
    const name = m[1];
    const builtin = builtinOf(name);
    if (builtin === null) continue;
    const seen = out.find((v) => v.name === name);
    if (seen) {
      if (seen.defaultValue === undefined && m[2] !== undefined) seen.defaultValue = m[2];
      continue;
    }
    out.push({ name, ...(builtin ? { builtin } : {}), ...(m[2] !== undefined ? { defaultValue: m[2] } : {}) });
  }
  return out;
}

export function hasQuickVariables(qc: QuickCommand): boolean {
  return (qc.kind ?? "text") === "text" && quickVariables(qc.command).length > 0;
}

/** Replace the variables that have a value; the others stay as written. */
export function fillQuickVariables(text: string, values: Record<string, string>): string {
  return text.replace(VAR_RE, (all, name: string) => (builtinOf(name) !== null && name in values ? values[name] : all));
}

/** What the terminal knows for the built-ins (empty / missing: asked in the dialog). */
export interface QuickBuiltinContext {
  cwd?: string;
  host?: string;
  port?: number;
  user?: string;
  session?: string;
  clipboard?: string;
  now?: Date;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function quickBuiltinValue(name: QuickBuiltinVar, ctx: QuickBuiltinContext): string | undefined {
  const now = ctx.now ?? new Date();
  switch (name) {
    case "date":
      return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    case "time":
      return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    case "timestamp":
      return String(Math.floor(now.getTime() / 1000));
    case "port":
      return ctx.port ? String(ctx.port) : undefined;
    default:
      return ctx[name] || undefined;
  }
}

/**
 * What a text command sends: backslash escapes decoded when the command asks for it
 * (WindTerm imports, or the editor's checkbox; the text itself keeps them), variables
 * filled in from `values` (taken as typed, never unescaped), every line break as Enter
 * (CR), plus Enter at the end if asked.
 */
export function quickPayload(qc: QuickCommand, values: Record<string, string> = {}): string {
  const text = fillQuickVariables(qc.escapes ? unescapeQuickText(qc.command) : qc.command, values).replace(/\r\n|\n/g, "\r");
  return qc.appendNewline && !text.endsWith("\r") ? `${text}\r` : text;
}

const LAST_VALUES_KEY = "nexterm.quick.vars";

/** Values typed last time for a command (this machine only). */
export function lastQuickValues(id: string): Record<string, string> {
  try {
    const all = JSON.parse(localStorage.getItem(LAST_VALUES_KEY) || "{}");
    const mine = all?.[id];
    return mine && typeof mine === "object" ? mine : {};
  } catch {
    return {};
  }
}

export function rememberQuickValues(id: string, values: Record<string, string>): void {
  try {
    const all = JSON.parse(localStorage.getItem(LAST_VALUES_KEY) || "{}") || {};
    all[id] = values;
    localStorage.setItem(LAST_VALUES_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable: nothing remembered */
  }
}

/** A variable completion while typing `{{na` in the editor: replace [start, end) with the pick. */
export interface QuickVarCompletion {
  /** Where the name starts (just after `{{` and any spaces). */
  start: number;
  end: number;
  query: string;
  /** Names to offer, built-ins with "$". */
  items: string[];
}

/**
 * The caret is right after `{{` plus a partial name: offer the names `known` (used by
 * this and the other quick commands), then the built-ins. A ":" (default), a space or a
 * closed `}}` before the caret ends it; `{{.` is someone else's template.
 */
export function quickVarCompletion(text: string, caret: number, known: string[]): QuickVarCompletion | null {
  const m = /\{\{\s*([^\s{}:]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  const query = m[1];
  if (query.startsWith(".")) return null;
  const start = caret - query.length;
  // Replace the rest of a name the caret is inside.
  const rest = /^[^\s{}:]*/.exec(text.slice(caret))?.[0] ?? "";
  const q = query.toLowerCase();
  const names = [...known.filter((n) => !n.startsWith("$")), ...QUICK_BUILTIN_VARS.map((b) => `$${b}`)];
  const items: string[] = [];
  const add = (n: string) => {
    if (!items.includes(n) && n !== query + rest) items.push(n);
  };
  // Prefix matches first, then names containing the text.
  names.filter((n) => n.toLowerCase().startsWith(q)).forEach(add);
  if (q) names.filter((n) => n.toLowerCase().includes(q)).forEach(add);
  if (!items.length) return null;
  return { start, end: caret + rest.length, query, items };
}

/** Put `name` at the completion and close the braces unless they (or a default) already follow. */
export function applyQuickVarCompletion(text: string, c: QuickVarCompletion, name: string): { text: string; caret: number } {
  const after = text.slice(c.end);
  const closed = /^\s*(:[^{}\r\n]*)?\}\}/.test(after);
  const close = closed ? "" : "}}";
  const next = text.slice(0, c.start) + name + close + after;
  return { text: next, caret: c.start + name.length + close.length };
}

/**
 * Insert `{{name}}` over the selection. Returns the new selection: the name itself when
 * `selectName` (a placeholder name to type over), else the caret after the braces.
 */
export function insertQuickVar(
  text: string,
  selStart: number,
  selEnd: number,
  name: string,
  selectName = false
): { text: string; selStart: number; selEnd: number } {
  // An unclosed `{{` (and spaces) just before the caret is reused, not doubled.
  const open = selStart === selEnd ? /\{\{\s*$/.exec(text.slice(0, selStart))?.[0] : undefined;
  const from = open ? selStart - open.length : selStart;
  const token = `{{${name}}}`;
  const next = text.slice(0, from) + token + text.slice(selEnd);
  if (selectName) return { text: next, selStart: from + 2, selEnd: from + 2 + name.length };
  const caret = from + token.length;
  return { text: next, selStart: caret, selEnd: caret };
}

/** Variable names the quick commands use (completion and the insert menu), most used first. */
export function knownQuickVarNames(commands: QuickCommand[]): string[] {
  const count = new Map<string, number>();
  for (const c of commands) {
    if ((c.kind ?? "text") !== "text") continue;
    for (const v of quickVariables(c.command)) if (!v.builtin) count.set(v.name, (count.get(v.name) ?? 0) + 1);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
}
