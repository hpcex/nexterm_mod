// Database pane commands (src-tauri/src/db/commands.rs).
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./backend";
import type { SessionConfig } from "../types/domain";
import type {
  MongoImportOptions,
  MongoImportPreview,
  BrowseRequest,
  Cell,
  CsvPreview,
  DbInfo,
  ExportOptions,
  ExportSource,
  MongoDocs,
  MongoFind,
  MongoWrite,
  Progress,
  QueryEvent,
  RedisScanPage,
  RedisValue,
  RedisWrite,
  ResultSet,
  RowEdit,
  ScriptResult,
  StmtInfo,
  TableInfo,
  TableRef,
  TreeNode,
} from "../types/db";

function need(): void {
  if (!isTauriRuntime()) throw new Error("This needs the Nexterm app.");
}

/** Connect attempts, increasing across reloads: the backend installs only the newest. */
let attemptSeq = Date.now() * 1000;

export const db = {
  async connect(instanceId: string, session: SessionConfig): Promise<DbInfo> {
    need();
    return invoke<DbInfo>("db_connect", { instanceId, session, attempt: ++attemptSeq });
  },
  /** An MCP agent changed the schema or data of a pane (its object tree reloads). */
  onSchemaChanged(handler: (instanceId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return Promise.resolve(() => undefined);
    return listen<{ instanceId: string }>("db-schema-changed", (e) => handler(e.payload.instanceId));
  },
  disconnect(instanceId: string): void {
    if (isTauriRuntime()) void invoke("db_disconnect", { instanceId }).catch(() => undefined);
  },
  tree(instanceId: string, path: string[]): Promise<TreeNode[]> {
    need();
    return invoke("db_tree", { instanceId, path });
  },
  /** Size and counts of a tree node (`path` to it, its `kind`), for the information panel. */
  objectInfo(instanceId: string, path: string[], kind: string): Promise<{ key: string; value: unknown }[]> {
    need();
    return invoke("db_object_info", { instanceId, path, kind });
  },
  /** Every table / view / collection of a database (or of one schema), with its details, for the objects tab. */
  objectList(instanceId: string, database: string, schema: string): Promise<Record<string, unknown>[]> {
    need();
    return invoke("db_object_list", { instanceId, database, schema });
  },
  tableInfo(instanceId: string, table: TableRef): Promise<TableInfo> {
    need();
    return invoke("db_table_info", { instanceId, table });
  },
  /** With `execId` the query can be stopped with `cancel`. */
  browse(instanceId: string, request: BrowseRequest, key: string[], execId?: string): Promise<ResultSet> {
    need();
    return invoke("db_browse", { instanceId, request, key, execId });
  },
  count(instanceId: string, table: TableRef, filter: string): Promise<number> {
    need();
    return invoke("db_count", { instanceId, table, filter });
  },
  distinct(instanceId: string, table: TableRef, column: string, search: string): Promise<Cell[]> {
    need();
    return invoke("db_distinct", { instanceId, table, column, search });
  },
  mongoDistinct(instanceId: string, database: string, collection: string, field: string, search: string): Promise<unknown[]> {
    need();
    return invoke("db_mongo_distinct", { instanceId, database, collection, field, search });
  },
  completion(instanceId: string, database: string, schema: string): Promise<{ name: string; kind: string; columns: string[] }[]> {
    need();
    return invoke("db_completion", { instanceId, database, schema });
  },
  readText(path: string): Promise<string> {
    need();
    return invoke("db_read_text", { path });
  },
  splitSql(instanceId: string, sql: string): Promise<StmtInfo[]> {
    need();
    return invoke("db_split_sql", { instanceId, sql });
  },
  /** Run a script; events arrive on `onEvent`, the promise ends after the last one. */
  async run(
    instanceId: string,
    args: { tabId: string; execId: string; sql: string; database: string; maxRows: number },
    onEvent: (e: QueryEvent) => void
  ): Promise<void> {
    need();
    const channel = new Channel<QueryEvent>(onEvent);
    await invoke("db_run", { instanceId, ...args, channel });
  },
  cancel(instanceId: string, execId: string): void {
    if (isTauriRuntime()) void invoke("db_cancel", { instanceId, execId }).catch(() => undefined);
  },
  tabClose(instanceId: string, tabId: string): void {
    if (isTauriRuntime()) void invoke("db_tab_close", { instanceId, tabId }).catch(() => undefined);
  },
  editPreview(instanceId: string, table: TableRef, edits: RowEdit[]): Promise<string[]> {
    need();
    return invoke("db_edit_preview", { instanceId, table, edits });
  },
  editApply(instanceId: string, table: TableRef, edits: RowEdit[]): Promise<number> {
    need();
    return invoke("db_edit_apply", { instanceId, table, edits });
  },
  exportData(
    instanceId: string,
    args: { execId: string; source: ExportSource; path: string; options: ExportOptions },
    onProgress: (p: Progress) => void
  ): Promise<number> {
    need();
    return invoke("db_export", { instanceId, ...args, channel: new Channel<Progress>(onProgress) });
  },
  importPreview(path: string, options: { delimiter: string; header: boolean }): Promise<CsvPreview> {
    need();
    return invoke("db_import_preview", { path, options });
  },
  importCsv(
    instanceId: string,
    table: TableRef,
    path: string,
    options: { delimiter: string; header: boolean; mapping: (string | null)[]; emptyNull: boolean },
    onProgress: (p: Progress) => void
  ): Promise<number> {
    need();
    return invoke("db_import_csv", { instanceId, table, path, options, channel: new Channel<Progress>(onProgress) });
  },
  mongoImportPreview(path: string, options: MongoImportOptions): Promise<MongoImportPreview> {
    need();
    return invoke("db_mongo_import_preview", { path, options });
  },
  mongoImport(instanceId: string, database: string, collection: string, path: string, options: MongoImportOptions, onProgress: (p: Progress) => void): Promise<number> {
    need();
    return invoke("db_mongo_import", { instanceId, database, collection, path, options, channel: new Channel<Progress>(onProgress) });
  },
  runFile(
    instanceId: string,
    args: { tabId: string; execId: string; path: string; database: string; stopOnError: boolean },
    onProgress: (p: Progress) => void
  ): Promise<ScriptResult> {
    need();
    return invoke("db_run_file", { instanceId, ...args, channel: new Channel<Progress>(onProgress) });
  },

  redisScan(instanceId: string, db: number, cursor: string, pattern: string, kind: string, count: number): Promise<RedisScanPage> {
    need();
    return invoke("db_redis_scan", { instanceId, db, cursor, pattern, kind, count });
  },
  redisKey(instanceId: string, db: number, key: Cell): Promise<RedisValue> {
    need();
    return invoke("db_redis_key", { instanceId, db, key });
  },
  redisWrite(instanceId: string, db: number, op: RedisWrite): Promise<void> {
    need();
    return invoke("db_redis_write", { instanceId, db, op });
  },
  redisCommand(instanceId: string, db: number, line: string): Promise<unknown> {
    need();
    return invoke("db_redis_command", { instanceId, db, line });
  },

  mongoFind(instanceId: string, request: MongoFind, execId?: string): Promise<MongoDocs> {
    need();
    return invoke("db_mongo_find", { instanceId, request, execId });
  },
  mongoCount(instanceId: string, database: string, collection: string, filter: string): Promise<number> {
    need();
    return invoke("db_mongo_count", { instanceId, database, collection, filter });
  },
  mongoAggregate(instanceId: string, database: string, collection: string, pipeline: string, limit: number): Promise<MongoDocs> {
    need();
    return invoke("db_mongo_aggregate", { instanceId, database, collection, pipeline, limit });
  },
  mongoWrite(instanceId: string, database: string, collection: string, op: MongoWrite): Promise<unknown> {
    need();
    return invoke("db_mongo_write", { instanceId, database, collection, op });
  },
  mongoCommand(instanceId: string, database: string, command: string): Promise<unknown> {
    need();
    return invoke("db_mongo_command", { instanceId, database, command });
  },
};
