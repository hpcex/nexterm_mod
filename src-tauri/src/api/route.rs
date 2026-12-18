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
use nexterm_api::proxy::{ProxyConnector, ProxySource};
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
    /// The collection file's proxy (`opencollection.yml` `config.proxy`; `nexterm_api::proxy`).
    /// `bypassed`: a host of its bypass list, reached without it.
    CollectionProxy {
        host: String,
        port: u16,
        #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        bypassed: bool,
    },
    /// A request's own proxy (`nexterm.json` `requestProxies`), reached over `over` (the pane's
    /// route; none: direct). `bypassed`: a host of its bypass list.
    RequestProxy {
        #[serde(rename = "type")]
        kind: String,
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        bypassed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        over: Option<Box<RouteDesc>>,
    },
    /// The request turned proxies off: the route (`over`, none: direct) without the collection's.
    NoProxy {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        over: Option<Box<RouteDesc>>,
    },
    /// The request's own proxy was ignored (the collection is not trusted).
    ProxyIgnored {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        over: Option<Box<RouteDesc>>,
    },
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
            RouteDesc::CollectionProxy { bypassed: true, .. } => "直连（不经集合代理的主机）".into(),
            RouteDesc::CollectionProxy { host, port, .. } => format!("经集合代理 {host}:{port}"),
            RouteDesc::RequestProxy { bypassed: true, over, .. } => format!("{}（不经请求代理的主机）", over_text(over)),
            RouteDesc::RequestProxy { kind, host, port, over, .. } => match over {
                Some(o) => format!("经请求代理 {} {host}:{port}（{}）", kind.to_uppercase(), o.text()),
                None => format!("经请求代理 {} {host}:{port}", kind.to_uppercase()),
            },
            RouteDesc::NoProxy { over } => format!("{}（此请求不使用代理）", over_text(over)),
            RouteDesc::ProxyIgnored { over } => format!("{}（集合未受信任，未使用请求自己的代理）", over_text(over)),
        }
    }
}

fn over_text(over: &Option<Box<RouteDesc>>) -> String {
    over.as_deref().map(RouteDesc::text).unwrap_or_else(|| RouteDesc::Direct.text())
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
            Ok(Dialed { stream: Box::new(stream), dns: None, connect: started.elapsed(), remote_addr: None, route: None })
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
            Ok(Dialed { stream: Box::new(stream), dns: None, connect: started.elapsed(), remote_addr: None, route: None })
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

/// The pane's connector when the session goes direct and the collection file has a proxy
/// (`opencollection.yml` `config.proxy`; used only for a trusted collection): that proxy over a
/// direct route (`nexterm_api::proxy`; a request that turns proxies off or has its own goes
/// around it).
pub fn collection_proxy_connector(proxy: nexterm_api::proxy::ProxySpec) -> Arc<dyn Connector> {
    Arc::new(ProxyConnector::new(Arc::new(Direct(DirectConnector { timeout: TIMEOUT })), proxy, ProxySource::Collection))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn proxy_routes_from_the_engine_read_as_text() {
        // `nexterm_api::proxy` connectors describe themselves in this format (`types/api.ts` too).
        let proxy = nexterm_api::proxy::collection_proxy(&json!({ "config": { "proxy": { "inherit": false, "config": { "protocol": "socks5", "hostname": "p.local", "port": 1080 } } } })).unwrap();
        let collection = collection_proxy_connector(proxy);
        let desc = RouteDesc::of(&*collection);
        assert_eq!(desc, RouteDesc::CollectionProxy { host: "p.local".into(), port: 1080, kind: Some("socks5".into()), bypassed: false });
        assert_eq!(desc.text(), "经集合代理 p.local:1080");
        // A request's own proxy over a jump host; no proxy; ignored; bypassed.
        let jump = json!({ "kind": "jump", "host": "j", "port": 22 });
        let own = json!({ "kind": "requestProxy", "type": "http", "host": "p", "port": 3128, "over": jump });
        assert_eq!(route_text(&own.to_string()), "经请求代理 HTTP p:3128（经跳板机 j:22）");
        let parsed: RouteDesc = serde_json::from_value(own.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), own);
        assert_eq!(route_text(&json!({ "kind": "noProxy" }).to_string()), "直连（此请求不使用代理）");
        assert_eq!(route_text(&json!({ "kind": "proxyIgnored", "over": jump }).to_string()), "经跳板机 j:22（集合未受信任，未使用请求自己的代理）");
        assert_eq!(route_text(&json!({ "kind": "requestProxy", "type": "socks5", "host": "p", "port": 1, "bypassed": true }).to_string()), "直连（不经请求代理的主机）");
        assert_eq!(route_text(&json!({ "kind": "collectionProxy", "host": "p", "port": 1, "bypassed": true }).to_string()), "直连（不经集合代理的主机）");
        // What a request with no proxy of its own goes through instead of the collection's.
        let under = collection.route().expect("the route under the collection proxy");
        assert_eq!(RouteDesc::of(&*under), RouteDesc::Direct);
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
        assert_eq!(serde_json::to_value(RouteDesc::CollectionProxy { host: "h".into(), port: 1, kind: None, bypassed: false }).unwrap(), json!({ "kind": "collectionProxy", "host": "h", "port": 1 }));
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
