//! Types sent to and received from the frontend (`src/types/db.ts`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// How the grid shows and edits a column.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ColKind {
    Number,
    Bool,
    Text,
    Binary,
    Json,
    Time,
    Other,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    pub db_type: String,
    pub kind: ColKind,
}

impl Column {
    pub fn new(name: impl Into<String>, db_type: impl Into<String>, kind: ColKind) -> Self {
        Self { name: name.into(), db_type: db_type.into(), kind }
    }
}

/// One result of a statement: rows (when it returns any) and the affected row count.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultSet {
    pub columns: Vec<Column>,
    pub rows: Vec<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub affected: Option<u64>,
    /// More rows than the limit: only the first ones are in `rows`.
    pub truncated: bool,
}

impl ResultSet {
    pub fn affected(n: u64) -> Self {
        Self { affected: Some(n), ..Default::default() }
    }

    /// Cell `i` of every row as text (catalog queries).
    pub fn texts(&self, i: usize) -> Vec<String> {
        self.rows.iter().map(|r| text(r.get(i))).collect()
    }
}

/// A cell as plain text: strings as they are, other values in their JSON form, NULL as "".
pub fn text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => if *b { "1".into() } else { "0".into() },
        Some(v) => v.to_string(),
    }
}

/// A cell read as a flag (`true`, 1, "1", "t", "YES", "true").
pub fn flag(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => matches!(s.to_ascii_lowercase().as_str(), "1" | "t" | "true" | "yes" | "y"),
        _ => false,
    }
}

/// A table or view.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableRef {
    pub database: String,
    /// PostgreSQL / SQL Server schema; empty elsewhere.
    #[serde(default)]
    pub schema: String,
    pub name: String,
    /// "table" | "view", as the tree listed it; empty when unknown.
    #[serde(default)]
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub name: String,
    /// "database" | "schema" | "table" | "view" | "collection" | "keyspace"
    pub kind: &'static str,
    /// No children (tables open in a tab instead).
    pub leaf: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl TreeNode {
    pub fn new(name: impl Into<String>, kind: &'static str, leaf: bool) -> Self {
        Self { name: name.into(), kind, leaf, detail: None }
    }
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub db_type: String,
    pub nullable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    /// Part of the primary key.
    pub key: bool,
    /// Filled in by the server (auto increment, identity, serial).
    pub auto: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub kind: String,
    pub columns: Vec<ColumnInfo>,
    /// Columns that identify a row for editing: the primary key, a unique key whose
    /// columns are all NOT NULL, or SQLite's `rowid`. Empty: the grid is read only.
    pub row_key: Vec<String>,
    /// `row_key` is SQLite's hidden rowid (browsing selects it too).
    pub rowid: bool,
    pub indexes: Vec<IndexInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ddl: Option<String>,
    /// Why the rows cannot be edited (when `row_key` is empty or the engine cannot).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only_reason: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DbInfo {
    pub engine: String,
    pub variant: String,
    pub version: String,
    /// The database opened first.
    pub database: String,
    pub read_only: bool,
    /// The tree has a schema level (PostgreSQL, SQL Server).
    pub schemas: bool,
    /// Grid edits can be saved.
    pub editable: bool,
    /// The saved SSH session gone through (`SessionConfig::via`) and how it was reached.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<crate::via::ViaRoute>,
}

/// Rows of a table page.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BrowseRequest {
    pub table: TableRef,
    /// SQL condition typed in the filter bar (or built by the grid's column filters).
    #[serde(default)]
    pub filter: String,
    /// (column, descending)
    #[serde(default)]
    pub order: Vec<(String, bool)>,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub limit: u64,
    /// Select SQLite's rowid as the first column.
    #[serde(default)]
    pub rowid: bool,
}

/// Progress of `db_run`, sent over its channel as JSON.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum QueryEvent {
    /// Statement `index` (UTF-16 range `start..end` of the script) started.
    #[serde(rename_all = "camelCase")]
    Start { index: usize, start: usize, end: usize },
    #[serde(rename_all = "camelCase")]
    Result { index: usize, results: Vec<ResultSet>, ms: u64 },
    #[serde(rename_all = "camelCase")]
    Error { index: usize, message: String, ms: u64 },
    #[serde(rename_all = "camelCase")]
    Done { ms: u64, cancelled: bool },
}

/// One change of a grid edit (`db_edit_apply`). Values are cells as the grid has them.
#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum RowEdit {
    /// `key`: the row's original key values; `set`: the changed columns.
    Update { key: serde_json::Map<String, Value>, set: serde_json::Map<String, Value> },
    Insert { values: serde_json::Map<String, Value> },
    Delete { key: serde_json::Map<String, Value> },
}

/// Progress of exports, imports and `.sql` files.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Progress {
    #[serde(rename_all = "camelCase")]
    Rows { done: u64, failed: u64 },
    #[serde(rename_all = "camelCase")]
    Statement { index: usize, total: usize, failed: usize, error: Option<String> },
}
