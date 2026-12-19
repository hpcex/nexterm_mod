//! Bounded, read-only requests shared by the desktop, node and phone.
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::Semaphore;

pub fn validate(req: &Value) -> Result<(), String> {
    let index = req["index"] == true;
    let max_limit = if index { 2000 } else { 100 };
    if !matches!(req["op"].as_str(), Some("list" | "messages"))
        || req["q"].as_str().unwrap_or("").len() > 1024
        || req
            .get("offset")
            .is_some_and(|v| !matches!(v.as_u64(), Some(0..=1_000_000)))
        || req
            .get("limit")
            .is_some_and(|v| !v.as_u64().is_some_and(|n| (1..=max_limit).contains(&n)))
        || req
            .get("index")
            .is_some_and(|v| !v.is_boolean() || req["op"] != "list")
        || req.get("q").is_some_and(|v| !v.is_string())
        || req.get("fullText").is_some_and(|v| !v.is_boolean())
        || req.to_string().len() > if req.get("ids").is_some() { 8192 } else { 4096 }
    {
        return Err("Invalid Agent history request".into());
    }
    if let Some(keys) = req.get("ids") {
        let valid = keys.as_array().is_some_and(|keys| {
            (1..=20).contains(&keys.len())
                && keys.iter().all(|pair| {
                    pair.as_array().is_some_and(|p| p.len() == 2)
                        && valid_session(&pair[0], &pair[1])
                })
        });
        if !valid
            || index
            || req["op"] != "list"
            || ["app", "id", "q", "fullText", "shellPid"]
                .iter()
                .any(|k| req.get(*k).is_some())
        {
            return Err("Invalid Agent session batch".into());
        }
    }
    if let Some(pid) = req.get("shellPid") {
        if index
            || req["op"] != "list"
            || req["app"] != "codex"
            || !matches!(pid.as_u64(), Some(2..=4194304))
            || ["q", "id", "offset", "fullText"]
                .iter()
                .any(|k| req.get(*k).is_some())
        {
            return Err("Invalid Agent shell".into());
        }
    }
    if (req["op"] == "messages" || req.get("id").is_some())
        && !valid_session(&req["app"], &req["id"])
    {
        return Err("Invalid Agent session".into());
    }
    Ok(())
}

fn valid_session(app: &Value, id: &Value) -> bool {
    let id = id.as_str().unwrap_or("");
    matches!(app.as_str(), Some("codex" | "claude" | "agy" | "opencode"))
        && (1..=256).contains(&id.len())
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub async fn read(req: Value) -> Result<Value, String> {
    validate(&req)?;
    static READS: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();
    let permit = READS
        .get_or_init(|| Arc::new(Semaphore::new(3)))
        .clone()
        .acquire_owned()
        .await
        .map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        crate::agent_history::query(req)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Leave room for the RPC envelope and encryption in a 1 MiB frame.
pub fn transport_page(mut page: Value) -> Result<Value, String> {
    if page.to_string().len() < 800_000 {
        return Ok(page);
    }
    if let Some(rows) = page["messages"].as_array_mut() {
        let limit = 600_000 / rows.len().max(1);
        for row in rows {
            if let Some(body) = row["text"].as_str() {
                if body.len() > limit {
                    let end = body
                        .char_indices()
                        .find(|(i, _)| *i >= limit)
                        .map_or(body.len(), |(i, _)| i);
                    row["text"] = Value::String(format!("{}\n[…]", &body[..end]));
                }
            }
        }
    }
    if page.to_string().len() >= 800_000 {
        return Err("Agent page too large".into());
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_known_history_requests() {
        assert!(validate(&json!({"op":"list","limit":2000,"index":true})).is_ok());
        assert!(validate(&json!({"op":"list","limit":2000})).is_err());
        assert!(validate(&json!({"op":"list","ids":[["codex","one"],["agy","two"]]})).is_ok());
        for ids in [
            json!([]),
            json!([["other", "a"]]),
            json!([["codex", "../a"]]),
            json!(vec![("codex", "a"); 21]),
        ] {
            assert!(validate(&json!({"op":"list","ids":ids})).is_err());
        }
        for id in ["", "../../etc/passwd", "-foo;echo", "a\nb"] {
            assert!(validate(&json!({"op":"messages","app":"codex","id":id})).is_err());
        }
        assert!(validate(&json!({"op":"messages","app":"codex","id":"thread-23"})).is_ok());
        assert!(validate(&json!({"op":"list","app":"codex","shellPid":4321})).is_ok());
        assert!(validate(&json!({"op":"list","app":"codex","shellPid":"42"})).is_err());
        assert!(validate(&json!({"op":"list","app":"claude","shellPid":4321})).is_err());
        assert!(validate(&json!({"op":"resume"})).is_err());
        let v = transport_page(json!({"messages":[{"text":"示".repeat(400000)}]})).unwrap();
        assert!(v["messages"][0]["text"].as_str().unwrap().ends_with("[…]"));
    }
}
