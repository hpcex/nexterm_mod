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

fn uses_route(session: &SessionConfig) -> bool {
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
