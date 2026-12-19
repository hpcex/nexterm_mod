//! SQL text that differs between engines: quoting, literals, paging and catalog queries.

use super::config::Engine;
use super::model::{BrowseRequest, TableRef};
use super::value::{hex, Param};

pub fn ident(engine: Engine, name: &str) -> String {
    match engine {
        Engine::Mysql | Engine::Clickhouse => format!("`{}`", name.replace('`', "``")),
        Engine::Sqlserver => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

/// A string literal. MySQL and ClickHouse also treat backslashes as escapes.
pub fn string(engine: Engine, s: &str) -> String {
    let mut out = s.replace('\'', "''");
    if matches!(engine, Engine::Mysql | Engine::Clickhouse) {
        out = out.replace('\\', "\\\\");
    }
    match engine {
        Engine::Sqlserver => format!("N'{out}'"),
        _ => format!("'{out}'"),
    }
}

/// A value as a SQL literal (previews and exported INSERT statements, never executed edits).
pub fn literal(engine: Engine, p: &Param) -> String {
    match p {
        Param::Null => "NULL".into(),
        Param::Bool(b) => match engine {
            Engine::Postgres => if *b { "TRUE".into() } else { "FALSE".into() },
            _ => if *b { "1".into() } else { "0".into() },
        },
        Param::Int(i) => i.to_string(),
        Param::Float(f) => f.to_string(),
        Param::Text(s) => string(engine, s),
        Param::Bytes(b) => match engine {
            Engine::Postgres => format!("'\\x{}'::bytea", hex(b)),
            Engine::Sqlite => format!("X'{}'", hex(b)),
            Engine::Clickhouse => format!("unhex('{}')", hex(b)),
            _ => format!("0x{}", hex(b)),
        },
    }
}

/// The table's name as used in statements.
pub fn qualified(engine: Engine, t: &TableRef) -> String {
    let mut parts: Vec<&str> = Vec::new();
    match engine {
        Engine::Postgres => {
            if !t.schema.is_empty() {
                parts.push(&t.schema);
            }
        }
        Engine::Sqlserver => {
            if !t.database.is_empty() {
                parts.push(&t.database);
            }
            parts.push(if t.schema.is_empty() { "dbo" } else { &t.schema });
        }
        _ => {
            if !t.database.is_empty() {
                parts.push(&t.database);
            }
        }
    }
    parts.push(&t.name);
    parts.iter().map(|p| ident(engine, p)).collect::<Vec<_>>().join(".")
}

fn filter_clause(filter: &str) -> String {
    let f = filter.trim();
    if f.is_empty() { String::new() } else { format!(" WHERE ({f})") }
}

/// Most rows a table page holds (also what "all rows", `limit` 0, keeps).
pub const BROWSE_ALL: u64 = 1_000_000;

/// One page of a table. `key` orders SQL Server pages when no order is chosen.
pub fn browse(engine: Engine, req: &BrowseRequest, key: &[String]) -> String {
    let cols = if req.rowid && engine == Engine::Sqlite { "rowid AS \"__rowid__\", *" } else { "*" };
    let mut sql = format!("SELECT {cols} FROM {}{}", qualified(engine, &req.table), filter_clause(&req.filter));
    let mut order: Vec<String> = req
        .order
        .iter()
        .map(|(c, desc)| format!("{}{}", ident(engine, c), if *desc { " DESC" } else { "" }))
        .collect();
    // Pages need a stable order: without one chosen, the row key (or SQLite's rowid).
    if order.is_empty() {
        order = if req.rowid && engine == Engine::Sqlite {
            vec!["rowid".into()]
        } else {
            key.iter().map(|k| ident(engine, k)).collect()
        };
    }
    if !order.is_empty() {
        sql.push_str(&format!(" ORDER BY {}", order.join(", ")));
    }
    // 0 = all rows: one more than are kept, so that the result shows it was cut.
    let limit = if req.limit == 0 { BROWSE_ALL + 1 } else { req.limit.min(BROWSE_ALL) };
    if engine == Engine::Sqlserver {
        // OFFSET needs an ORDER BY.
        if order.is_empty() {
            sql.push_str(" ORDER BY (SELECT NULL)");
        }
        sql.push_str(&format!(" OFFSET {} ROWS FETCH NEXT {limit} ROWS ONLY", req.offset));
    } else {
        sql.push_str(&format!(" LIMIT {limit}"));
        if req.offset > 0 {
            sql.push_str(&format!(" OFFSET {}", req.offset));
        }
    }
    sql
}

pub fn count(engine: Engine, table: &TableRef, filter: &str) -> String {
    format!("SELECT COUNT(*) FROM {}{}", qualified(engine, table), filter_clause(filter))
}

/// Values of a column for the filter editor: distinct, not NULL, those whose text contains
/// `search` (case-insensitive where the engine allows), sorted, at most `limit`.
pub fn distinct(engine: Engine, table: &TableRef, column: &str, search: &str, limit: u64) -> String {
    let col = ident(engine, column);
    let mut conds = vec![format!("{col} IS NOT NULL")];
    let s = search.trim();
    if !s.is_empty() {
        let pattern = format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
        let (text, like) = match engine {
            Engine::Postgres => (format!("CAST({col} AS TEXT)"), "ILIKE"),
            Engine::Mysql => (format!("CAST({col} AS CHAR)"), "LIKE"),
            Engine::Sqlserver => (format!("CAST({col} AS NVARCHAR(4000))"), "LIKE"),
            Engine::Clickhouse => (format!("toString({col})"), "ILIKE"),
            _ => (format!("CAST({col} AS TEXT)"), "LIKE"),
        };
        conds.push(format!("{text} {like} {} ESCAPE {}", string(engine, &pattern), string(engine, "\\")));
    }
    let limit = limit.clamp(1, 1000);
    let top = if engine == Engine::Sqlserver { format!("TOP {limit} ") } else { String::new() };
    let tail = if engine == Engine::Sqlserver { String::new() } else { format!(" LIMIT {limit}") };
    format!("SELECT DISTINCT {top}{col} FROM {} WHERE {} ORDER BY {col}{tail}", qualified(engine, table), conds.join(" AND "))
}

/// The statement placeholder for parameter `i` (from 1) of a column of type `db_type`.
pub fn placeholder(engine: Engine, i: usize, db_type: &str) -> String {
    match engine {
        Engine::Postgres => {
            let t = db_type.trim();
            if t.is_empty() { format!("${i}") } else { format!("${i}::text::{t}") }
        }
        Engine::Sqlserver => format!("@P{i}"),
        Engine::Sqlite => format!("?{i}"),
        _ => "?".into(),
    }
}

pub fn begin(engine: Engine) -> &'static str {
    match engine {
        Engine::Sqlserver => "BEGIN TRANSACTION",
        Engine::Mysql => "START TRANSACTION",
        _ => "BEGIN",
    }
}

pub fn commit(engine: Engine) -> &'static str {
    match engine {
        Engine::Sqlserver => "COMMIT TRANSACTION",
        _ => "COMMIT",
    }
}

pub fn rollback(engine: Engine) -> &'static str {
    match engine {
        Engine::Sqlserver => "ROLLBACK TRANSACTION",
        _ => "ROLLBACK",
    }
}

// ---- catalog ----

pub fn list_databases(engine: Engine) -> &'static str {
    match engine {
        Engine::Mysql => "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME",
        Engine::Postgres => "SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname",
        Engine::Sqlserver => "SELECT name FROM sys.databases WHERE state = 0 ORDER BY name",
        Engine::Sqlite => "SELECT name FROM pragma_database_list ORDER BY seq",
        Engine::Clickhouse => "SELECT name FROM system.databases ORDER BY name",
        _ => "",
    }
}

/// Schemas of a database (PostgreSQL, SQL Server): system schemas left out.
pub fn list_schemas(engine: Engine, db: &str) -> String {
    match engine {
        Engine::Postgres => "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' ESCAPE '\\' AND nspname <> 'information_schema' ORDER BY nspname".into(),
        Engine::Sqlserver => {
            let d = ident(engine, db);
            format!(
                "SELECT s.name FROM {d}.sys.schemas s WHERE s.name = 'dbo' OR EXISTS (SELECT 1 FROM {d}.sys.objects o \
                 WHERE o.schema_id = s.schema_id AND o.type IN ('U', 'V')) ORDER BY s.name"
            )
        }
        _ => String::new(),
    }
}

/// Tables and views: rows of (name, kind "table" | "view", detail).
pub fn list_tables(engine: Engine, db: &str, schema: &str) -> String {
    let lit = |s: &str| string(engine, s);
    match engine {
        Engine::Mysql => format!(
            "SELECT TABLE_NAME, CASE WHEN TABLE_TYPE LIKE '%VIEW%' THEN 'view' ELSE 'table' END, TABLE_COMMENT \
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} ORDER BY 2, 1",
            lit(db)
        ),
        Engine::Postgres => format!(
            "SELECT c.relname, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END, obj_description(c.oid, 'pg_class') \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = {} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY 2, 1",
            lit(schema)
        ),
        Engine::Sqlserver => {
            let d = ident(engine, db);
            format!(
                "SELECT o.name, CASE WHEN o.type = 'V' THEN 'view' ELSE 'table' END, NULL FROM {d}.sys.objects o \
                 JOIN {d}.sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = {} AND o.type IN ('U', 'V') ORDER BY 2, 1",
                lit(schema)
            )
        }
        Engine::Sqlite => format!(
            "SELECT name, type, NULL FROM {}.sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY 2, 1",
            ident(engine, db)
        ),
        Engine::Clickhouse => format!(
            "SELECT name, if(engine LIKE '%View', 'view', 'table'), engine FROM system.tables WHERE database = {} ORDER BY 2, 1",
            lit(db)
        ),
        _ => String::new(),
    }
}

/// Columns: rows of (name, type, nullable, default, key, auto, comment).
pub fn list_columns(engine: Engine, t: &TableRef) -> String {
    let lit = |s: &str| string(engine, s);
    match engine {
        Engine::Mysql => format!(
            "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE = 'YES', COLUMN_DEFAULT, COLUMN_KEY = 'PRI', EXTRA LIKE '%auto_increment%', COLUMN_COMMENT \
             FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} ORDER BY ORDINAL_POSITION",
            lit(&t.database),
            lit(&t.name)
        ),
        Engine::Postgres => format!(
            "SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid), \
             EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)), \
             COALESCE(pg_get_expr(d.adbin, d.adrelid), '') LIKE 'nextval(%', col_description(c.oid, a.attnum) \
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE n.nspname = {} AND c.relname = {} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
            lit(if t.schema.is_empty() { "public" } else { &t.schema }),
            lit(&t.name)
        ),
        Engine::Sqlserver => {
            let d = ident(engine, &t.database);
            let obj = lit(&qualified(engine, t));
            format!(
                "SELECT c.name, ty.name + CASE \
                   WHEN ty.name IN ('varchar', 'char', 'varbinary', 'binary') THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length AS varchar(10)) END + ')' \
                   WHEN ty.name IN ('nvarchar', 'nchar') THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length / 2 AS varchar(10)) END + ')' \
                   WHEN ty.name IN ('decimal', 'numeric') THEN '(' + CAST(c.precision AS varchar(10)) + ',' + CAST(c.scale AS varchar(10)) + ')' \
                   ELSE '' END, \
                 c.is_nullable, dc.definition, \
                 CAST(CASE WHEN EXISTS (SELECT 1 FROM {d}.sys.index_columns ic JOIN {d}.sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id \
                   WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END AS bit), \
                 CAST(c.is_identity | c.is_computed AS bit), CAST(ep.value AS nvarchar(4000)) \
                 FROM {d}.sys.columns c JOIN {d}.sys.types ty ON ty.user_type_id = c.user_type_id \
                 LEFT JOIN {d}.sys.default_constraints dc ON dc.object_id = c.default_object_id \
                 LEFT JOIN {d}.sys.extended_properties ep ON ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description' \
                 WHERE c.object_id = OBJECT_ID({obj}) ORDER BY c.column_id"
            )
        }
        Engine::Sqlite => format!(
            "SELECT name, type, \"notnull\" = 0, dflt_value, pk > 0, 0, NULL FROM pragma_table_info({}, {}) ORDER BY cid",
            lit(&t.name),
            lit(&t.database)
        ),
        Engine::Clickhouse => format!(
            "SELECT name, type, startsWith(type, 'Nullable('), default_expression, is_in_primary_key, default_kind IN ('MATERIALIZED', 'ALIAS'), comment \
             FROM system.columns WHERE database = {} AND table = {} ORDER BY position",
            lit(&t.database),
            lit(&t.name)
        ),
        _ => String::new(),
    }
}

/// Indexes: rows of (index, unique, primary, column), ordered by index and position.
pub fn list_indexes(engine: Engine, t: &TableRef) -> String {
    let lit = |s: &str| string(engine, s);
    match engine {
        Engine::Mysql => format!(
            "SELECT INDEX_NAME, NON_UNIQUE = 0, INDEX_NAME = 'PRIMARY', COLUMN_NAME FROM information_schema.STATISTICS \
             WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} ORDER BY INDEX_NAME, SEQ_IN_INDEX",
            lit(&t.database),
            lit(&t.name)
        ),
        Engine::Postgres => format!(
            "SELECT i.relname, ix.indisunique, ix.indisprimary, a.attname FROM pg_index ix \
             JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_class c ON c.oid = ix.indrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (ix.indkey) \
             WHERE n.nspname = {} AND c.relname = {} ORDER BY i.relname, array_position(ix.indkey::int2[], a.attnum)",
            lit(if t.schema.is_empty() { "public" } else { &t.schema }),
            lit(&t.name)
        ),
        Engine::Sqlserver => {
            let d = ident(engine, &t.database);
            format!(
                "SELECT i.name, i.is_unique, i.is_primary_key, c.name FROM {d}.sys.indexes i \
                 JOIN {d}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
                 JOIN {d}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
                 WHERE i.object_id = OBJECT_ID({}) AND ic.is_included_column = 0 ORDER BY i.name, ic.key_ordinal",
                lit(&qualified(engine, t))
            )
        }
        Engine::Sqlite => format!(
            "SELECT il.name, il.\"unique\", il.origin = 'pk', ii.name FROM pragma_index_list({t}, {d}) il, \
             pragma_index_info(il.name, {d}) ii ORDER BY il.name, ii.seqno",
            t = lit(&t.name),
            d = lit(&t.database)
        ),
        _ => String::new(),
    }
}

/// Every column of a database / schema for editor completion: rows of (table, column, kind).
pub fn schema_columns(engine: Engine, db: &str, schema: &str) -> String {
    let lit = |s: &str| string(engine, s);
    match engine {
        Engine::Mysql => format!(
            "SELECT c.TABLE_NAME, c.COLUMN_NAME, CASE WHEN t.TABLE_TYPE LIKE '%VIEW%' THEN 'view' ELSE 'table' END \
             FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME \
             WHERE c.TABLE_SCHEMA = {} ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION LIMIT 50000",
            lit(db)
        ),
        Engine::Postgres => format!(
            "SELECT c.relname, a.attname, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END \
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = {} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY c.relname, a.attnum LIMIT 50000",
            lit(if schema.is_empty() { "public" } else { schema })
        ),
        Engine::Sqlserver => {
            let d = ident(engine, db);
            format!(
                "SELECT TOP 50000 o.name, c.name, CASE WHEN o.type = 'V' THEN 'view' ELSE 'table' END FROM {d}.sys.columns c \
                 JOIN {d}.sys.objects o ON o.object_id = c.object_id JOIN {d}.sys.schemas s ON s.schema_id = o.schema_id \
                 WHERE s.name = {} AND o.type IN ('U', 'V') ORDER BY o.name, c.column_id",
                lit(if schema.is_empty() { "dbo" } else { schema })
            )
        }
        Engine::Sqlite => format!(
            "SELECT m.name, p.name, m.type FROM {d}.sqlite_master m, pragma_table_info(m.name, {s}) p \
             WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name, p.cid",
            d = ident(engine, if db.is_empty() { "main" } else { db }),
            s = lit(if db.is_empty() { "main" } else { db })
        ),
        Engine::Clickhouse => format!(
            "SELECT c.table, c.name, if(t.engine LIKE '%View', 'view', 'table') FROM system.columns c \
             JOIN system.tables t ON t.database = c.database AND t.name = c.table WHERE c.database = {} ORDER BY c.table, c.position LIMIT 50000",
            lit(db)
        ),
        _ => String::new(),
    }
}

/// The statement that creates the table, when the engine can show it.
pub fn ddl(engine: Engine, t: &TableRef) -> Option<String> {
    match engine {
        Engine::Mysql | Engine::Clickhouse => Some(format!("SHOW CREATE TABLE {}", qualified(engine, t))),
        Engine::Sqlite => Some(format!(
            "SELECT sql FROM {}.sqlite_master WHERE name = {}",
            ident(engine, &t.database),
            string(engine, &t.name)
        )),
        Engine::Postgres => Some(format!(
            "SELECT 'CREATE VIEW ' || {} || ' AS' || chr(10) || pg_get_viewdef(c.oid, true) FROM pg_class c \
             JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = {} AND c.relname = {} AND c.relkind IN ('v', 'm')",
            string(engine, &qualified(engine, t)),
            string(engine, if t.schema.is_empty() { "public" } else { &t.schema }),
            string(engine, &t.name)
        )),
        Engine::Sqlserver => Some(format!(
            "SELECT m.definition FROM {}.sys.sql_modules m WHERE m.object_id = OBJECT_ID({})",
            ident(engine, &t.database),
            string(engine, &qualified(engine, t))
        )),
        _ => None,
    }
}

pub fn version(engine: Engine) -> &'static str {
    match engine {
        Engine::Mysql => "SELECT VERSION()",
        Engine::Postgres => "SHOW server_version",
        Engine::Sqlserver => "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) + ' ' + CAST(SERVERPROPERTY('Edition') AS nvarchar(128))",
        Engine::Sqlite => "SELECT sqlite_version()",
        Engine::Clickhouse => "SELECT version()",
        _ => "",
    }
}

pub fn current_database(engine: Engine) -> &'static str {
    match engine {
        Engine::Mysql => "SELECT DATABASE()",
        Engine::Postgres => "SELECT current_database()",
        Engine::Sqlserver => "SELECT DB_NAME()",
        Engine::Clickhouse => "SELECT currentDatabase()",
        _ => "SELECT 'main'",
    }
}

/// Switch an editor connection to another database (engines where one connection can).
pub fn use_database(engine: Engine, db: &str) -> Option<String> {
    match engine {
        Engine::Mysql | Engine::Sqlserver => Some(format!("USE {}", ident(engine, db))),
        _ => None,
    }
}

/// What the information panel shows of a database, schema or table: one row whose column
/// names are the keys (`rows`, `total_size`, …); None where the engine has nothing to say.
pub fn object_info(engine: Engine, kind: &str, db: &str, schema: &str, name: &str) -> Option<String> {
    let lit = |s: &str| string(engine, s);
    let table = matches!(kind, "table" | "view");
    Some(match (engine, kind) {
        (Engine::Mysql, "database") => format!(
            "SELECT s.DEFAULT_CHARACTER_SET_NAME AS charset, s.DEFAULT_COLLATION_NAME AS collation, \
             (SELECT COUNT(*) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME AND t.TABLE_TYPE = 'BASE TABLE') AS tables, \
             (SELECT COUNT(*) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME AND t.TABLE_TYPE <> 'BASE TABLE') AS views, \
             (SELECT SUM(t.TABLE_ROWS) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS rows_estimate, \
             (SELECT SUM(t.DATA_LENGTH) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS data_size, \
             (SELECT SUM(t.INDEX_LENGTH) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS index_size \
             FROM information_schema.SCHEMATA s WHERE s.SCHEMA_NAME = {}",
            lit(db)
        ),
        (Engine::Mysql, _) if table => format!(
            "SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rows_estimate, DATA_LENGTH AS data_size, INDEX_LENGTH AS index_size, \
             DATA_FREE AS free_size, AUTO_INCREMENT AS auto_increment, ROW_FORMAT AS row_format, TABLE_COLLATION AS collation, \
             CREATE_TIME AS created, UPDATE_TIME AS updated, TABLE_COMMENT AS comment \
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {}",
            lit(db),
            lit(name)
        ),
        (Engine::Postgres, "database") => format!(
            "SELECT pg_database_size(d.datname) AS total_size, pg_encoding_to_char(d.encoding) AS charset, d.datcollate AS collation, \
             pg_get_userbyid(d.datdba) AS owner, \
             (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') \
              AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\') AS tables, \
             shobj_description(d.oid, 'pg_database') AS comment FROM pg_database d WHERE d.datname = {}",
            lit(db)
        ),
        (Engine::Postgres, "schema") => format!(
            "SELECT pg_get_userbyid(n.nspowner) AS owner, \
             (SELECT count(*) FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p')) AS tables, \
             (SELECT count(*) FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('v', 'm')) AS views, \
             (SELECT sum(pg_total_relation_size(c.oid)) FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'm'))::bigint AS total_size, \
             obj_description(n.oid, 'pg_namespace') AS comment FROM pg_namespace n WHERE n.nspname = {}",
            lit(schema)
        ),
        (Engine::Postgres, _) if table => format!(
            "SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view' \
             WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' ELSE c.relkind::text END AS type, \
             CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END AS rows_estimate, \
             pg_total_relation_size(c.oid) AS total_size, pg_relation_size(c.oid) AS data_size, pg_indexes_size(c.oid) AS index_size, \
             pg_get_userbyid(c.relowner) AS owner, obj_description(c.oid, 'pg_class') AS comment \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = {} AND c.relname = {}",
            lit(schema),
            lit(name)
        ),
        (Engine::Sqlite, "database") => {
            let d = ident(engine, db);
            format!(
                "SELECT (SELECT COUNT(*) FROM {d}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\') AS tables, \
                 (SELECT COUNT(*) FROM {d}.sqlite_master WHERE type = 'view') AS views, \
                 (SELECT COUNT(*) FROM {d}.sqlite_master WHERE type = 'index') AS indexes, \
                 (SELECT p.page_count * s.page_size FROM pragma_page_count({l}) p, pragma_page_size({l}) s) AS total_size, \
                 (SELECT encoding FROM pragma_encoding()) AS charset",
                l = lit(db)
            )
        }
        (Engine::Sqlite, _) if table => {
            let d = ident(engine, db);
            format!(
                "SELECT (SELECT type FROM {d}.sqlite_master WHERE name = {n}) AS type, (SELECT COUNT(*) FROM {d}.{t}) AS rows, \
                 (SELECT COUNT(*) FROM pragma_table_info({n}, {l})) AS columns, \
                 (SELECT COUNT(*) FROM {d}.sqlite_master WHERE type = 'index' AND tbl_name = {n}) AS indexes",
                n = lit(name),
                l = lit(db),
                t = ident(engine, name)
            )
        }
        (Engine::Sqlserver, "database") => {
            let d = ident(engine, db);
            format!(
                "SELECT d.collation_name AS collation, d.recovery_model_desc AS recovery, d.compatibility_level AS compatibility, d.create_date AS created, \
                 (SELECT SUM(CAST(f.size AS bigint)) * 8192 FROM {d}.sys.database_files f) AS total_size, \
                 (SELECT COUNT(*) FROM {d}.sys.tables) AS tables, (SELECT COUNT(*) FROM {d}.sys.views) AS views \
                 FROM sys.databases d WHERE d.name = {}",
                lit(db)
            )
        }
        (Engine::Sqlserver, "schema") => {
            let d = ident(engine, db);
            format!(
                "SELECT (SELECT COUNT(*) FROM {d}.sys.tables t WHERE t.schema_id = s.schema_id) AS tables, \
                 (SELECT COUNT(*) FROM {d}.sys.views v WHERE v.schema_id = s.schema_id) AS views \
                 FROM {d}.sys.schemas s WHERE s.name = {}",
                lit(schema)
            )
        }
        (Engine::Sqlserver, _) if table => {
            let d = ident(engine, db);
            format!(
                "SELECT o.type_desc AS type, \
                 (SELECT SUM(p.rows) FROM {d}.sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)) AS rows_estimate, \
                 (SELECT SUM(CAST(a.total_pages AS bigint)) * 8192 FROM {d}.sys.partitions p JOIN {d}.sys.allocation_units a ON a.container_id = p.partition_id \
                  WHERE p.object_id = o.object_id) AS total_size, \
                 o.create_date AS created, o.modify_date AS updated \
                 FROM {d}.sys.objects o JOIN {d}.sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = {} AND o.name = {}",
                lit(if schema.is_empty() { "dbo" } else { schema }),
                lit(name)
            )
        }
        (Engine::Clickhouse, "database") => format!(
            "SELECT engine, (SELECT count() FROM system.tables WHERE database = {l}) AS tables, \
             (SELECT sum(total_rows) FROM system.tables WHERE database = {l}) AS rows, \
             (SELECT sum(total_bytes) FROM system.tables WHERE database = {l}) AS total_size \
             FROM system.databases WHERE name = {l}",
            l = lit(db)
        ),
        (Engine::Clickhouse, _) if table => format!(
            "SELECT engine, total_rows AS rows, total_bytes AS total_size, partition_key, sorting_key, metadata_modification_time AS updated \
             FROM system.tables WHERE database = {} AND name = {}",
            lit(db),
            lit(name)
        ),
        _ => return None,
    })
}

/// The tables and views of a database (or one schema of it) with their details, for the
/// objects tab. Columns `name`, `kind` (`table` / `view`) and, where there are schemas,
/// `schema`; the others are keys of the information panel (`rows_estimate`, `total_size`, …).
/// An empty `schema` on PostgreSQL / SQL Server lists every user schema.
pub fn object_list(engine: Engine, db: &str, schema: &str) -> Option<String> {
    let lit = |s: &str| string(engine, s);
    Some(match engine {
        Engine::Mysql => format!(
            "SELECT TABLE_NAME AS name, CASE WHEN TABLE_TYPE LIKE '%VIEW%' THEN 'view' ELSE 'table' END AS kind, ENGINE AS engine, \
             TABLE_ROWS AS rows_estimate, DATA_LENGTH + INDEX_LENGTH AS total_size, DATA_LENGTH AS data_size, INDEX_LENGTH AS index_size, \
             AUTO_INCREMENT AS auto_increment, CREATE_TIME AS created, UPDATE_TIME AS updated, TABLE_COLLATION AS collation, \
             CASE WHEN TABLE_TYPE LIKE '%VIEW%' THEN NULL ELSE TABLE_COMMENT END AS comment \
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} ORDER BY TABLE_NAME",
            lit(db)
        ),
        Engine::Postgres => format!(
            "SELECT c.relname AS name, n.nspname AS schema, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS kind, \
             CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view' \
             WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' ELSE c.relkind::text END AS type, \
             CASE WHEN c.reltuples < 0 OR c.relkind IN ('v', 'f') THEN NULL ELSE c.reltuples::bigint END AS rows_estimate, \
             pg_total_relation_size(c.oid) AS total_size, pg_relation_size(c.oid) AS data_size, pg_indexes_size(c.oid) AS index_size, \
             pg_get_userbyid(c.relowner) AS owner, obj_description(c.oid, 'pg_class') AS comment \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND {} ORDER BY n.nspname, c.relname",
            if schema.is_empty() {
                "n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'".to_string()
            } else {
                format!("n.nspname = {}", lit(schema))
            }
        ),
        Engine::Sqlserver => {
            let d = ident(engine, db);
            format!(
                "SELECT o.name AS name, s.name AS schema, CASE WHEN o.type = 'V' THEN 'view' ELSE 'table' END AS kind, \
                 (SELECT SUM(p.rows) FROM {d}.sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)) AS rows_estimate, \
                 (SELECT SUM(CAST(a.total_pages AS bigint)) * 8192 FROM {d}.sys.partitions p JOIN {d}.sys.allocation_units a ON a.container_id = p.partition_id \
                  WHERE p.object_id = o.object_id) AS total_size, \
                 o.create_date AS created, o.modify_date AS updated, \
                 CAST(ep.value AS nvarchar(4000)) AS comment \
                 FROM {d}.sys.objects o JOIN {d}.sys.schemas s ON s.schema_id = o.schema_id \
                 LEFT JOIN {d}.sys.extended_properties ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description' \
                 WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0{} ORDER BY s.name, o.name",
                if schema.is_empty() { String::new() } else { format!(" AND s.name = {}", lit(schema)) }
            )
        }
        Engine::Sqlite => {
            let d = ident(engine, db);
            format!(
                "SELECT m.name AS name, CASE WHEN m.type = 'view' THEN 'view' ELSE 'table' END AS kind, \
                 (SELECT COUNT(*) FROM pragma_table_info(m.name, {l})) AS columns, \
                 (SELECT COUNT(*) FROM {d}.sqlite_master i WHERE i.type = 'index' AND i.tbl_name = m.name) AS indexes \
                 FROM {d}.sqlite_master m WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name",
                l = lit(db)
            )
        }
        Engine::Clickhouse => format!(
            "SELECT name, if(engine LIKE '%View', 'view', 'table') AS kind, engine, total_rows AS rows, total_bytes AS total_size, \
             metadata_modification_time AS updated FROM system.tables WHERE database = {} ORDER BY name",
            lit(db)
        ),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(db: &str, schema: &str, name: &str) -> TableRef {
        TableRef { database: db.into(), schema: schema.into(), name: name.into(), kind: String::new() }
    }

    #[test]
    fn quotes_names_and_values() {
        assert_eq!(ident(Engine::Mysql, "a`b"), "`a``b`");
        assert_eq!(ident(Engine::Sqlserver, "a]b"), "[a]]b]");
        assert_eq!(ident(Engine::Postgres, "a\"b"), "\"a\"\"b\"");
        assert_eq!(string(Engine::Mysql, "it's \\"), "'it''s \\\\'");
        assert_eq!(string(Engine::Postgres, "it's \\"), "'it''s \\'");
        assert_eq!(string(Engine::Sqlserver, "中"), "N'中'");
        assert_eq!(literal(Engine::Sqlite, &Param::Bytes(vec![1, 2])), "X'0102'");
        assert_eq!(literal(Engine::Postgres, &Param::Bool(true)), "TRUE");
        assert_eq!(qualified(Engine::Sqlserver, &t("db", "", "t")), "[db].[dbo].[t]");
        assert_eq!(qualified(Engine::Postgres, &t("db", "s", "t")), "\"s\".\"t\"");
        assert_eq!(qualified(Engine::Mysql, &t("db", "", "t")), "`db`.`t`");
    }

    #[test]
    fn sqlite_object_info_runs() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX ix ON t (v); INSERT INTO t (v) VALUES ('a'), ('b'); CREATE VIEW w AS SELECT * FROM t;").unwrap();
        let row = |sql: String| {
            let mut st = c.prepare(&sql).unwrap();
            let names: Vec<String> = st.column_names().map(|s| s.to_string()).collect();
            let vals = st.query_row([], |r| (0..names.len()).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<Result<Vec<_>, _>>()).unwrap();
            names.into_iter().zip(vals).collect::<Vec<_>>()
        };
        let db = row(object_info(Engine::Sqlite, "database", "main", "", "").unwrap());
        assert!(db.contains(&("tables".into(), rusqlite::types::Value::Integer(1))));
        assert!(db.contains(&("views".into(), rusqlite::types::Value::Integer(1))));
        let t = row(object_info(Engine::Sqlite, "table", "main", "", "t").unwrap());
        assert!(t.contains(&("rows".into(), rusqlite::types::Value::Integer(2))));
        assert!(t.contains(&("indexes".into(), rusqlite::types::Value::Integer(1))));
        assert!(object_info(Engine::Redis, "database", "0", "", "").is_none());
    }

    #[test]
    fn sqlite_object_list_runs() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX ix ON t (v); CREATE VIEW w AS SELECT id FROM t;").unwrap();
        let mut st = c.prepare(&object_list(Engine::Sqlite, "main", "").unwrap()).unwrap();
        let names: Vec<String> = st.column_names().map(|s| s.to_string()).collect();
        assert_eq!(names, ["name", "kind", "columns", "indexes"]);
        let rows: Vec<(String, String, i64, i64)> = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect();
        assert_eq!(rows, [("t".into(), "table".into(), 2, 1), ("w".into(), "view".into(), 1, 0)]);
        assert!(object_list(Engine::Postgres, "d", "").unwrap().contains(r"NOT LIKE 'pg\_%'"));
        assert!(object_list(Engine::Postgres, "d", "s").unwrap().contains("n.nspname = 's'"));
        assert!(object_list(Engine::Redis, "0", "").is_none());
    }

    #[test]
    fn pages() {
        let req = |order: Vec<(String, bool)>| BrowseRequest { table: t("d", "", "t"), filter: " id > 1 ".into(), order, offset: 100, limit: 50, rowid: true };
        assert_eq!(
            browse(Engine::Sqlite, &req(vec![("a".into(), true)]), &[]),
            "SELECT rowid AS \"__rowid__\", * FROM \"d\".\"t\" WHERE (id > 1) ORDER BY \"a\" DESC LIMIT 50 OFFSET 100"
        );
        assert_eq!(
            browse(Engine::Sqlserver, &req(vec![]), &["id".into()]),
            "SELECT * FROM [d].[dbo].[t] WHERE (id > 1) ORDER BY [id] OFFSET 100 ROWS FETCH NEXT 50 ROWS ONLY"
        );
        // No order chosen: the key keeps pages stable.
        assert_eq!(browse(Engine::Postgres, &req(vec![]), &["id".into()]), "SELECT * FROM \"t\" WHERE (id > 1) ORDER BY \"id\" LIMIT 50 OFFSET 100");
        assert_eq!(browse(Engine::Sqlite, &req(vec![]), &[]), "SELECT rowid AS \"__rowid__\", * FROM \"d\".\"t\" WHERE (id > 1) ORDER BY rowid LIMIT 50 OFFSET 100");
        assert!(browse(Engine::Sqlserver, &req(vec![]), &[]).contains("ORDER BY (SELECT NULL) OFFSET"));
        let all = BrowseRequest { offset: 0, limit: 0, ..req(vec![]) };
        assert!(browse(Engine::Mysql, &all, &[]).ends_with(" LIMIT 1000001"));
        assert!(browse(Engine::Sqlserver, &all, &[]).ends_with(" OFFSET 0 ROWS FETCH NEXT 1000001 ROWS ONLY"));
        assert_eq!(placeholder(Engine::Postgres, 2, "integer"), "$2::text::integer");
        assert_eq!(placeholder(Engine::Mysql, 2, "int"), "?");
        assert_eq!(
            distinct(Engine::Postgres, &t("d", "s", "t"), "name", "50%", 20),
            r#"SELECT DISTINCT "name" FROM "s"."t" WHERE "name" IS NOT NULL AND CAST("name" AS TEXT) ILIKE '%50\%%' ESCAPE '\' ORDER BY "name" LIMIT 20"#
        );
        assert!(distinct(Engine::Sqlserver, &t("d", "", "t"), "x", "", 5).starts_with("SELECT DISTINCT TOP 5 [x] FROM"));
        // MySQL string literals escape backslashes themselves.
        assert!(distinct(Engine::Mysql, &t("d", "", "t"), "x", "a_b", 5).contains(r"LIKE '%a\\_b%' ESCAPE '\\'"));
    }
}
