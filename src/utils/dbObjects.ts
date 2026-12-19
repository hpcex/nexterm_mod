// The objects tab of a database pane: every table / view / collection of a database (or
// schema) with its details (Rust `db_object_list`).
import { numberOf } from "./dbMongo";

/** One object: `name`, `kind`, maybe `schema`; the rest are information-panel keys. */
export type DbObjectRow = Record<string, unknown> & { name: string; kind: string; schema?: string };

/** Columns in the order they are shown; any other key the backend sends goes before `comment`. */
const ORDER = [
  "name",
  "schema",
  "type",
  "engine",
  "rows",
  "rows_estimate",
  "documents",
  "total_size",
  "data_size",
  "index_size",
  "storage_size",
  "avg_size",
  "columns",
  "indexes",
  "auto_increment",
  "capped",
  "owner",
  "collation",
  "created",
  "updated",
];

/** Keys that are not columns (the kind is the row's icon). */
const HIDDEN = new Set(["kind"]);

/** Keys whose values are numbers: right-aligned, sorted as numbers. */
export const NUMERIC_KEYS = new Set([
  "rows",
  "rows_estimate",
  "documents",
  "total_size",
  "data_size",
  "index_size",
  "storage_size",
  "avg_size",
  "columns",
  "indexes",
  "auto_increment",
]);

/**
 * The columns to show: the keys any row has, in a fixed order (name first, comment last).
 * `schema` only when the rows span more than one schema.
 */
export function objectColumns(rows: DbObjectRow[]): string[] {
  const seen = new Set<string>(["name"]);
  for (const r of rows) for (const k of Object.keys(r)) if (!HIDDEN.has(k)) seen.add(k);
  if (new Set(rows.map((r) => r.schema ?? "")).size <= 1) seen.delete("schema");
  const known = ORDER.filter((k) => seen.has(k));
  const rest = [...seen].filter((k) => !ORDER.includes(k) && k !== "comment").sort();
  return [...known, ...rest, ...(seen.has("comment") ? ["comment"] : [])];
}

function sortValue(key: string, v: unknown): number | string | null {
  if (v === null || v === undefined || v === "") return null;
  if (NUMERIC_KEYS.has(key)) {
    const n = typeof v === "string" ? Number(v) : numberOf(v);
    return Number.isFinite(n) ? n : null;
  }
  return typeof v === "string" ? v.toLowerCase() : String(v);
}

/** Sorted copy; empty values last in both directions. */
export function sortObjects(rows: DbObjectRow[], key: string, desc: boolean): DbObjectRow[] {
  return rows
    .map((r, i) => ({ r, i, v: sortValue(key, r[key]) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1;
      const c = typeof a.v === "number" && typeof b.v === "number" ? a.v - b.v : String(a.v).localeCompare(String(b.v));
      return (desc ? -c : c) || a.i - b.i;
    })
    .map((x) => x.r);
}

/** Rows whose name (or comment) contains the text, case-insensitively. */
export function filterObjects(rows: DbObjectRow[], text: string): DbObjectRow[] {
  const q = text.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) => r.name.toLowerCase().includes(q) || (typeof r.comment === "string" && r.comment.toLowerCase().includes(q)));
}

/** How many of each kind, for the status line. */
export function objectCounts(rows: DbObjectRow[]): { tables: number; views: number; collections: number } {
  const c = { tables: 0, views: 0, collections: 0 };
  for (const r of rows) {
    if (r.kind === "view") c.views++;
    else if (r.kind === "collection") c.collections++;
    else c.tables++;
  }
  return c;
}
