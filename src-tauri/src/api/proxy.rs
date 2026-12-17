//! Requests' own proxies (`nexterm.json` `requestProxies`) on the app side. The engine applies
//! them to everything that goes through `run` (sends, the runner, MCP, `bru.sendRequest` /
//! `bru.runRequest`); here: the connector for what the app connects itself (WebSocket and gRPC
//! from the editors, server reflection, their token requests, "open in browser"), what
//! "inherit" means for a pane (shown in the request's settings), and a request's proxy for "copy
//! as command" / "run in terminal".
//!
//! An unsaved request has no entry in `nexterm.json` yet: the pane sends its own settings with
//! each command (`requestSettings` of the args), and they win over `nexterm.json` for that call
//! ([`own_settings`]); the trust rules are the same.

use std::sync::Arc;

use anyhow::{anyhow, Result};
use nexterm_api::collection::RequestSettings;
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

/// A request's own settings: `given` with the call (an unsaved request's, which `nexterm.json`
/// does not have yet), else `nexterm.json`'s for `path`.
pub fn own_settings(state: &CollectionState, path: &str, given: Option<&RequestSettings>) -> RequestSettings {
    given.cloned().unwrap_or_else(|| RequestSettings::of_path(state.collection.root(), path))
}

/// The pane's connector with a request's own proxy setting (`own`, see [`own_settings`]) applied
/// (variables from `scopes`, the request's).
pub async fn request_connector(apis: &ApiManager, instance_id: &str, sink: Arc<dyn TerminalSink>, state: &CollectionState, own: &RequestSettings, scopes: &Scopes) -> Result<Arc<dyn Connector>> {
    let base = apis.connector(instance_id, sink).await.map_err(|e| anyhow!("无法建立网络路由：{e:#}"))?;
    proxy::request_connector(&base, &own.proxy(), policy(state), scopes)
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

/// A request's proxy setting (`own`, see [`own_settings`]) as a command takes it, and variables
/// it uses that are not defined. Its own proxy only for a trusted collection; a broken setting
/// gives none.
pub fn command_proxy(state: &CollectionState, own: &RequestSettings, scopes: &Scopes) -> (Option<CommandProxy>, Vec<String>) {
    match own.proxy() {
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
        let by_path = |s: &CollectionState, p: &str| command_proxy(s, &own_settings(s, p, None), &scopes);
        assert_eq!(by_path(&trusted, "a.yml"), (Some(CommandProxy::Direct), vec![]));
        assert_eq!(by_path(&trusted, "other.yml"), (None, vec![]));
        let (p, missing) = by_path(&trusted, "b.yml");
        assert_eq!(missing, ["pw"]);
        let v = serde_json::to_value(p.unwrap()).unwrap();
        assert_eq!(v["mode"], "custom");
        assert_eq!(v["url"], "socks5h://u:%7B%7Bpw%7D%7D@p.corp:1080");
        assert_eq!(v["bypass"], json!(["localhost"]));
        // Not trusted: its own proxy is not used, so the command has none.
        let untrusted = state("path:c:/somewhere");
        assert_eq!(by_path(&untrusted, "b.yml"), (None, vec![]));
        assert_eq!(by_path(&untrusted, "a.yml").0, Some(CommandProxy::Direct));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_given_with_a_call_win_over_nexterm_json() {
        let dir = std::env::temp_dir().join(format!("nexterm-api-own-{}", uuid::Uuid::new_v4().simple()));
        nexterm_api::collection::Collection::create(&dir, "c").unwrap();
        std::fs::write(dir.join("nexterm.json"), json!({ "requestProxies": { "a.yml": { "mode": "direct" } }, "insecureTlsRequests": { "a.yml": true } }).to_string()).unwrap();
        let state = CollectionState {
            key: "id:test".into(),
            collection: nexterm_api::collection::Collection::open(&dir).unwrap(),
            runtime_vars: Default::default(),
            env_overrides: Default::default(),
            cookies: Default::default(),
            signature: std::sync::Mutex::new(0),
        };
        // None given: nexterm.json's for the path.
        let saved = own_settings(&state, "a.yml", None);
        assert_eq!(saved.proxy(), RequestProxy::Direct);
        assert_eq!(saved.insecure_tls, Some(true));
        // Given (an unsaved request at a path nexterm.json happens to have): only what was given.
        let given = RequestSettings { proxy: Some(json!({ "mode": "custom", "config": { "protocol": "http", "hostname": "draft.proxy", "port": 3128 } })), insecure_tls: None };
        let own = own_settings(&state, "a.yml", Some(&given));
        assert_eq!(own, given);
        let (p, _) = command_proxy(&state, &own, &Scopes::default());
        assert_eq!(serde_json::to_value(p.unwrap()).unwrap()["url"], "http://draft.proxy:3128");
        // Inherit given: no proxy option, even though nexterm.json says "no proxy" for the path.
        let inherit = own_settings(&state, "a.yml", Some(&RequestSettings::default()));
        assert_eq!(command_proxy(&state, &inherit, &Scopes::default()), (None, vec![]));
        assert_eq!(inherit.insecure_tls, None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
