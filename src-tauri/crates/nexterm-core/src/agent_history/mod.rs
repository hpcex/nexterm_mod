//! Read-only, local agent history. The caller runs query on a blocking thread.
//! Paths come exclusively from local CLI homes. IDs are opaque lookup keys.
mod catalog;
mod jsonl;
mod messages;
mod metadata;
mod project;
mod sqlite;
#[cfg(test)]
mod tests;

use catalog::{Cache, Source};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

const PAGE_BYTES: usize = 512 * 1024;
const MAX_LIMIT: usize = 200;
const INDEX_LIMIT: usize = 2000;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Ord, PartialOrd, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum App {
    Claude,
    Codex,
    Agy,
    Opencode,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    List {
        app: Option<App>,
        id: Option<String>,
        #[serde(default)]
        index: bool,
        ids: Option<Vec<(App, String)>>,
        q: Option<String>,
        #[serde(rename = "fullText", default)]
        full_text: bool,
        offset: Option<usize>,
        limit: Option<usize>,
    },
    Messages {
        app: App,
        id: String,
        q: Option<String>,
        offset: Option<usize>,
        limit: Option<usize>,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    app: App,
    id: String,
    title: String,
    cwd: String,
    updated: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    continued_in: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quota: Option<String>,
}

#[derive(Serialize)]
struct Message {
    role: &'static str,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    time: Option<i64>,
}

fn clip(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_owned()
    } else {
        let mut end = max;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}…", &s[..end])
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
        && !matches!(id, "." | "..")
}

fn search(q: Option<String>) -> Result<String, String> {
    let q = q.unwrap_or_default();
    if q.len() > 1024 {
        return Err("agent_history.invalid_query".into());
    }
    Ok(q.trim().to_lowercase())
}

/// Execute a list or messages request, with offsets measured in matching items.
/// Pages may contain fewer than the requested number of items due to the byte
/// limit. Advance by the number actually returned. No transcript body is cached.
pub fn query(request: Value) -> Result<Value, String> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    execute(
        request,
        &catalog::homes(),
        CACHE.get_or_init(Default::default),
    )
}

fn execute(request: Value, homes: &catalog::Homes, cache: &Mutex<Cache>) -> Result<Value, String> {
    let request: Request =
        serde_json::from_value(request).map_err(|_| "agent_history.invalid_request")?;
    let lock = || cache.lock().unwrap_or_else(|e| e.into_inner());
    match request {
        Request::List {
            app,
            id,
            index,
            ids,
            q,
            full_text,
            offset,
            limit,
        } => {
            let q = search(q)?;
            if id.as_ref().is_some_and(|value| !valid_id(value)) {
                return Err("agent_history.invalid_id".into());
            }
            if let Some(ids) = &ids {
                if index
                    || app.is_some()
                    || id.is_some()
                    || !q.is_empty()
                    || full_text
                    || ids.is_empty()
                    || ids.len() > 20
                    || ids.iter().any(|(_, id)| !valid_id(id))
                {
                    return Err("agent_history.invalid_request".into());
                }
            }
            let catalog = lock().scan(homes, app);
            let mut projects = project::Projects::default();
            let mut entries: Vec<_> = catalog
                .into_values()
                .filter(|entry| {
                    let s = &entry.session;
                    if ids.as_ref().is_some_and(|keys| {
                        !keys.iter().any(|(app, id)| *app == s.app && *id == s.id)
                    }) {
                        return false;
                    }
                    if id.as_ref().is_some_and(|key| key != &s.id) {
                        return false;
                    }
                    q.is_empty()
                        || [
                            s.id.as_str(),
                            &s.title,
                            &s.cwd,
                            s.branch.as_deref().unwrap_or_default(),
                            s.model.as_deref().unwrap_or_default(),
                        ]
                        .iter()
                        .any(|v| v.to_lowercase().contains(&q))
                        || (index && projects.root(&s.cwd).is_some_and(|root| root.to_lowercase().contains(&q)))
                        // A zero-sized internal page stops at the first match.
                        || (full_text && entry.source.read(s.app, &s.id, &q, 0, 0).is_ok_and(|page| page.more))
                })
                .collect();
            entries.sort_unstable_by(|a, b| {
                let (a, b) = (&a.session, &b.session);
                b.updated
                    .cmp(&a.updated)
                    .then_with(|| (a.app, &a.id).cmp(&(b.app, &b.id)))
            });
            let total = entries.len();
            let mut sessions = Vec::new();
            let mut bytes = 0;
            let max = if index { INDEX_LIMIT } else { MAX_LIMIT };
            for entry in entries
                .into_iter()
                .skip(offset.unwrap_or(0))
                .take(limit.unwrap_or(50).clamp(1, max))
            {
                // Keep titles, usage and transcripts out of the navigation index.
                let s = entry.session;
                let row = if index {
                    let mut row = json!({"app":s.app, "id":s.id, "cwd":s.cwd, "updated":s.updated});
                    if let Some(next) = s.continued_in {
                        row["continuedIn"] = Value::String(next);
                    }
                    projects.annotate(&s.cwd, &mut row);
                    row
                } else {
                    serde_json::to_value(s).unwrap()
                };
                bytes += serde_json::to_vec(&row).unwrap().len() + 1;
                if bytes > PAGE_BYTES {
                    break;
                }
                sessions.push(row);
            }
            Ok(json!({"sessions": sessions, "total": total}))
        }
        Request::Messages {
            app,
            id,
            q,
            offset,
            limit,
        } => {
            if !valid_id(&id) {
                return Err("agent_history.invalid_id".into());
            }
            let q = search(q)?;
            let source = lock()
                .lookup(homes, app, &id)
                .ok_or("agent_history.not_found")?;
            let mut page = source.read(
                app,
                &id,
                &q,
                offset.unwrap_or(0),
                limit.unwrap_or(50).clamp(1, MAX_LIMIT),
            )?;
            page.items.reverse();
            Ok(json!({"messages": page.items, "more": page.more}))
        }
    }
}

impl Source {
    fn read<'a>(
        &self,
        app: App,
        id: &str,
        q: &'a str,
        offset: usize,
        limit: usize,
    ) -> Result<messages::Page<'a>, String> {
        let mut page = messages::Page::new(q, offset, limit);
        match self {
            Source::Transcript(path) => {
                jsonl::backwards(path, |v| page.add(messages::decode(app, &v)))
                    .map_err(|_| "agent_history.read_failed")?;
            }
            Source::OpenCode(path) => {
                sqlite::messages(path, id, &mut page).map_err(|_| "agent_history.read_failed")?;
            }
            Source::Summary => {}
        }
        Ok(page)
    }
}
