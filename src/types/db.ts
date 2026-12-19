// Database pane types (Rust `src-tauri/src/db/model.rs`).

/** A cell: JSON scalars, or an object for binary / cut text (Rust `db/value.rs`). */
export type Cell = null | boolean | number | string | CellObject | Cell[];
export interface CellObject {
  $bin?: string;
  $text?: string;
  len?: number;
  cut?: boolean;
  [key: string]: unknown;
}

/** "objectid" is the frontend's own (MongoDB ObjectIds); the backend sends the others. */
export type ColKind = "number" | "bool" | "text" | "binary" | "json" | "time" | "objectid" | "other";

export interface DbColumn {
  name: string;
  dbType: string;
  kind: ColKind;
}

/** What a table grid knows about a column beyond the result set (header comment, hover card). */
export interface HeaderColumnInfo {
  /** The declared type (`varchar(255)`, `int unsigned`). */
  type: string;
  comment?: string;
  indexes: { name: string; role: "primary" | "unique" | "index"; columns: string[] }[];
}

export interface ResultSet {
  columns: DbColumn[];
  rows: Cell[][];
  affected?: number;
  truncated: boolean;
}

export interface TableRef {
  database: string;
  schema: string;
  name: string;
  /** "table" | "view" | "collection" */
  kind?: string;
}

export interface TreeNode {
  name: string;
  kind: "database" | "schema" | "table" | "view" | "collection" | "keyspace";
  leaf: boolean;
  detail?: string;
}

export interface ColumnInfo {
  name: string;
  dbType: string;
  nullable: boolean;
  default?: string;
  key: boolean;
  auto: boolean;
  comment?: string;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
}

export interface TableInfo {
  kind: string;
  columns: ColumnInfo[];
  rowKey: string[];
  rowid: boolean;
  indexes: IndexInfo[];
  ddl?: string;
  /** "engine" | "view" | "noKey" | "readOnly" */
  readOnlyReason?: string;
}

export interface DbInfo {
  engine: string;
  variant: string;
  version: string;
  database: string;
  readOnly: boolean;
  schemas: boolean;
  editable: boolean;
  /** The saved SSH session gone through (`SessionConfig.via`) and how it was reached (`utils/apiRoute.ts` `viaRouteText`). */
  route?: import("./domain").ViaRoute;
}

export interface BrowseRequest {
  table: TableRef;
  filter: string;
  order: [string, boolean][];
  offset: number;
  limit: number;
  rowid: boolean;
}

export type QueryEvent =
  | { type: "start"; index: number; start: number; end: number }
  | { type: "result"; index: number; results: ResultSet[]; ms: number }
  | { type: "error"; index: number; message: string; ms: number }
  | { type: "done"; ms: number; cancelled: boolean };

export interface StmtInfo {
  start: number;
  end: number;
  kind: "query" | "write" | "ddl" | "tx" | "session" | "other";
  risk?: "drop" | "truncate" | "noWhere";
  tx?: "begin" | "commit" | "rollback";
}

export type RowEdit =
  | { op: "update"; key: Record<string, Cell>; set: Record<string, Cell> }
  | { op: "insert"; values: Record<string, Cell> }
  | { op: "delete"; key: Record<string, Cell> };

export type Progress =
  | { type: "rows"; done: number; failed: number }
  | { type: "statement"; index: number; total: number; failed: number; error?: string | null };

export type ExportFormat = "csv" | "tsv" | "json" | "xlsx" | "sql";

export interface ExportOptions {
  format: ExportFormat;
  bom: boolean;
  header: boolean;
  nullText: string;
  tableName: string;
  /** At most this many rows; 0 for all. */
  maxRows: number;
}

export type ExportSource =
  | { kind: "query"; sql: string; database: string }
  | { kind: "table"; request: BrowseRequest; key: string[] }
  | { kind: "mongo"; request: MongoFind };

export interface CsvPreview {
  delimiter: string;
  headers: string[];
  rows: string[][];
  total: number;
}

export interface ScriptResult {
  total: number;
  failed: number;
  errors: [number, string][];
}

// ---- Redis
export interface RedisKey {
  key: Cell;
  type: string;
  /** Milliseconds; -1 no expiry, -2 gone. */
  ttl: number;
}

export interface RedisScanPage {
  cursor: string;
  keys: RedisKey[];
}

export interface RedisValue {
  type: string;
  ttl: number;
  len: number;
  value: unknown;
  truncated: boolean;
}

export type RedisWrite =
  | { op: "set"; key: Cell; value: Cell; ttl?: number | null }
  | { op: "hset"; key: Cell; field: Cell; value: Cell }
  | { op: "hdel"; key: Cell; field: Cell }
  | { op: "lset"; key: Cell; index: number; value: Cell }
  | { op: "rpush"; key: Cell; value: Cell }
  | { op: "lrem"; key: Cell; value: Cell }
  | { op: "sadd"; key: Cell; member: Cell }
  | { op: "srem"; key: Cell; member: Cell }
  | { op: "zadd"; key: Cell; member: Cell; score: number }
  | { op: "zrem"; key: Cell; member: Cell }
  | { op: "xadd"; key: Cell; fields: [Cell, Cell][] }
  | { op: "xdel"; key: Cell; id: string }
  | { op: "del"; key: Cell }
  | { op: "rename"; key: Cell; to: Cell }
  | { op: "expire"; key: Cell; ttl: number };

// ---- MongoDB
export interface MongoFind {
  database: string;
  collection: string;
  filter: string;
  sort: string;
  projection: string;
  skip: number;
  limit: number;
}

export interface MongoDocs {
  docs: Record<string, unknown>[];
  hasMore: boolean;
}

export type MongoWrite =
  | { op: "insert"; doc: unknown }
  | { op: "replace"; id: unknown; doc: unknown }
  | { op: "delete"; id: unknown }
  /** One field (dotted path) of a document; `value` is its Extended JSON text. */
  | { op: "set"; id: unknown; field: string; value: string }
  /** Several fields of one document: `set` is Extended JSON text of { "a.b": value, … }. */
  | { op: "update"; id: unknown; set: string }
  | { op: "dropCollection" };

/** Options of a MongoDB import (Rust `mongo_import::MongoImportOptions`). */
export interface MongoImportOptions {
  /** "json", "csv", or "" to tell from the file. */
  format: string;
  delimiter: string;
  header: boolean;
  /** CSV: the field each column goes to (null skips it); empty: the headers. */
  fields: (string | null)[];
  /** CSV: numbers, booleans, dates, ObjectIds and JSON text read as such. */
  infer: boolean;
  /** CSV: an empty field is left out ("skip"), null ("null") or "" ("text"). */
  empty: "skip" | "null" | "text";
}

export type MongoImportPreview =
  | { format: "json"; total: number; docs: unknown[] }
  | { format: "csv"; delimiter: string; headers: string[]; rows: string[][]; total: number };
