// Showing and editing database cells (Rust `db/value.rs`).
import type { Cell, CellObject, ColKind } from "../types/db";

function obj(v: Cell): CellObject | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as CellObject) : null;
}

export function isCut(v: Cell): boolean {
  return obj(v)?.cut === true;
}

export function isBinary(v: Cell): boolean {
  return typeof obj(v)?.$bin === "string";
}

/** Text for the grid (one line, shortened). NULL is shown by the caller. */
export function cellText(v: Cell, max = 500): string {
  if (v === null) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return oneLine(v, max);
  const o = obj(v);
  if (o?.$bin !== undefined) {
    const hex = String(o.$bin);
    const shown = hex.length > 64 ? `${hex.slice(0, 64)}…` : hex;
    return `0x${shown} (${formatBytes(o.len ?? hex.length / 2)})`;
  }
  if (o?.$text !== undefined) return oneLine(String(o.$text), max);
  return oneLine(JSON.stringify(v), max);
}

function oneLine(s: string, max: number): string {
  const flat = s.length > max ? `${s.slice(0, max)}…` : s;
  return flat.replace(/\r\n|\r|\n/g, "↵").replace(/\t/g, "  ");
}

/** Full text (cell viewer, copy). */
export function cellFullText(v: Cell): string {
  if (v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const o = obj(v);
  if (o?.$bin !== undefined) return `0x${o.$bin}`;
  if (o?.$text !== undefined) return String(o.$text);
  return JSON.stringify(v, null, 2);
}

/** Copy text: tab-separated values as spreadsheets paste them. */
export function cellCopyText(v: Cell, nullText = "NULL"): string {
  if (v === null) return nullText;
  const t = cellFullText(v);
  return /[\t\r\n"]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n < 1024 ** 4) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  return `${(n / 1024 ** 4).toFixed(2)} TB`;
}

export function isNumericKind(kind: ColKind): boolean {
  return kind === "number";
}

/**
 * The cell for text typed into the grid editor. Numbers stay text (the server converts;
 * big integers and decimals keep every digit), `0x…` in a binary column is bytes.
 */
export function parseEditInput(text: string, kind: ColKind): Cell {
  if (kind === "binary") {
    const hex = text.trim().replace(/^0x/i, "");
    if (/^([0-9a-f]{2})*$/i.test(hex)) return { $bin: hex.toLowerCase(), len: hex.length / 2 };
  }
  if (kind === "bool") {
    const t = text.trim().toLowerCase();
    if (["true", "1", "t", "yes"].includes(t)) return true;
    if (["false", "0", "f", "no"].includes(t)) return false;
  }
  return text;
}

/** The text the editor starts with for a cell. */
export function editText(v: Cell): string {
  if (v === null) return "";
  return cellFullText(v);
}

/** Whether an edited value is the original one ("5" typed over 5 counts as unchanged). */
export function sameCell(a: Cell, b: Cell): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== "object" && typeof b !== "object") return String(a) === String(b);
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The kind of a MongoDB value (Extended JSON), for colouring and the filter editor. */
export function extJsonKind(v: unknown): ColKind {
  if (v === null || v === undefined) return "other";
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "string") return "text";
  if (Array.isArray(v)) return "json";
  const o = v as Record<string, unknown>;
  if ("$oid" in o) return "objectid";
  if ("$date" in o || "$timestamp" in o) return "time";
  if ("$numberLong" in o || "$numberDecimal" in o || "$numberDouble" in o || "$numberInt" in o) return "number";
  if ("$binary" in o || "$uuid" in o) return "binary";
  return "json";
}

/** The kind most values have (others and nulls ignored); "other" when they disagree. */
export function commonKind(kinds: ColKind[]): ColKind {
  const seen = kinds.filter((k) => k !== "other");
  if (!seen.length) return "other";
  return seen.every((k) => k === seen[0]) ? seen[0] : "other";
}

/** The kind a cell is coloured as: its column's, or for untyped columns its own value's. */
export function cellKind(columnKind: ColKind, v: Cell): ColKind {
  if (columnKind !== "other" || v === null) return columnKind;
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "object" && !Array.isArray(v) && typeof (v as { $bin?: unknown }).$bin === "string") return "binary";
  return "other";
}
