//! History is queried on the owning machine. Never accept paths or shell fragments
//! from the reader. Remote JSON is carried separately from the fixed helper.
use base64::{engine::general_purpose::STANDARD, Engine};
use nexterm_core::agent_access;
use serde_json::Value;
use std::time::Duration;
use tauri::State;

fn remote_query(request: &Value) -> String {
    let data = STANDARD.encode(request.to_string().as_bytes());
    let script = include_str!("agent_remote.py").replace("\r\n", "\n");
    format!("python3 -I -B - '{data}' <<'NEXTERM_HISTORY'\n{script}\nNEXTERM_HISTORY\n")
}

#[tauri::command]
pub async fn agent_history_query(
    ctx: State<'_, crate::AppContext>,
    source: String,
    request: Value,
) -> Result<Value, String> {
    agent_access::validate(&request)?;
    if request.get("shellPid").is_some() && !source.starts_with("pane:") {
        return Err("Live Agent lookup requires a terminal pane".into());
    }
    if source == "local" {
        return agent_access::read(request).await;
    }
    if let Some(id) = source.strip_prefix("node:") {
        if !ctx.nodes.status(id).online {
            return Err("节点未连接 / Node offline".into());
        }
        return ctx
            .nodes
            .rpc(id, "agent.history", request)
            .await
            .map_err(|e| e.to_string());
    }
    let pane = source
        .strip_prefix("pane:")
        .ok_or("Unknown history source")?;
    let runtime = ctx.connections.pane_runtime(pane).ok_or("Pane closed")?;
    if runtime.status != "connected" || (runtime.on_node && runtime.protocol != "ssh") {
        return Err("Pane disconnected".into());
    }
    let cmd = remote_query(&request);
    let output = match runtime.protocol.as_str() {
        "ssh" => tokio::time::timeout(
            Duration::from_secs(30),
            crate::ssh_exec(ctx, pane.to_owned(), cmd),
        )
        .await
        .map_err(|_| "SSH history request timed out")??,
        "wsl" => crate::wsl_agent_exec(ctx, pane.to_owned(), cmd).await?,
        _ => return Err("Unsupported history source".into()),
    };
    let data = output
        .lines()
        .rev()
        .find_map(|s| s.strip_prefix("NEXTERM-HISTORY "))
        .ok_or("Requires Python 3 on the remote shell")?;
    serde_json::from_str(data).map_err(|_| "Invalid remote history data".to_owned())
}

#[cfg(test)]
mod tests {
    #[test]
    fn search_terms_are_data_only() {
        let cmd = super::remote_query(
            &serde_json::json!({"op":"list","q":"'\nNEXTERM_HISTORY\n$(test)"}),
        );
        assert!(!cmd.contains("$(test)"));
        assert_eq!(cmd.matches("\nNEXTERM_HISTORY\n").count(), 1);
        assert!(!cmd.contains('\r'));
    }
}
