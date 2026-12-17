//! Requests' own proxies (`nexterm.json` `requestProxies`) on the app side. The engine applies
//! them to everything that goes through `run` (sends, the runner, MCP, `bru.sendRequest` /
//! `bru.runRequest`); here: the connector for what the app connects itself (WebSocket and gRPC
//! from the editors, server reflection, their token requests, "open in browser"), what
//! "inherit" means for a pane (shown in the request's settings), and a request's proxy for "copy
//! as command" / "run in terminal".

use std::sync::Arc;

use anyhow::{anyhow, Result};
use nexterm_api::net::Connector;
use nexterm_api::proxy::{self, ProxySpec, RequestProxy, RequestProxyPolicy};
use nexterm_api::vars::{Interpolator, Scopes};
use serde::Serialize;
use tauri::State;

use super::route::RouteDesc;
use super::{ApiManager, CollectionState};
use crate::manager::TerminalSink;
use crate::AppContext;

/// A request's own proxy is used only for a trusted collection (`trust.rs`).
pub fn policy(state: &CollectionState) -> RequestProxyPolicy {
    if super::trust::trusted(&state.key) {
        RequestProxyPolicy::Apply
    } else {
        RequestProxyPolicy::Untrusted
    }
}

/// The pane's connector with the proxy setting of the request at `path` applied (variables from
/// `scopes`, the request's).
pub async fn request_connector(apis: &ApiManager, instance_id: &str, sink: Arc<dyn TerminalSink>, state: &CollectionState, path: &str, scopes: &Scopes) -> Result<Arc<dyn Connector>> {
    let base = apis.connector(instance_id, sink).await.map_err(|e| anyhow!("无法建立网络路由：{e:#}"))?;
    let setting = proxy::request_proxy(state.collection.root(), path);
    proxy::request_connector(&base, &setting, policy(state), scopes)
}

/// A request's proxy for its command line (`--proxy` for curl ...).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum CommandProxy {
    /// The request turns proxies off.
    Direct,
    #[serde(rename_all = "camelCase")]
    Custom {
        /// `socks5h://user:pass@host:port` (curl's form).
        url: String,
        /// http, https, socks4, socks5.
        protocol: String,
        host: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        password: Option<String>,
        bypass: Vec<String>,
    },
}

impl From<ProxySpec> for CommandProxy {
    fn from(p: ProxySpec) -> Self {
        CommandProxy::Custom { url: p.url(), protocol: p.protocol.as_str().into(), host: p.host, port: p.port, username: p.username, password: p.password, bypass: p.bypass }
    }
}

/// The proxy setting of the request at `path` as a command takes it, and variables it uses that
/// are not defined. Its own proxy only for a trusted collection; a broken setting gives none.
pub fn command_proxy(state: &CollectionState, path: &str, scopes: &Scopes) -> (Option<CommandProxy>, Vec<String>) {
    match proxy::request_proxy(state.collection.root(), path) {
        RequestProxy::Inherit => (None, Vec::new()),
        RequestProxy::Direct => (Some(CommandProxy::Direct), Vec::new()),
        RequestProxy::Custom(_) if policy(state) != RequestProxyPolicy::Apply => (None, Vec::new()),
        RequestProxy::Custom(config) => {
            let mut interp = Interpolator::new(scopes);
            let config = nexterm_api::prepare::interpolate_value(&config, &mut interp);
            (ProxySpec::from_config(&config).ok().map(CommandProxy::from), interp.take_unresolved())
        }
    }
}

/// What "inherit" means for the requests of a pane: the collection's proxy when it applies (the
/// session goes direct and the collection is trusted), else the pane's route.
#[tauri::command]
pub fn api_proxy_inherit(ctx: State<'_, AppContext>, instance_id: String) -> Result<RouteDesc, String> {
    ctx.apis.inherited_route(&instance_id).ok_or_else(|| "窗格未打开".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn command_proxies() {
        let dir = std::env::temp_dir().join(format!("nexterm-api-proxy-{}", uuid::Uuid::new_v4().simple()));
        nexterm_api::collection::Collection::create(&dir, "c").unwrap();
        std::fs::write(
            dir.join("nexterm.json"),
            json!({ "requestProxies": { "a.yml": { "mode": "direct" }, "b.yml": { "mode": "custom", "config": { "protocol": "socks5", "hostname": "{{ph}}", "port": 1080, "auth": { "username": "u", "password": "{{pw}}" }, "bypassProxy": "localhost" } } } }).to_string(),
        )
        .unwrap();
        // Managed collections (`id:`) are trusted.
        let state = |key: &str| CollectionState {
            key: key.into(),
            collection: nexterm_api::collection::Collection::open(&dir).unwrap(),
            runtime_vars: Default::default(),
            env_overrides: Default::default(),
            cookies: Default::default(),
            signature: std::sync::Mutex::new(0),
        };
        let trusted = state("id:test");
        let mut scopes = Scopes::default();
        scopes.runtime.insert("ph".into(), json!("p.corp"));
        assert_eq!(command_proxy(&trusted, "a.yml", &scopes), (Some(CommandProxy::Direct), vec![]));
        assert_eq!(command_proxy(&trusted, "other.yml", &scopes), (None, vec![]));
        let (p, missing) = command_proxy(&trusted, "b.yml", &scopes);
        assert_eq!(missing, ["pw"]);
        let v = serde_json::to_value(p.unwrap()).unwrap();
        assert_eq!(v["mode"], "custom");
        assert_eq!(v["url"], "socks5h://u:%7B%7Bpw%7D%7D@p.corp:1080");
        assert_eq!(v["bypass"], json!(["localhost"]));
        // Not trusted: its own proxy is not used, so the command has none.
        let untrusted = state("path:c:/somewhere");
        assert_eq!(command_proxy(&untrusted, "b.yml", &scopes), (None, vec![]));
        assert_eq!(command_proxy(&untrusted, "a.yml", &scopes).0, Some(CommandProxy::Direct));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
