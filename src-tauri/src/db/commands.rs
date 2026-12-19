//! `#[tauri::command]`s of database panes (`services/db.ts`). Errors are display text.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use super::config::Engine;
use super::model::{BrowseRequest, DbInfo, IndexInfo, Progress, QueryEvent, ResultSet, RowEdit, TableInfo, TableRef, TreeNode};
use super::sqltext::{self, Info};
use super::transfer::{self, CsvOptions, CsvPreview, ExportOptions, Exporter, ImportOptions};
use super::{dialect, edit, mongo, mongo_import, redis, sql, PaneDb};
use crate::manager::{TauriSink, TerminalSink};
use crate::models::SessionConfig;
use crate::AppContext;

type R<T> = Result<T, String>;

pub(crate) fn err(e: anyhow::Error) -> String {
    tidy_error(&format!("{e:#}"))
}

/// MongoDB driver errors end in the labels and a dump of the server's raw reply; the message
/// before them says everything ("Kind: Command failed: Error code 67 (CannotCreateIndex): …").
fn tidy_error(text: &str) -> String {
    let cut = [", labels: {", ", labels: Some("].iter().filter_map(|m| text.find(m)).min();
    let t = match cut {
        Some(i) => &text[..i],
        None => text,
    };
    t.strip_prefix("Kind: ").unwrap_or(t).to_string()
}

#[cfg(test)]
mod error_tests {
    #[test]
    fn tidies_driver_errors() {
        let raw = r#"Kind: Command failed: Error code 67 (CannotCreateIndex): TTL indexes are single-field indexes, labels: {}, source: None, server response: Some(RawDocumentBuf { data: "fd00" })"#;
        assert_eq!(super::tidy_error(raw), "Command failed: Error code 67 (CannotCreateIndex): TTL indexes are single-field indexes");
        assert_eq!(super::tidy_error("plain"), "plain");
    }
}

fn pane(ctx: &AppContext, instance_id: &str) -> R<Arc<PaneDb>> {
    ctx.databases.get(instance_id)
}

#[tauri::command]
/// `attempt`: increases with every connect of a pane (the newest one wins).
#[allow(clippy::too_many_arguments)]
pub async fn db_connect(window: tauri::WebviewWindow, app: AppHandle, ctx: State<'_, AppContext>, instance_id: String, mut session: SessionConfig, attempt: u64) -> R<DbInfo> {
    if let Some(password) = crate::plugin_http::take_ssh_password(window.label(), &session.id, &session.host, session.port, &session.username) {
        session.password = Some(password);
        session.credential_id = None;
    }
    let sink: Arc<dyn TerminalSink> = Arc::new(TauriSink { app });
    ctx.apply_credentials(&instance_id, &mut session, sink.as_ref())?;
    ctx.databases.connect_attempt(&instance_id, session, sink, attempt).await.map_err(err)
}

#[tauri::command]
pub fn db_disconnect(ctx: State<'_, AppContext>, instance_id: String) {
    ctx.databases.disconnect(&instance_id);
}

#[tauri::command]
pub async fn db_tree(ctx: State<'_, AppContext>, instance_id: String, path: Vec<String>) -> R<Vec<TreeNode>> {
    let p = pane(&ctx, &instance_id)?;
    tree_of(&p, &path).await
}

/// Children of a node of the object tree (`path` to it; empty: the top level).
pub(crate) async fn tree_of(p: &PaneDb, path: &[String]) -> R<Vec<TreeNode>> {
    match p.engine() {
        Engine::Redis => match p.redis.lock().await.as_mut() {
            Some(c) if path.is_empty() => c.databases().await.map_err(err),
            _ => Ok(Vec::new()),
        },
        Engine::Mongodb => {
            let client = p.mongo.as_ref().ok_or("未连接")?;
            match path {
                [] => mongo::databases(client).await.map_err(err),
                [db] => mongo::collections(client, db).await.map_err(err),
                _ => Ok(Vec::new()),
            }
        }
        engine => {
            // PostgreSQL lists a database's schemas and tables over a connection to it.
            let db = if engine == Engine::Postgres { path.first().cloned().unwrap_or_default() } else { String::new() };
            let mut g = p.conn("meta", &db).await.map_err(err)?;
            sql::tree(g.conn(), engine, path).await.map_err(err)
        }
    }
}

/// One line of the information panel: a key the frontend names (`rows`, `total_size`, …) and its value.
#[derive(Serialize, Debug, PartialEq)]
pub struct InfoItem {
    pub key: String,
    pub value: Value,
}

/// Fields of `dbStats` / `collStats` the information panel shows, under the panel's keys.
const MONGO_DB_INFO: &[(&str, &str)] = &[
    ("collections", "collections"),
    ("views", "views"),
    ("objects", "documents"),
    ("dataSize", "data_size"),
    ("storageSize", "storage_size"),
    ("indexes", "indexes"),
    ("indexSize", "index_size"),
    ("avgObjSize", "avg_size"),
];
const MONGO_COLL_INFO: &[(&str, &str)] = &[
    ("count", "documents"),
    ("size", "data_size"),
    ("storageSize", "storage_size"),
    ("avgObjSize", "avg_size"),
    ("nindexes", "indexes"),
    ("totalIndexSize", "index_size"),
    ("capped", "capped"),
];

/// The first row of a catalog query as panel lines (empty values left out).
fn info_items(set: &ResultSet) -> Vec<InfoItem> {
    let Some(row) = set.rows.first() else { return Vec::new() };
    set.columns
        .iter()
        .zip(row)
        .filter(|(_, v)| !v.is_null() && v.as_str() != Some(""))
        .map(|(c, v)| InfoItem { key: c.name.to_lowercase(), value: v.clone() })
        .collect()
}

/// Size and counts of what is selected in the object tree. `path` is the tree path of the
/// node (`[db]`, `[db, schema]`, `[db, (schema,) table]`), `kind` its kind.
#[tauri::command]
pub async fn db_object_info(ctx: State<'_, AppContext>, instance_id: String, path: Vec<String>, kind: String) -> R<Vec<InfoItem>> {
    let p = pane(&ctx, &instance_id)?;
    let engine = p.engine();
    match engine {
        Engine::Redis => Ok(Vec::new()),
        Engine::Mongodb => {
            let client = p.mongo.as_ref().ok_or("未连接")?;
            let (db, cmd, keys) = match path.as_slice() {
                [db] => (db, mongodb::bson::doc! {"dbStats": 1}, MONGO_DB_INFO),
                [db, coll] => (db, mongodb::bson::doc! {"collStats": coll.as_str()}, MONGO_COLL_INFO),
                _ => return Ok(Vec::new()),
            };
            let reply = client.database(db).run_command(cmd).await.map_err(|e| err(e.into()))?;
            Ok(keys.iter().filter_map(|(k, name)| reply.get(*k).map(|v| InfoItem { key: (*name).into(), value: mongo::plain(v) })).collect())
        }
        _ => {
            let schemas = matches!(engine, Engine::Postgres | Engine::Sqlserver);
            let (db, schema, name) = match (kind.as_str(), path.as_slice()) {
                ("database", [db]) => (db.as_str(), "", ""),
                ("schema", [db, s]) => (db.as_str(), s.as_str(), ""),
                (_, [db, s, t]) if schemas => (db.as_str(), s.as_str(), t.as_str()),
                (_, [db, t]) if !schemas => (db.as_str(), "", t.as_str()),
                _ => return Ok(Vec::new()),
            };
            let Some(sql) = dialect::object_info(engine, &kind, db, schema, name) else { return Ok(Vec::new()) };
            let meta = if engine == Engine::Postgres { db.to_string() } else { String::new() };
            let mut g = p.conn("meta", &meta).await.map_err(err)?;
            let set = g.conn().query(&sql).await.map_err(err)?;
            Ok(info_items(&set))
        }
    }
}

/// Rows of a catalog query as objects keyed by lower-case column name (empty values left out).
fn object_rows(set: &ResultSet) -> Vec<serde_json::Map<String, Value>> {
    let names: Vec<String> = set.columns.iter().map(|c| c.name.to_lowercase()).collect();
    set.rows
        .iter()
        .map(|row| names.iter().zip(row).filter(|(_, v)| !v.is_null() && v.as_str() != Some("")).map(|(k, v)| (k.clone(), v.clone())).collect())
        .collect()
}

/// Every table / view (collection) of a database, or of one schema, with its details: what
/// the objects tab lists when a database or schema is selected in the tree. Each object has
/// `name`, `kind` and, with schemas, `schema`; the rest are keys of the information panel.
#[tauri::command]
pub async fn db_object_list(ctx: State<'_, AppContext>, instance_id: String, database: String, schema: String) -> R<Vec<serde_json::Map<String, Value>>> {
    use futures_util::StreamExt;
    let p = pane(&ctx, &instance_id)?;
    let engine = p.engine();
    match engine {
        Engine::Redis => Ok(Vec::new()),
        Engine::Mongodb => {
            let client = p.mongo.as_ref().ok_or("未连接")?.clone();
            let list = mongo::collections(&client, &database).await.map_err(err)?;
            let handle = client.database(&database);
            let stats = futures_util::stream::iter(list)
                .map(|node| {
                    let handle = handle.clone();
                    async move {
                        let mut row = serde_json::Map::new();
                        row.insert("name".into(), Value::String(node.name.clone()));
                        row.insert("kind".into(), Value::String(node.kind.to_string()));
                        if node.kind == "collection" {
                            // A collection the user may not read the stats of still gets listed.
                            if let Ok(reply) = handle.run_command(mongodb::bson::doc! {"collStats": node.name.as_str()}).await {
                                for (k, name) in MONGO_COLL_INFO {
                                    if let Some(v) = reply.get(*k) {
                                        row.insert((*name).into(), mongo::plain(v));
                                    }
                                }
                            }
                        }
                        row
                    }
                })
                .buffered(8)
                .collect::<Vec<_>>()
                .await;
            Ok(stats)
        }
        _ => {
            let Some(sql) = dialect::object_list(engine, &database, &schema) else { return Ok(Vec::new()) };
            let meta = if engine == Engine::Postgres { database.clone() } else { String::new() };
            let mut g = p.conn("meta", &meta).await.map_err(err)?;
            let set = g.conn().query(&sql).await.map_err(err)?;
            Ok(object_rows(&set))
        }
    }
}

fn meta_db(p: &PaneDb, t: &TableRef) -> String {
    if p.engine() == Engine::Postgres { t.database.clone() } else { String::new() }
}

pub(crate) async fn table_info_of(p: &PaneDb, table: &TableRef) -> R<TableInfo> {
    if p.engine() == Engine::Mongodb {
        let client = p.mongo.as_ref().ok_or("未连接")?;
        let ix = mongo::indexes(client, &table.database, &table.name).await.map_err(err)?;
        let indexes = ix
            .iter()
            .map(|i| IndexInfo {
                name: i["name"].as_str().unwrap_or_default().to_string(),
                columns: i["keys"].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default(),
                unique: i["unique"].as_bool().unwrap_or(false),
                primary: i["name"] == "_id_",
            })
            .collect();
        return Ok(TableInfo { kind: "collection".into(), indexes, row_key: vec!["_id".into()], ..Default::default() });
    }
    let mut g = p.conn("meta", &meta_db(p, table)).await.map_err(err)?;
    let mut info = sql::table_info(g.conn(), p.engine(), &p.ctx.opts.variant, table).await.map_err(err)?;
    if p.ctx.opts.read_only && info.read_only_reason.is_none() {
        info.read_only_reason = Some("readOnly".into());
    }
    Ok(info)
}

#[tauri::command]
pub async fn db_table_info(ctx: State<'_, AppContext>, instance_id: String, table: TableRef) -> R<TableInfo> {
    let p = pane(&ctx, &instance_id)?;
    table_info_of(&p, &table).await
}

#[tauri::command]
pub async fn db_browse(ctx: State<'_, AppContext>, instance_id: String, request: BrowseRequest, key: Vec<String>, exec_id: Option<String>) -> R<ResultSet> {
    let p = pane(&ctx, &instance_id)?;
    let engine = p.engine();
    if !engine.is_sql() {
        return Err("not a SQL database".into());
    }
    let sql = dialect::browse(engine, &request, &key);
    let mut g = p.conn("meta", &meta_db(&p, &request.table)).await.map_err(err)?;
    let limit = if request.limit == 0 { dialect::BROWSE_ALL } else { request.limit.clamp(1, dialect::BROWSE_ALL) } as usize;
    let Some(exec_id) = exec_id else {
        return g.conn().query_limited(&sql, limit).await.map_err(err);
    };
    // With an id the query can be cancelled (db_cancel).
    let token = p.register(&exec_id);
    let sets = p.run_on(&mut g, &exec_id, &token, &sql, limit).await;
    p.unregister(&exec_id);
    Ok(sets.map_err(err)?.into_iter().find(|r| !r.columns.is_empty()).unwrap_or_default())
}

#[tauri::command]
pub async fn db_count(ctx: State<'_, AppContext>, instance_id: String, table: TableRef, filter: String) -> R<u64> {
    let p = pane(&ctx, &instance_id)?;
    let mut g = p.conn("meta", &meta_db(&p, &table)).await.map_err(err)?;
    let set = g.conn().query(&dialect::count(p.engine(), &table, &filter)).await.map_err(err)?;
    let n = set.texts(0).into_iter().next().unwrap_or_default();
    n.parse::<u64>().map_err(|_| format!("无法读取行数：{n}"))
}

/// Values of a column for the filter editor (distinct, matching `search`).
#[tauri::command]
pub async fn db_distinct(ctx: State<'_, AppContext>, instance_id: String, table: TableRef, column: String, search: String) -> R<Vec<Value>> {
    let p = pane(&ctx, &instance_id)?;
    if !p.engine().is_sql() {
        return Err("not a SQL database".into());
    }
    let mut g = p.conn("meta", &meta_db(&p, &table)).await.map_err(err)?;
    let set = g.conn().query_limited(&dialect::distinct(p.engine(), &table, &column, &search, 200), 200).await.map_err(err)?;
    Ok(set.rows.into_iter().filter_map(|r| r.into_iter().next()).collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionTable {
    name: String,
    kind: String,
    columns: Vec<String>,
}

/// Tables and their columns of a database / schema, for editor completion.
#[tauri::command]
pub async fn db_completion(ctx: State<'_, AppContext>, instance_id: String, database: String, schema: String) -> R<Vec<CompletionTable>> {
    let p = pane(&ctx, &instance_id)?;
    let engine = p.engine();
    if !engine.is_sql() {
        return Ok(Vec::new());
    }
    let db = if database.is_empty() { p.info.database.clone() } else { database };
    let sql = dialect::schema_columns(engine, &db, &schema);
    let meta = if engine == Engine::Postgres { db.clone() } else { String::new() };
    let mut g = p.conn("meta", &meta).await.map_err(err)?;
    let set = g.conn().query(&sql).await.map_err(err)?;
    let mut out: Vec<CompletionTable> = Vec::new();
    for r in &set.rows {
        let (t, c, k) = (super::model::text(r.first()), super::model::text(r.get(1)), super::model::text(r.get(2)));
        match out.last_mut().filter(|x| x.name == t) {
            Some(x) => x.columns.push(c),
            None => out.push(CompletionTable { name: t, kind: k, columns: vec![c] }),
        }
    }
    Ok(out)
}

/// A text file (an `.sql` script opened in the editor), decoded like imported files.
#[tauri::command]
pub async fn db_read_text(path: String) -> R<String> {
    let raw = tokio::fs::read(&path).await.map_err(|e| format!("无法读取 {path}：{e}"))?;
    if raw.len() > 32 << 20 {
        return Err("文件太大（超过 32 MB），请用“运行 SQL 文件”".into());
    }
    Ok(crate::importer::decode_text(&raw))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StmtInfo {
    /// UTF-16 offsets into the script.
    start: usize,
    end: usize,
    #[serde(flatten)]
    info: Info,
}

fn split_info(engine: Engine, sql: &str) -> Vec<StmtInfo> {
    sqltext::split(sql, engine)
        .into_iter()
        .map(|s| StmtInfo {
            start: sqltext::utf16_offset(sql, s.start),
            end: sqltext::utf16_offset(sql, s.end),
            info: sqltext::classify(s.text(sql), engine),
        })
        .collect()
}

/// Statements of an editor script (for "run the statement at the cursor" and confirmations).
#[tauri::command]
pub fn db_split_sql(ctx: State<'_, AppContext>, instance_id: String, sql: String) -> R<Vec<StmtInfo>> {
    let p = pane(&ctx, &instance_id)?;
    Ok(split_info(p.engine(), &sql))
}

fn tab_slot(tab_id: &str) -> String {
    format!("tab:{tab_id}")
}

/// Run a script statement by statement on the editor tab's connection, reporting each on
/// `channel`. Stops at the first error.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_run(
    ctx: State<'_, AppContext>,
    instance_id: String,
    tab_id: String,
    exec_id: String,
    sql: String,
    database: String,
    max_rows: usize,
    channel: Channel<QueryEvent>,
) -> R<()> {
    let p = pane(&ctx, &instance_id)?;
    let engine = p.engine();
    if !engine.is_sql() {
        return Err("not a SQL database".into());
    }
    let started = Instant::now();
    let token = p.register(&exec_id);
    let stmts = sqltext::split(&sql, engine);
    let max_rows = max_rows.clamp(1, 100_000);
    let mut cancelled = false;
    let result: R<()> = async {
        let mut g = p.conn(&tab_slot(&tab_id), &database).await.map_err(err)?;
        for (index, s) in stmts.iter().enumerate() {
            if token.is_cancelled() {
                cancelled = true;
                break;
            }
            let text = s.text(&sql);
            let _ = channel.send(QueryEvent::Start { index, start: sqltext::utf16_offset(&sql, s.start), end: sqltext::utf16_offset(&sql, s.end) });
            let t = Instant::now();
            let info = sqltext::classify(text, engine);
            if p.ctx.opts.read_only && !sqltext::allowed_read_only(&info) {
                let _ = channel.send(QueryEvent::Error { index, message: "只读会话不能执行修改数据或结构的语句".into(), ms: 0 });
                break;
            }
            match p.run_on(&mut g, &exec_id, &token, text, max_rows).await {
                Ok(results) => {
                    let _ = channel.send(QueryEvent::Result { index, results, ms: t.elapsed().as_millis() as u64 });
                }
                Err(e) => {
                    cancelled = token.is_cancelled();
                    let _ = channel.send(QueryEvent::Error { index, message: err(e), ms: t.elapsed().as_millis() as u64 });
                    break;
                }
            }
            if !g.is_open() {
                break;
            }
        }
        Ok(())
    }
    .await;
    p.unregister(&exec_id);
    let _ = channel.send(QueryEvent::Done { ms: started.elapsed().as_millis() as u64, cancelled });
    result
}

#[tauri::command]
pub fn db_cancel(ctx: State<'_, AppContext>, instance_id: String, exec_id: String) {
    if let Ok(p) = pane(&ctx, &instance_id) {
        p.cancel(&exec_id);
    }
}

#[tauri::command]
pub fn db_tab_close(ctx: State<'_, AppContext>, instance_id: String, tab_id: String) {
    if let Ok(p) = pane(&ctx, &instance_id) {
        p.drop_slot(&tab_slot(&tab_id));
    }
}

fn column_types(info: &TableInfo) -> HashMap<String, String> {
    info.columns.iter().map(|c| (c.name.clone(), c.db_type.clone())).collect()
}

async fn planned(p: &PaneDb, table: &TableRef, edits: &[RowEdit]) -> R<(Vec<edit::Planned>, TableInfo)> {
    if !p.info.editable {
        return Err(if p.ctx.opts.read_only { "只读会话不能修改数据".into() } else { "这种数据库不支持在表格里修改".into() });
    }
    let info = table_info_of(p, table).await?;
    let types = if p.engine() == Engine::Postgres { column_types(&info) } else { HashMap::new() };
    Ok((edit::plan(p.engine(), table, &types, edits).map_err(err)?, info))
}

#[tauri::command]
pub async fn db_edit_preview(ctx: State<'_, AppContext>, instance_id: String, table: TableRef, edits: Vec<RowEdit>) -> R<Vec<String>> {
    let p = pane(&ctx, &instance_id)?;
    let (planned, _) = planned(&p, &table, &edits).await?;
    Ok(planned.into_iter().map(|p| p.preview).collect())
}

#[tauri::command]
pub async fn db_edit_apply(ctx: State<'_, AppContext>, instance_id: String, table: TableRef, edits: Vec<RowEdit>) -> R<u64> {
    let p = pane(&ctx, &instance_id)?;
    let (planned, info) = planned(&p, &table, &edits).await?;
    if info.row_key.is_empty() && edits.iter().any(|e| !matches!(e, RowEdit::Insert { .. })) {
        return Err("这张表没有主键或唯一键，不能修改或删除行".into());
    }
    let mut g = p.conn("meta", &meta_db(&p, &table)).await.map_err(err)?;
    edit::apply(g.conn(), p.engine(), &planned).await.map_err(err)
}

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExportSource {
    /// A statement's first result.
    #[serde(rename_all = "camelCase")]
    Query { sql: String, #[serde(default)] database: String },
    /// A whole table (with the data tab's filter and order).
    #[serde(rename_all = "camelCase")]
    Table { request: BrowseRequest, #[serde(default)] key: Vec<String> },
    /// What a MongoDB find returns (its filter, sort and projection).
    #[serde(rename_all = "camelCase")]
    Mongo { request: mongo::FindRequest },
}

/// Rows per page when exporting a table.
const EXPORT_PAGE: u64 = 5_000;
/// Rows kept from a statement's result when exporting it.
const EXPORT_QUERY_MAX: usize = 1_000_000;

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_export(
    ctx: State<'_, AppContext>,
    instance_id: String,
    exec_id: String,
    source: ExportSource,
    path: String,
    options: ExportOptions,
    channel: Channel<Progress>,
) -> R<u64> {
    let p = pane(&ctx, &instance_id)?;
    let engine = p.engine();
    let token = p.register(&exec_id);
    let slot = format!("export:{exec_id}");
    let max_rows = options.max_rows;
    let format = options.format;
    let mut exp = Exporter::new(&PathBuf::from(&path), options, engine).map_err(err)?;
    let result: anyhow::Result<()> = async {
        match source {
            ExportSource::Query { sql, database } => {
                let info = sqltext::classify(&sql, engine);
                if p.ctx.opts.read_only && !sqltext::allowed_read_only(&info) {
                    anyhow::bail!("只读会话不能执行修改数据的语句");
                }
                let mut g = p.conn(&slot, &database).await?;
                let keep = if max_rows == 0 { EXPORT_QUERY_MAX } else { (max_rows as usize).min(EXPORT_QUERY_MAX) };
                let sets = p.run_on(&mut g, &exec_id, &token, &sql, keep).await?;
                let set = sets.into_iter().find(|s| !s.columns.is_empty()).unwrap_or_default();
                exp.columns(&set.columns)?;
                for (i, row) in set.rows.iter().enumerate() {
                    exp.row(&set.columns, row)?;
                    if i % 2000 == 0 {
                        let _ = channel.send(Progress::Rows { done: i as u64, failed: 0 });
                    }
                }
            }
            ExportSource::Mongo { mut request } => {
                if format == transfer::Format::Sql {
                    anyhow::bail!("MongoDB 的文档不能导出为 SQL");
                }
                let client = p.mongo.as_ref().ok_or_else(|| anyhow::anyhow!("未连接"))?;
                request.skip = 0;
                let mut progress = |n: u64| {
                    let _ = channel.send(Progress::Rows { done: n, failed: 0 });
                };
                mongo::export(client, &request, max_rows, &token, &mut exp, &mut progress).await?;
            }
            ExportSource::Table { mut request, key } => {
                let mut g = p.conn(&slot, &meta_db(&p, &request.table)).await?;
                request.offset = 0;
                request.rowid = false;
                loop {
                    if token.is_cancelled() {
                        anyhow::bail!("已取消");
                    }
                    request.limit = transfer::next_page(exp.rows, max_rows, EXPORT_PAGE);
                    if request.limit == 0 {
                        break;
                    }
                    let sql = dialect::browse(engine, &request, &key);
                    let sets = p.run_on(&mut g, &exec_id, &token, &sql, request.limit as usize).await?;
                    let set = sets.into_iter().next().unwrap_or_default();
                    exp.columns(&set.columns)?;
                    for row in &set.rows {
                        exp.row(&set.columns, row)?;
                    }
                    let _ = channel.send(Progress::Rows { done: exp.rows, failed: 0 });
                    if (set.rows.len() as u64) < request.limit {
                        break;
                    }
                    request.offset += request.limit;
                }
            }
        }
        Ok(())
    }
    .await;
    p.unregister(&exec_id);
    p.drop_slot(&slot);
    match result {
        Ok(()) => {
            let n = exp.finish().map_err(err)?;
            let _ = channel.send(Progress::Rows { done: n, failed: 0 });
            Ok(n)
        }
        Err(e) => {
            exp.abandon();
            Err(err(e))
        }
    }
}

#[tauri::command]
pub async fn db_import_preview(path: String, options: CsvOptions) -> R<CsvPreview> {
    tokio::task::spawn_blocking(move || transfer::preview_csv(&PathBuf::from(path), &options)).await.map_err(|e| e.to_string())?.map_err(err)
}

#[tauri::command]
pub async fn db_import_csv(
    ctx: State<'_, AppContext>,
    instance_id: String,
    table: TableRef,
    path: String,
    options: ImportOptions,
    channel: Channel<Progress>,
) -> R<u64> {
    let p = pane(&ctx, &instance_id)?;
    if !p.info.editable {
        return Err("只读会话或这种数据库不能导入数据".into());
    }
    let info = table_info_of(&p, &table).await?;
    let types = if p.engine() == Engine::Postgres { column_types(&info) } else { HashMap::new() };
    let mut g = p.conn("import", &meta_db(&p, &table)).await.map_err(err)?;
    let result = transfer::import_csv(g.conn(), p.engine(), &table, &types, &PathBuf::from(path), &options, |done| {
        let _ = channel.send(Progress::Rows { done, failed: 0 });
    })
    .await
    .map_err(err);
    drop(g);
    p.drop_slot("import");
    result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptResult {
    total: usize,
    failed: usize,
    errors: Vec<(usize, String)>,
}

/// Run a `.sql` file on the editor tab's connection.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_run_file(
    ctx: State<'_, AppContext>,
    instance_id: String,
    tab_id: String,
    exec_id: String,
    path: String,
    database: String,
    stop_on_error: bool,
    channel: Channel<Progress>,
) -> R<ScriptResult> {
    let p = pane(&ctx, &instance_id)?;
    let engine = p.engine();
    if !engine.is_sql() {
        return Err("not a SQL database".into());
    }
    let (text, stmts) = transfer::read_script(&PathBuf::from(&path), engine).map_err(err)?;
    let token = p.register(&exec_id);
    let mut errors = Vec::new();
    let result: R<()> = async {
        let mut g = p.conn(&tab_slot(&tab_id), &database).await.map_err(err)?;
        for (index, s) in stmts.iter().enumerate() {
            if token.is_cancelled() {
                return Err("已取消".into());
            }
            let sql = s.text(&text);
            let info = sqltext::classify(sql, engine);
            let outcome = if p.ctx.opts.read_only && !sqltext::allowed_read_only(&info) {
                Err("只读会话不能执行修改数据或结构的语句".to_string())
            } else {
                p.run_on(&mut g, &exec_id, &token, sql, 1).await.map(|_| ()).map_err(err)
            };
            let error = outcome.err();
            if let Some(e) = &error {
                errors.push((index, e.clone()));
            }
            let _ = channel.send(Progress::Statement { index, total: stmts.len(), failed: errors.len(), error: error.clone() });
            if error.is_some() && (stop_on_error || !g.is_open()) {
                break;
            }
        }
        Ok(())
    }
    .await;
    p.unregister(&exec_id);
    result?;
    Ok(ScriptResult { total: stmts.len(), failed: errors.len(), errors })
}

// ---- Redis ----

pub(crate) async fn redis_conn<'a>(p: &'a PaneDb) -> R<tokio::sync::MutexGuard<'a, Option<redis::Conn>>> {
    let mut g = p.redis.lock().await;
    if g.is_none() {
        *g = Some(redis::open(&p.ctx).await.map_err(err)?);
    }
    Ok(g)
}

/// Run a Redis operation; a connection that fails is dropped (reopened next time).
macro_rules! with_redis {
    ($p:expr, |$c:ident| $body:expr) => {{
        let mut g = redis_conn(&$p).await?;
        let $c = g.as_mut().unwrap();
        let r = $body.await;
        if r.is_err() {
            *g = None;
        }
        r.map_err(err)
    }};
}

#[tauri::command]
pub async fn db_redis_scan(ctx: State<'_, AppContext>, instance_id: String, db: i64, cursor: String, pattern: String, kind: String, count: u32) -> R<redis::ScanPage> {
    let p = pane(&ctx, &instance_id)?;
    with_redis!(p, |c| c.scan(db, &cursor, &pattern, &kind, count))
}

#[tauri::command]
pub async fn db_redis_key(ctx: State<'_, AppContext>, instance_id: String, db: i64, key: Value) -> R<redis::KeyValue> {
    let p = pane(&ctx, &instance_id)?;
    let mut g = redis_conn(&p).await?;
    // A missing key is not a broken connection.
    g.as_mut().unwrap().key(db, &key).await.map_err(err)
}

#[tauri::command]
pub async fn db_redis_write(ctx: State<'_, AppContext>, instance_id: String, db: i64, op: redis::WriteOp) -> R<()> {
    let p = pane(&ctx, &instance_id)?;
    if p.ctx.opts.read_only {
        return Err("只读会话不能修改数据".into());
    }
    let mut g = redis_conn(&p).await?;
    g.as_mut().unwrap().write(db, op).await.map_err(err)
}

#[tauri::command]
pub async fn db_redis_command(ctx: State<'_, AppContext>, instance_id: String, db: i64, line: String) -> R<Value> {
    let p = pane(&ctx, &instance_id)?;
    let args = super::resp::split_args(&line)?;
    let read_only = p.ctx.opts.read_only;
    let timeout = p.ctx.opts.query_timeout().unwrap_or(Duration::from_secs(30));
    let mut g = redis_conn(&p).await?;
    let r = g.as_mut().unwrap().command(db, &args, read_only, timeout).await;
    if let Err(e) = &r {
        if format!("{e:#}").contains("超时") || format!("{e:#}").contains("连接") {
            *g = None;
        }
    }
    r.map_err(err)
}

// ---- MongoDB ----

pub(crate) fn mongo_client(p: &PaneDb) -> R<&mongodb::Client> {
    p.mongo.as_ref().ok_or_else(|| "未连接".to_string())
}

#[tauri::command]
pub async fn db_mongo_find(ctx: State<'_, AppContext>, instance_id: String, request: mongo::FindRequest, exec_id: Option<String>) -> R<mongo::Docs> {
    let p = pane(&ctx, &instance_id)?;
    let client = mongo_client(&p)?;
    let Some(exec_id) = exec_id else {
        return mongo::find(client, &request).await.map_err(err);
    };
    // Cancelling stops waiting; dropping the cursor ends the operation on the server.
    let token = p.register(&exec_id);
    let r = tokio::select! {
        r = mongo::find(client, &request) => r.map_err(err),
        _ = token.cancelled() => Err("已取消".to_string()),
    };
    p.unregister(&exec_id);
    r
}

/// Values of a field for the filter editor.
#[tauri::command]
pub async fn db_mongo_distinct(ctx: State<'_, AppContext>, instance_id: String, database: String, collection: String, field: String, search: String) -> R<Vec<Value>> {
    let p = pane(&ctx, &instance_id)?;
    mongo::distinct(mongo_client(&p)?, &database, &collection, &field, &search, 200).await.map_err(err)
}

#[tauri::command]
pub async fn db_mongo_count(ctx: State<'_, AppContext>, instance_id: String, database: String, collection: String, filter: String) -> R<u64> {
    let p = pane(&ctx, &instance_id)?;
    mongo::count(mongo_client(&p)?, &database, &collection, &filter).await.map_err(err)
}

#[tauri::command]
pub async fn db_mongo_aggregate(ctx: State<'_, AppContext>, instance_id: String, database: String, collection: String, pipeline: String, limit: u64) -> R<mongo::Docs> {
    let p = pane(&ctx, &instance_id)?;
    mongo::aggregate(mongo_client(&p)?, &database, &collection, &pipeline, limit, p.ctx.opts.read_only).await.map_err(err)
}

/// What a JSON / CSV file would import into a collection.
#[tauri::command]
pub async fn db_mongo_import_preview(path: String, options: mongo_import::MongoImportOptions) -> R<mongo_import::ImportPreview> {
    tokio::task::spawn_blocking(move || mongo_import::preview(&PathBuf::from(path), &options)).await.map_err(|e| e.to_string())?.map_err(err)
}

/// Inserts the documents of a JSON / CSV file into a collection.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_mongo_import(
    ctx: State<'_, AppContext>,
    instance_id: String,
    database: String,
    collection: String,
    path: String,
    options: mongo_import::MongoImportOptions,
    channel: Channel<Progress>,
) -> R<u64> {
    let p = pane(&ctx, &instance_id)?;
    if p.ctx.opts.read_only {
        return Err("只读会话不能导入数据".into());
    }
    let docs = tokio::task::spawn_blocking(move || mongo_import::read_docs(&PathBuf::from(path), &options)).await.map_err(|e| e.to_string())?.map_err(err)?;
    mongo_import::insert(mongo_client(&p)?, &database, &collection, docs, |done| {
        let _ = channel.send(Progress::Rows { done, failed: 0 });
    })
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn db_mongo_write(ctx: State<'_, AppContext>, instance_id: String, database: String, collection: String, op: mongo::WriteOp) -> R<Value> {
    let p = pane(&ctx, &instance_id)?;
    if p.ctx.opts.read_only {
        return Err("只读会话不能修改数据".into());
    }
    mongo::write(mongo_client(&p)?, &database, &collection, op).await.map_err(err)
}

#[tauri::command]
pub async fn db_mongo_command(ctx: State<'_, AppContext>, instance_id: String, database: String, command: String) -> R<mongo::Ordered> {
    let p = pane(&ctx, &instance_id)?;
    let db = if database.is_empty() { "admin".to_string() } else { database };
    mongo::command(mongo_client(&p)?, &db, &command, p.ctx.opts.read_only).await.map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_offsets_are_utf16() {
        let s = split_info(Engine::Postgres, "select '中'; delete from t");
        assert_eq!((s[0].start, s[0].end), (0, 10));
        assert_eq!(s[1].start, 12);
        assert_eq!(s[1].info.risk, Some("noWhere"));
    }
}
