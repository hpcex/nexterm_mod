use super::{jsonl::MAX_LINE, messages, App, Session};
use rusqlite::{types::ValueRef, Connection, OpenFlags, Result, Row};
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

fn open(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::from_millis(150))?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    Ok(db)
}

fn decode(row: &Row, index: usize) -> Option<Value> {
    let bytes = row.get_ref(index).ok()?.as_bytes().ok()?;
    if bytes.len() > MAX_LINE {
        return None;
    }
    serde_json::from_slice(bytes).ok()
}

// agy versions store summaries either as individual columns or JSON in a
// metadata/value column. Never interpolate a column or table supplied by a store.
fn fields(row: &Row) -> Value {
    let mut data = serde_json::Map::new();
    for (i, name) in row.as_ref().column_names().enumerate() {
        let value = match row.get_ref(i) {
            Ok(ValueRef::Integer(n)) => n.into(),
            Ok(ValueRef::Real(n)) => n.into(),
            Ok(ValueRef::Text(bytes) | ValueRef::Blob(bytes)) if bytes.len() <= MAX_LINE => {
                let Ok(s) = std::str::from_utf8(bytes) else {
                    continue;
                };
                if matches!(
                    name,
                    "metadata"
                        | "summary"
                        | "value"
                        | "data"
                        | "summary_json"
                        | "workspaces"
                        | "model"
                ) && s.trim_start().starts_with(['{', '['])
                {
                    serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.to_owned()))
                } else {
                    Value::String(s.to_owned())
                }
            }
            _ => continue,
        };
        data.insert(name.to_owned(), value);
    }
    Value::Object(data)
}

// Keep the message and part queries paired. Both generations can coexist in
// the same database during migration. All identifiers are fixed here.
struct OpenCode {
    sessions: &'static str,
    messages: &'static str,
    parts: &'static str,
}

const V1: OpenCode = OpenCode {
    sessions: "SELECT * FROM session",
    messages: "SELECT id,data FROM message WHERE session_id=?1 ORDER BY time_created DESC,id DESC",
    parts:
        "SELECT data,time_created FROM part WHERE message_id=?1 ORDER BY time_created DESC,id DESC",
};

const V2: OpenCode = OpenCode {
    sessions: "SELECT * FROM session_v2",
    messages: "SELECT id,data,time_created,type FROM session_message WHERE session_id=?1 ORDER BY seq DESC",
    parts: "SELECT data,time_created,type FROM session_part WHERE message_id=?1 ORDER BY ordinal DESC",
};

fn opencode_sessions(db: &Connection) -> Result<Vec<Session>> {
    let mut result = Vec::new();
    // Catalog insertion by (app,id) lets the migrated v2 entry supersede v1.
    for schema in [&V1, &V2] {
        let Ok(mut stmt) = db.prepare(schema.sessions) else {
            continue;
        };
        let mut latest = db.prepare(&format!("{} LIMIT 8", schema.messages)).ok();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let fields = fields(row);
            let Some(mut s) = Session::summary(App::Opencode, &fields, "") else {
                continue;
            };
            if let Some(latest) = latest.as_mut() {
                let mut msgs = latest.query([&s.id])?;
                let mut recent = Vec::new();
                while let Some(m) = msgs.next()? {
                    if let Some(v) = decode(m, 1) {
                        recent.push(v);
                    }
                }
                for v in recent.iter().rev() {
                    s.stats(v);
                }
            }
            // Session totals and the latest turn's context usage are distinct.
            s.input = fields["tokens_input"].as_u64().or(s.input);
            s.output = fields["tokens_output"].as_u64().or(s.output);
            result.push(s);
        }
    }
    Ok(result)
}

pub(super) fn sessions(path: &Path, app: App) -> Result<Vec<Session>> {
    let db = open(path)?;
    if app == App::Opencode {
        return opencode_sessions(&db);
    }
    let mut result = Vec::new();
    let queries = [
        "SELECT * FROM conversation_summaries",
        "SELECT * FROM conversations",
        "SELECT * FROM summaries",
        "SELECT * FROM metadata",
        "SELECT * FROM kv",
    ];
    for sql in queries {
        let Ok(mut stmt) = db.prepare(sql) else {
            continue;
        };
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            result.extend(Session::summary(app, &fields(row), ""));
        }
        break;
    }
    Ok(result)
}

pub(super) fn messages(path: &Path, id: &str, page: &mut messages::Page) -> Result<()> {
    let db = open(path)?;
    let v2 = db
        .prepare("SELECT 1 FROM session_v2 WHERE id=?1")
        .ok()
        .map(|mut stmt| stmt.exists([id]))
        .transpose()?
        .unwrap_or(false);
    let schema = if v2 { &V2 } else { &V1 };
    // Read parts for one message at a time so SQLite never sorts an entire
    // joined transcript (including potentially large tool results) for page one.
    let mut messages = db.prepare(schema.messages)?;
    let mut parts = db.prepare(schema.parts)?;
    let mut rows = messages.query([id])?;
    while let Some(row) = rows.next()? {
        let Some(mut message) = decode(row, 1).filter(Value::is_object) else {
            continue;
        };
        if v2 {
            let kind = row.get::<_, String>(3)?;
            if !matches!(kind.as_str(), "user" | "assistant") {
                continue;
            }
            message["role"] = Value::String(kind);
            if message["role"] == "user" && message["text"].is_string() {
                if page.add(messages::opencode(&message, &message["text"], row.get(2)?)) {
                    return Ok(());
                }
                continue;
            }
        }
        let mut inner = parts.query([row.get::<_, String>(0)?])?;
        while let Some(part) = inner.next()? {
            let Some(mut value) = decode(part, 0) else {
                continue;
            };
            if v2 {
                if !value.is_object() {
                    continue;
                }
                value["type"] = part.get::<_, String>(2)?.into();
            }
            if page.add(messages::opencode(&message, &value, part.get(1)?)) {
                return Ok(());
            }
        }
    }
    Ok(())
}
