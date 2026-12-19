// Result grid: windowing over rows and columns, selection and copying.
import type { Cell, DbColumn } from "../types/db";
import { cellCopyText, cellFullText, cellText, isCut, parseEditInput } from "./dbCell";
import { parseDelimited } from "./delimited";

export const ROW_HEIGHT = 24;
export const MIN_COL = 60;
export const MAX_COL = 420;
const OVERSCAN = 10;

/** Prefix sums of column widths: `x[i]` is where column i starts; `x[n]` the total width. */
export function columnOffsets(widths: number[]): number[] {
  const x = [0];
  for (const w of widths) x.push(x[x.length - 1] + w);
  return x;
}

/** The rows and columns to draw for a viewport (with overscan). */
export function visibleRange(
  scrollTop: number,
  height: number,
  rowCount: number,
  scrollLeft: number,
  width: number,
  offsets: number[]
): { rows: [number, number]; cols: [number, number] } {
  const r0 = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const r1 = Math.min(rowCount, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN);
  const n = offsets.length - 1;
  let c0 = 0;
  while (c0 < n && offsets[c0 + 1] < scrollLeft) c0++;
  let c1 = c0;
  while (c1 < n && offsets[c1] < scrollLeft + width) c1++;
  return { rows: [r0, r1], cols: [Math.max(0, c0 - 2), Math.min(n, c1 + 2)] };
}

/** Starting column widths from the header and the first rows. */
export function autoWidths(columns: DbColumn[], rows: Cell[][], charWidth = 7.2): number[] {
  return columns.map((c, i) => {
    // The header shows the name, the type (shortened) and a key / sort icon.
    let len = c.name.length + (c.dbType ? Math.min(c.dbType.length, 12) + 1 : 0) + 3;
    for (let r = 0; r < Math.min(rows.length, 200); r++) {
      const t = rows[r][i];
      len = Math.max(len, t === null ? 4 : cellText(t, 80).length);
    }
    return Math.round(Math.min(MAX_COL, Math.max(MIN_COL, len * charWidth + 20)));
  });
}

export interface CellPos {
  row: number;
  col: number;
}

/** A rectangular selection (anchor and focus, both inclusive). */
export interface Selection {
  anchor: CellPos;
  focus: CellPos;
}

export function selectionBounds(s: Selection): { r0: number; r1: number; c0: number; c1: number } {
  return {
    r0: Math.min(s.anchor.row, s.focus.row),
    r1: Math.max(s.anchor.row, s.focus.row),
    c0: Math.min(s.anchor.col, s.focus.col),
    c1: Math.max(s.anchor.col, s.focus.col),
  };
}

export function inSelection(s: Selection | null, row: number, col: number): boolean {
  if (!s) return false;
  const b = selectionBounds(s);
  return row >= b.r0 && row <= b.r1 && col >= b.c0 && col <= b.c1;
}

/** Move the focus with an arrow / page / home / end key; null for other keys. */
export function moveFocus(p: CellPos, key: string, rows: number, cols: number, page: number, ctrl: boolean): CellPos | null {
  const clamp = (r: number, c: number) => ({ row: Math.max(0, Math.min(rows - 1, r)), col: Math.max(0, Math.min(cols - 1, c)) });
  switch (key) {
    case "ArrowUp":
      return clamp(ctrl ? 0 : p.row - 1, p.col);
    case "ArrowDown":
      return clamp(ctrl ? rows - 1 : p.row + 1, p.col);
    case "ArrowLeft":
      return clamp(p.row, ctrl ? 0 : p.col - 1);
    case "ArrowRight":
      return clamp(p.row, ctrl ? cols - 1 : p.col + 1);
    case "PageUp":
      return clamp(p.row - page, p.col);
    case "PageDown":
      return clamp(p.row + page, p.col);
    case "Home":
      return clamp(ctrl ? 0 : p.row, 0);
    case "End":
      return clamp(ctrl ? rows - 1 : p.row, cols - 1);
    default:
      return null;
  }
}

/** The selected block as tab-separated text, with a header line when asked. */
export function selectionTsv(s: Selection, columns: DbColumn[], rowAt: (i: number) => Cell[], header: boolean, nullText = "NULL"): string {
  const b = selectionBounds(s);
  const lines: string[] = [];
  if (header) lines.push(columns.slice(b.c0, b.c1 + 1).map((c) => cellCopyText(c.name)).join("\t"));
  for (let r = b.r0; r <= b.r1; r++) {
    const row = rowAt(r);
    const cells: string[] = [];
    for (let c = b.c0; c <= b.c1; c++) cells.push(cellCopyText(row[c] ?? null, nullText));
    // Preserve a trailing empty single-column row when pasting the TSV back.
    lines.push(r === b.r1 && lines.length && cells.length === 1 && cells[0] === "" ? '""' : cells.join("\t"));
  }
  return lines.join("\r\n");
}

export interface GridClipboard {
  paste: string;
  html?: string;
}

/** Keep the TSV usable outside the app. A second format distinguishes SQL NULL
 * from literal "NULL", and a copied empty string from an empty clipboard.
 * Chromium exposes HTML on both paste events and asynchronous clipboard reads. */
export function gridClipboard(columns: DbColumn[], rows: Cell[][], header: boolean): GridClipboard | null {
  if (!columns.length || !rows.length || rows.some((row) => row.some(isCut))) return null;
  const s = { anchor: { row: 0, col: 0 }, focus: { row: rows.length - 1, col: columns.length - 1 } };
  const paste = selectionTsv(s, columns, (i) => rows[i], header);
  if (paste && !rows.some((row) => row.includes(null))) return { paste };
  const data = header ? [columns.map((c) => c.name), ...rows] : rows;
  const mask = data.map((row) => row.map((v) => v === null ? "1" : "0").join("")).join("");
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = data.map((row) => "<tr>" + row.map((v) =>
    "<td>" + escape(v === null ? "NULL" : cellFullText(v)) + "</td>"
  ).join("") + "</tr>").join("");
  return { paste, html: `<table data-nexterm-nulls="${mask}">${body}</table>` };
}

/** Rows start on the current display page. Column indexes refer to the original
 * result set, in the order the user sees them. Broadcast rows share their values. */
export interface GridBatch {
  row: number;
  columns: number[];
  values: Cell[][];
}

export type GridInput = GridClipboard | { fill: string | null } | { clear: true };
type GridPlan = { batch: GridBatch; selection: Selection } | { error: "pasteInvalid" | "pasteSize" | "pasteBounds" | "pasteEmpty" };

/** Only a single clipboard cell broadcasts. A matrix must fit the selection
 * exactly, or start at one cell and fit entirely on this page. Typed text is literal. */
export function planGridEdit(sel: Selection, input: GridInput, rowCount: number, shown: { c: DbColumn; i: number }[]): GridPlan {
  const { r0, r1, c0, c1 } = selectionBounds(sel);
  if (r0 < 0 || c0 < 0 || r1 >= rowCount || c1 >= shown.length) return { error: "pasteBounds" };
  let height = r1 - r0 + 1;
  let width = c1 - c0 + 1;
  let selection = sel;
  let matrix: (string | null)[][] | undefined;
  let scalar = "fill" in input ? input.fill : "";
  if ("paste" in input) {
    // Never insert clipboard HTML into the DOM. Only use its mask for matching
    // cells of the same TSV block, never infer types from previously copied text.
    const mask = input.html?.match(/<table\s+data-nexterm-nulls="([01]+)"/i)?.[1];
    const { rows, truncated, malformed } = parseDelimited(input.paste, "\t", rowCount - r0, shown.length - c0);
    if (truncated) return { error: "pasteBounds" };
    if (malformed || rows.some((row) => row.length !== rows[0].length)) return { error: "pasteInvalid" };
    if (!input.paste && mask === "0") rows.push([""]);
    if (!rows.length) return { error: "pasteEmpty" };
    const cols = rows[0].length;
    if (mask && (mask.length !== rows.length * cols || rows.some((line, r) =>
      line.some((v, c) => mask[r * cols + c] === "1" && v !== "NULL")
    ))) return { error: "pasteInvalid" };
    const valueAt = (r: number, c: number) => mask?.[r * cols + c] === "1" ? null : rows[r][c];
    if (rows.length === 1 && rows[0].length === 1) {
      scalar = valueAt(0, 0);
    } else {
      if (width === 1 && height === 1) {
        height = rows.length;
        width = rows[0].length;
        selection = { anchor: sel.anchor, focus: { row: r0 + height - 1, col: c0 + width - 1 } };
      } else if (height !== rows.length || width !== rows[0].length) {
        return { error: "pasteSize" };
      }
      matrix = mask ? rows.map((line, r) => line.map((_, c) => valueAt(r, c))) : rows;
    }
  }
  const targets = shown.slice(c0, c0 + width);
  const values = matrix
    ? matrix.map((line) => targets.map(({ c }, j) => line[j] === null ? null : parseEditInput(line[j], c.kind)))
    : Array<Cell[]>(height).fill(targets.map(({ c }) => scalar === null || "clear" in input ? scalar : parseEditInput(scalar, c.kind)));
  return { batch: { row: r0, columns: targets.map(({ i }) => i), values }, selection };
}

/** Rows as INSERT-style value lists are produced by the backend; this is the JSON copy. */
export function rowsJson(columns: DbColumn[], rows: Cell[][]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i]]))),
    null,
    2
  );
}

/** The narrowest a column can be dragged or collapsed to. */
export const MIN_COL_SHRINK = 24;

/**
 * Keeps a column order the user set when the columns change (a reload, a MongoDB sub-document expanded):
 * columns that are gone drop out, new ones go after the column before them in `names`.
 */
export function mergeOrder(prev: string[], names: string[]): string[] {
  const present = new Set(names);
  const out = prev.filter((n, i) => present.has(n) && prev.indexOf(n) === i);
  const placed = new Set(out);
  names.forEach((n, k) => {
    if (placed.has(n)) return;
    let at = 0;
    for (let j = k - 1; j >= 0; j--) {
      const p = out.indexOf(names[j]);
      if (p >= 0) {
        at = p + 1;
        break;
      }
    }
    out.splice(at, 0, n);
    placed.add(n);
  });
  return out;
}

/** Moves `list[from]` to insertion point `to` (0..length, counted in the list before the move). */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return list;
  const target = to > from ? to - 1 : to;
  if (target === from) return list;
  const out = list.slice();
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, target)), 0, x);
  return out;
}

/** Insertion point (0..n) for a column dropped at `x` (canvas coordinates without the gutter). */
export function dropIndex(offsets: number[], x: number): number {
  const n = offsets.length - 1;
  for (let i = 0; i < n; i++) if (x < (offsets[i] + offsets[i + 1]) / 2) return i;
  return n;
}

export interface SearchOptions {
  caseSensitive?: boolean;
  /** The whole cell must equal the text. */
  wholeCell?: boolean;
}

/**
 * Cells whose text contains `query`, row by row. `cols` are the column indexes in the row, in the order
 * shown; a match's `col` is the position in `cols`. Stops after `limit` matches.
 */
export function searchCells(
  rowCount: number,
  rowAt: (i: number) => Cell[],
  cols: number[],
  query: string,
  opts: SearchOptions = {},
  limit = 10_000
): { matches: CellPos[]; capped: boolean } {
  const matches: CellPos[] = [];
  if (!query) return { matches, capped: false };
  const q = opts.caseSensitive ? query : query.toLowerCase();
  for (let r = 0; r < rowCount; r++) {
    const row = rowAt(r);
    for (let c = 0; c < cols.length; c++) {
      const v = row[cols[c]];
      if (v === null || v === undefined) continue;
      const raw = cellText(v, 2000);
      const text = opts.caseSensitive ? raw : raw.toLowerCase();
      if (opts.wholeCell ? text === q : text.includes(q)) {
        if (matches.length >= limit) return { matches, capped: true };
        matches.push({ row: r, col: c });
      }
    }
  }
  return { matches, capped: false };
}

/** The match at or after `from` (row-major), wrapping; -1 when there are none. */
export function nearestMatch(matches: CellPos[], from: CellPos | null): number {
  if (!matches.length) return -1;
  if (!from) return 0;
  const i = matches.findIndex((m) => m.row > from.row || (m.row === from.row && m.col >= from.col));
  return i < 0 ? 0 : i;
}

/** Height of the grid header with a second line for column comments. */
export const NOTE_HEAD_HEIGHT = 38;

/** The header's height: taller only when comments are on and some shown column has one. */
export function headHeight(showNotes: boolean, comments: (string | undefined)[]): number {
  return showNotes && comments.some((c) => c && c.trim()) ? NOTE_HEAD_HEIGHT : ROW_HEIGHT;
}

/** A comment on one header line (line breaks and runs of spaces collapsed). */
export function noteLine(comment: string): string {
  return comment.replace(/\s+/g, " ").trim();
}

export type IndexRole = "primary" | "unique" | "index";

/** The indexes a column is part of; a composite index lists its columns. */
export function columnIndexes(
  name: string,
  indexes: { name: string; columns: string[]; unique: boolean; primary: boolean }[]
): { name: string; role: IndexRole; columns: string[] }[] {
  const rank: Record<IndexRole, number> = { primary: 0, unique: 1, index: 2 };
  return indexes
    .filter((ix) => ix.columns.includes(name))
    .map((ix) => ({ name: ix.name, role: (ix.primary ? "primary" : ix.unique ? "unique" : "index") as IndexRole, columns: ix.columns }))
    .sort((a, b) => rank[a.role] - rank[b.role]);
}

const NOTES_KEY = "nexterm.db.headerComments";

/** Whether table headers show column comments (per viewer, on by default). */
export function loadHeaderNotes(storage: Pick<Storage, "getItem"> = localStorage): boolean {
  try {
    return storage.getItem(NOTES_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveHeaderNotes(on: boolean, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(NOTES_KEY, on ? "1" : "0");
  } catch {
    // Not remembered.
  }
}

/** What the user changed about a grid's columns (kept per table in localStorage, not synced). */
export interface GridLayout {
  order?: string[];
  hidden?: string[];
  widths?: Record<string, number>;
}

const LAYOUT_KEY = "nexterm.db.gridLayout";
const LAYOUT_MAX = 300;
type Store = Pick<Storage, "getItem" | "setItem">;

function readLayouts(storage: Pick<Storage, "getItem">): Record<string, GridLayout & { t?: number }> {
  try {
    const v = JSON.parse(storage.getItem(LAYOUT_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function loadGridLayout(key: string, storage: Pick<Storage, "getItem"> = localStorage): GridLayout {
  const v = readLayouts(storage)[key];
  if (!v || typeof v !== "object") return {};
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : undefined);
  const widths: Record<string, number> = {};
  if (v.widths && typeof v.widths === "object") {
    for (const [k, w] of Object.entries(v.widths)) if (typeof w === "number" && Number.isFinite(w)) widths[k] = Math.max(MIN_COL_SHRINK, Math.min(4000, w));
  }
  return { order: strings(v.order), hidden: strings(v.hidden), widths };
}

/** Saves a layout (an empty one removes the entry); the least recently saved entries go past the cap. */
export function saveGridLayout(key: string, layout: GridLayout, storage: Store = localStorage): void {
  const all = readLayouts(storage);
  const empty = !layout.order?.length && !layout.hidden?.length && !Object.keys(layout.widths ?? {}).length;
  if (empty) delete all[key];
  else all[key] = { ...layout, t: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > LAYOUT_MAX) {
    keys.sort((a, b) => (all[a].t ?? 0) - (all[b].t ?? 0));
    for (const k of keys.slice(0, keys.length - LAYOUT_MAX)) delete all[k];
  }
  try {
    storage.setItem(LAYOUT_KEY, JSON.stringify(all));
  } catch {
    // Storage full: the layout just isn't remembered.
  }
}
