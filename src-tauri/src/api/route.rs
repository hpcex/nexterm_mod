//! The network route of an API pane: the session's proxy / SSH jump host / remote node, through
//! `db::transport::Dialer` like database and file sessions, as a `nexterm_api::net::Connector`;
//! or an open SSH pane chosen in the pane ([`Route::Pane`], also quick connections).
//!
//! What a route is goes to the frontend as a [`RouteDesc`] (names only; the panes render it in
//! the UI's language, `utils/apiRoute.ts`). The connectors' `describe()` — the timeline's
//! "route" — is that as JSON.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use futures_util::future::BoxFuture;
use nexterm_api::net::{Connector, Dialed, DirectConnector};
use serde::{Deserialize, Serialize};

use crate::db::transport::Dialer;
use crate::manager::TerminalSink;
use crate::models::SessionConfig;
use crate::via::{ViaLink, ViaRoute};

const TIMEOUT: Duration = Duration::from_secs(30);

/// What a route is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RouteDesc {
    Direct,
    /// Through a saved SSH session; `route` (its open pane's connection or a background login)
    /// once the connection is known.
    Via {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        route: Option<ViaRoute>,
    },
    /// Through an open SSH pane ([`Route::Pane`]).
    Pane {
        #[serde(rename = "paneId")]
        pane_id: String,
        name: String,
    },
    Jump { host: String, port: u16 },
    Node { id: String },
    Proxy {
        #[serde(rename = "type")]
        kind: String,
        host: String,
        port: u16,
    },
    /// The collection file's proxy (`opencollection.yml` `config.proxy`).
    CollectionProxy { host: String, port: u16 },
}

impl RouteDesc {
    /// The timeline's route (`Connector::describe`).
    pub fn json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// What a connector says it is (`Direct` for one that does not describe itself as JSON).
    pub fn of(connector: &dyn Connector) -> Self {
        serde_json::from_str(&connector.describe()).unwrap_or(RouteDesc::Direct)
    }

    /// As text, for the agent (MCP) and logs.
    pub fn text(&self) -> String {
        match self {
            RouteDesc::Direct => "直连".into(),
            RouteDesc::Via { route: Some(r), .. } => format!("经 {}", r.text()),
            RouteDesc::Via { session_id, route: None } => format!("经由会话 {session_id}"),
            RouteDesc::Pane { name, pane_id } => format!("经 SSH 窗格 {}", if name.is_empty() { pane_id } else { name }),
            RouteDesc::Jump { host, port } => format!("经跳板机 {host}:{port}"),
            RouteDesc::Node { id } => format!("经节点 {id}"),
            RouteDesc::Proxy { kind, host, port } => format!("经 {} 代理 {host}:{port}", kind.to_uppercase()),
            RouteDesc::CollectionProxy { host, port } => format!("经集合代理 {host}:{port}"),
        }
    }
}

/// A timeline's route (JSON from the app's connectors) as text; other text as is.
pub fn route_text(raw: &str) -> String {
    serde_json::from_str::<RouteDesc>(raw).map(|d| d.text()).unwrap_or_else(|_| raw.to_string())
}

/// Straight from this computer.
pub struct Direct(DirectConnector);

impl Connector for Direct {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        self.0.dial(host, port)
    }

    fn describe(&self) -> String {
        RouteDesc::Direct.json()
    }
}

pub struct DialerConnector {
    dialer: Arc<Dialer>,
    desc: RouteDesc,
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
        // Through a saved session: known once its connection is found (an open pane's or a
        // background login), and it can change (the pane closed).
        match (&self.desc, self.dialer.via_route()) {
            (RouteDesc::Via { session_id, .. }, Some(route)) => RouteDesc::Via { session_id: session_id.clone(), route: Some(route) }.json(),
            _ => self.desc.json(),
        }
    }
}

/// Through an open SSH pane: channels on its connection, borrowed (closing the pane keeps it
/// while the connector lives). When it broke, the pane is looked up again.
pub struct PaneConnector {
    pane_id: String,
    link: tokio::sync::Mutex<Option<Arc<ViaLink>>>,
    name: Mutex<String>,
}

impl PaneConnector {
    /// Borrows the pane's connection now, so a closed pane fails here.
    pub fn new(pane_id: &str) -> Result<Self> {
        let link = crate::via::pane_link(pane_id)?;
        let name = link.route().name.clone();
        Ok(Self { pane_id: pane_id.to_string(), link: tokio::sync::Mutex::new(Some(Arc::new(link))), name: Mutex::new(name) })
    }

    async fn link(&self) -> Result<Arc<ViaLink>> {
        let mut slot = self.link.lock().await;
        if let Some(l) = slot.as_ref().filter(|l| !l.is_closed()) {
            return Ok(Arc::clone(l));
        }
        *slot = None;
        let l = Arc::new(crate::via::pane_link(&self.pane_id)?);
        *self.name.lock().unwrap_or_else(|e| e.into_inner()) = l.route().name.clone();
        *slot = Some(Arc::clone(&l));
        Ok(l)
    }
}

impl Connector for PaneConnector {
    fn dial<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, Result<Dialed>> {
        Box::pin(async move {
            let started = Instant::now();
            let link = self.link().await?;
            let stream = tokio::time::timeout(TIMEOUT, link.open(host, port)).await.with_context(|| format!("连接超时 ({host}:{port})"))??;
            Ok(Dialed { stream: Box::new(stream), dns: None, connect: started.elapsed(), remote_addr: None })
        })
    }

    fn describe(&self) -> String {
        RouteDesc::Pane { pane_id: self.pane_id.clone(), name: self.name.lock().unwrap_or_else(|e| e.into_inner()).clone() }.json()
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
    /// Through an open SSH pane, saved session or not (`instance_id` of the pane).
    Pane {
        #[serde(rename = "paneId")]
        pane_id: String,
    },
}

/// The session with `route` applied (an SSH pane: none of the session's own routes).
pub fn routed_session(session: &SessionConfig, route: &Route) -> SessionConfig {
    let mut s = session.clone();
    match route {
        Route::Session => {}
        Route::Direct | Route::Pane { .. } => {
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

/// What a session's route is, before connecting.
pub fn describe(session: &SessionConfig) -> RouteDesc {
    if let Some(id) = session.via_session() {
        return RouteDesc::Via { session_id: id.to_string(), route: None };
    }
    if let Some(j) = session.jump_host.as_ref().filter(|j| j.enabled && !j.host.trim().is_empty()) {
        return RouteDesc::Jump { host: j.host.trim().to_string(), port: j.port };
    }
    if let Some(n) = crate::node_manager::session_node(session) {
        return RouteDesc::Node { id: n.to_string() };
    }
    if let Some(p) = session.proxy.as_ref().filter(|p| crate::net::is_enabled(p)) {
        return RouteDesc::Proxy { kind: p.kind.to_ascii_lowercase(), host: p.host.clone(), port: p.port };
    }
    RouteDesc::Direct
}

/// What `route` makes of the session's route, before connecting.
pub fn describe_route(session: &SessionConfig, route: &Route) -> RouteDesc {
    match route {
        Route::Pane { pane_id } => RouteDesc::Pane { pane_id: pane_id.clone(), name: crate::via::pane_name(pane_id).unwrap_or_default() },
        _ => describe(&routed_session(session, route)),
    }
}

/// A connector for the session's route. Logs in to the jump host now, so a bad login fails here.
pub async fn connector_for(instance_id: &str, session: &SessionConfig, sink: Arc<dyn TerminalSink>) -> Result<Arc<dyn Connector>> {
    if !uses_route(session) {
        return Ok(Arc::new(Direct(DirectConnector { timeout: TIMEOUT })));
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
        RouteDesc::CollectionProxy { host: self.proxy.host.clone(), port: self.proxy.port }.json()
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

    #[test]
    fn routes_and_descriptions_keep_their_wire_format() {
        // `types/api.ts` ApiRoute / ApiRouteDesc.
        let pane: Route = serde_json::from_value(json!({ "kind": "pane", "paneId": "p1" })).unwrap();
        assert_eq!(pane, Route::Pane { pane_id: "p1".into() });
        assert_eq!(serde_json::from_value::<Route>(json!({ "kind": "via", "sessionId": "s" })).unwrap(), Route::Via { session_id: "s".into() });
        let via = RouteDesc::Via { session_id: "s".into(), route: Some(ViaRoute { name: "bastion".into(), pane: Some("bastion (2)".into()) }) };
        assert_eq!(serde_json::to_value(&via).unwrap(), json!({ "kind": "via", "sessionId": "s", "route": { "name": "bastion", "pane": "bastion (2)" } }));
        assert_eq!(serde_json::from_str::<RouteDesc>(&via.json()).unwrap(), via);
        let proxy = RouteDesc::Proxy { kind: "socks5".into(), host: "p".into(), port: 1080 };
        assert_eq!(serde_json::to_value(&proxy).unwrap(), json!({ "kind": "proxy", "type": "socks5", "host": "p", "port": 1080 }));
        assert_eq!(serde_json::to_value(RouteDesc::CollectionProxy { host: "h".into(), port: 1 }).unwrap()["kind"], "collectionProxy");
        assert_eq!(RouteDesc::of(&Direct(DirectConnector::default())), RouteDesc::Direct);
        // Plain text from a connector of the engine: shown as direct.
        assert_eq!(RouteDesc::of(&DirectConnector::default()), RouteDesc::Direct);
        assert_eq!(route_text(&via.json()), "经 bastion（复用窗格“bastion (2)”的连接）");
        assert_eq!(route_text(&proxy.json()), "经 SOCKS5 代理 p:1080");
        assert_eq!(route_text("直连"), "直连");
    }

    #[test]
    fn a_pane_route_drops_the_session_routes() {
        let mut s = SessionConfig { via: Some("bastion".into()), node: Some("1234567890".into()), protocol: crate::models::ProtocolType::Api, ..Default::default() };
        s.jump_host = Some(serde_json::from_value(json!({ "enabled": true, "host": "j", "port": 22, "username": "u", "authType": "password" })).unwrap());
        assert_eq!(describe(&s), RouteDesc::Via { session_id: "bastion".into(), route: None });
        let routed = routed_session(&s, &Route::Pane { pane_id: "p".into() });
        assert!(routed.via.is_none() && routed.node.is_none() && routed.jump_host.is_none());
        assert!(!uses_route(&routed));
        assert_eq!(describe(&routed_session(&s, &Route::Direct)), RouteDesc::Direct);
        assert_eq!(describe(&routed_session(&s, &Route::Node { id: "1".into() })), RouteDesc::Node { id: "1".into() });
    }
}
