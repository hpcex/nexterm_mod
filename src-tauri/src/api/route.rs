//! The network route of an API pane: the session's proxy / SSH jump host / remote node, through
//! `db::transport::Dialer` like database and file sessions, as a `nexterm_api::net::Connector`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use futures_util::future::BoxFuture;
use nexterm_api::net::{Connector, Dialed, DirectConnector};
use serde::{Deserialize, Serialize};

use crate::db::transport::Dialer;
use crate::manager::TerminalSink;
use crate::models::SessionConfig;

const TIMEOUT: Duration = Duration::from_secs(30);

pub struct DialerConnector {
    dialer: Arc<Dialer>,
    desc: String,
}

impl Connector for DialerConnector {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        Box::pin(async move {
            let started = Instant::now();
            let stream = self.dialer.dial(host, port).await?;
            Ok(Dialed { stream: Box::new(stream), dns: None, connect: started.elapsed(), remote_addr: None })
        })
    }

    fn describe(&self) -> String {
        // Known once the saved session's connection is found: "经 prod-bastion（复用窗格的连接）".
        self.dialer.via_route().map(|r| format!("经 {r}")).unwrap_or_else(|| self.desc.clone())
    }
}

/// A route override chosen in the pane ("经由" picker), not saved with the session.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Route {
    /// What the session is configured with.
    #[default]
    Session,
    Direct,
    /// Through a saved SSH session (its open pane's connection when there is one).
    Via {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    /// Through a remote node.
    Node { id: String },
}

/// The session with `route` applied.
pub fn routed_session(session: &SessionConfig, route: &Route) -> SessionConfig {
    let mut s = session.clone();
    match route {
        Route::Session => {}
        Route::Direct => {
            s.proxy = None;
            s.jump_host = None;
            s.node = None;
            s.via = None;
        }
        Route::Via { session_id } => {
            s.proxy = None;
            s.jump_host = None;
            s.node = None;
            s.via = Some(session_id.clone());
        }
        Route::Node { id } => {
            s.proxy = None;
            s.jump_host = None;
            s.via = None;
            s.node = Some(id.clone());
        }
    }
    s
}

pub fn uses_route(session: &SessionConfig) -> bool {
    let jump = session.jump_host.as_ref().is_some_and(|j| j.enabled && !j.host.trim().is_empty());
    let proxy = session.proxy.as_ref().is_some_and(crate::net::is_enabled);
    let node = crate::node_manager::session_node(session).is_some();
    jump || proxy || node || session.via_session().is_some()
}

/// How the route reads in the timeline.
pub fn describe(session: &SessionConfig) -> String {
    if session.via_session().is_some() {
        return "经由会话".into();
    }
    if let Some(j) = session.jump_host.as_ref().filter(|j| j.enabled && !j.host.trim().is_empty()) {
        return format!("经跳板机 {}:{}", j.host.trim(), j.port);
    }
    if let Some(n) = crate::node_manager::session_node(session) {
        return format!("经节点 {n}");
    }
    if let Some(p) = session.proxy.as_ref().filter(|p| crate::net::is_enabled(p)) {
        return format!("经 {} 代理 {}:{}", p.kind.to_uppercase(), p.host, p.port);
    }
    "直连".into()
}

/// A connector for the session's route. Logs in to the jump host now, so a bad login fails here.
pub async fn connector_for(instance_id: &str, session: &SessionConfig, sink: Arc<dyn TerminalSink>) -> Result<Arc<dyn Connector>> {
    if !uses_route(session) {
        return Ok(Arc::new(DirectConnector { timeout: TIMEOUT }));
    }
    let dialer = Dialer::new(instance_id, session, sink, TIMEOUT).await?;
    Ok(Arc::new(DialerConnector { dialer, desc: describe(session) }))
}

/// The proxy of a collection file (`opencollection.yml` `config.proxy`, Bruno's format):
/// used when the session itself goes direct and the collection is trusted. `inherit` (Bruno's
/// "use the app setting") and `disabled` mean direct here.
pub fn collection_proxy(root: &serde_json::Value) -> Option<(crate::models::ProxyConfig, Vec<String>)> {
    use serde_json::Value;
    let p = root.pointer("/config/proxy")?;
    if p.get("disabled").and_then(Value::as_bool) == Some(true) || p.get("inherit").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    let c = p.get("config")?;
    let host = c.get("hostname").and_then(Value::as_str).map(str::trim).filter(|h| !h.is_empty())?.to_string();
    let port = match c.get("port") {
        Some(Value::Number(n)) => n.as_u64().map(|n| n as u16),
        Some(Value::String(s)) => s.trim().parse().ok(),
        _ => None,
    }?;
    let kind = match c.get("protocol").and_then(Value::as_str).unwrap_or("http") {
        "socks5" | "socks5h" => "socks5",
        "socks4" | "socks4a" => "socks4",
        _ => "http",
    };
    let auth = c.get("auth").filter(|a| a.get("disabled").and_then(Value::as_bool) != Some(true));
    let field = |k: &str| auth.and_then(|a| a.get(k)).and_then(Value::as_str).map(str::to_string).filter(|s| !s.is_empty());
    let bypass = c
        .get("bypassProxy")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split([',', ';'])
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    Some((crate::models::ProxyConfig { kind: kind.into(), host, port, username: field("username"), password: field("password"), command: None }, bypass))
}

/// Whether `host` is in a bypass list (`*.example.com`, `.example.com`, `example.com`, `*`).
pub fn bypassed(host: &str, list: &[String]) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    list.iter().any(|p| {
        let p = p.trim();
        p == "*" || p == host || p.strip_prefix("*.").or_else(|| p.strip_prefix('.')).is_some_and(|suffix| host == suffix || host.ends_with(&format!(".{suffix}")))
    })
}

/// Direct, except through the collection's proxy for hosts not bypassed.
pub struct CollectionProxyConnector {
    pub proxy: crate::models::ProxyConfig,
    pub bypass: Vec<String>,
}

impl Connector for CollectionProxyConnector {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        Box::pin(async move {
            if bypassed(host, &self.bypass) {
                return DirectConnector { timeout: TIMEOUT }.dial(host, port).await;
            }
            let started = Instant::now();
            let tcp = crate::net::connect_tcp(host, port, Some(&self.proxy), TIMEOUT).await?;
            Ok(Dialed { stream: Box::new(tcp), dns: None, connect: started.elapsed(), remote_addr: None })
        })
    }

    fn describe(&self) -> String {
        format!("经集合代理 {}:{}", self.proxy.host, self.proxy.port)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn collection_proxy_like_bruno() {
        let root = json!({ "config": { "proxy": { "inherit": false, "config": { "protocol": "socks5", "hostname": "p.local", "port": "1080", "auth": { "username": "u", "password": "" }, "bypassProxy": "localhost, *.corp" } } } });
        let (p, bypass) = collection_proxy(&root).unwrap();
        assert_eq!((p.kind.as_str(), p.host.as_str(), p.port, p.username.as_deref(), p.password.as_deref()), ("socks5", "p.local", 1080, Some("u"), None));
        assert!(bypassed("LOCALHOST", &bypass));
        assert!(bypassed("api.corp", &bypass));
        assert!(!bypassed("corp.example", &bypass));
        assert!(collection_proxy(&json!({ "config": { "proxy": { "inherit": true, "config": { "hostname": "x", "port": 1 } } } })).is_none());
        assert!(collection_proxy(&json!({ "config": { "proxy": { "disabled": true, "inherit": false, "config": { "hostname": "x", "port": 1 } } } })).is_none());
    }
}
