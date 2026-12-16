//! OAuth 2 for API panes: tokens kept per collection in `api_oauth2.json` (DPAPI), and the
//! browser step of the authorization code / implicit flows in a Nexterm window that watches its
//! navigation for the callback URL (like Bruno's Electron window), so any registered callback
//! URL works, including https ones and the implicit flow's `#access_token`. The window shows a
//! foreign page: it is not in the capabilities, so the page has no access to Nexterm's commands.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{anyhow, Result};
use futures_util::future::BoxFuture;
use nexterm_api::auth::{OAuth2Credentials, OAuth2Interactive, OAuth2Store};
use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::app_paths::data_dir;
use crate::local_secrets::Kind;

static LOCK: Mutex<()> = Mutex::new(());

fn path() -> PathBuf {
    data_dir().join("api_oauth2.json")
}

/// `{ "<collection key>": [ { url, credentialsId, credentials } ] }`
type All = BTreeMap<String, Vec<Value>>;

fn read_all() -> All {
    Kind::ApiSecrets.read(&path(), true).ok().flatten().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
}

fn write_all(all: &All) {
    let result = serde_json::to_value(all)
        .map_err(anyhow::Error::from)
        .and_then(|v| Kind::ApiSecrets.protect(v))
        .and_then(|v| crate::local_secrets::write_atomic(&path(), &v));
    if let Err(e) = result {
        eprintln!("api oauth2 store: {e:#}");
    }
}

/// The OAuth 2 tokens of one collection.
pub struct CollectionTokens {
    pub key: String,
}

fn to_entry(c: &OAuth2Credentials) -> Value {
    serde_json::json!({ "url": c.url, "credentialsId": c.credentials_id, "credentials": c.credentials })
}

fn from_entry(v: &Value) -> Option<OAuth2Credentials> {
    Some(OAuth2Credentials {
        url: v.get("url")?.as_str()?.to_string(),
        credentials_id: v.get("credentialsId")?.as_str()?.to_string(),
        credentials: v.get("credentials").cloned().unwrap_or(Value::Null),
    })
}

impl OAuth2Store for CollectionTokens {
    fn get(&self, url: &str, credentials_id: &str) -> Option<Value> {
        let _g = LOCK.lock();
        read_all().get(&self.key)?.iter().filter_map(from_entry).find(|c| c.url == url && c.credentials_id == credentials_id).map(|c| c.credentials)
    }

    fn put(&self, url: &str, credentials_id: &str, credentials: Value) {
        let _g = LOCK.lock();
        let mut all = read_all();
        let list = all.entry(self.key.clone()).or_default();
        list.retain(|e| from_entry(e).is_none_or(|c| !(c.url == url && c.credentials_id == credentials_id)));
        list.push(to_entry(&OAuth2Credentials { url: url.into(), credentials_id: credentials_id.into(), credentials }));
        write_all(&all);
    }

    fn remove(&self, url: &str, credentials_id: &str) {
        let _g = LOCK.lock();
        let mut all = read_all();
        if let Some(list) = all.get_mut(&self.key) {
            list.retain(|e| from_entry(e).is_none_or(|c| !(c.url == url && c.credentials_id == credentials_id)));
            write_all(&all);
        }
    }

    fn list(&self) -> Vec<OAuth2Credentials> {
        let _g = LOCK.lock();
        read_all().get(&self.key).map(|l| l.iter().filter_map(from_entry).collect()).unwrap_or_default()
    }
}

/// Opens the authorization page in a Nexterm window and returns the callback URL it reaches.
pub struct WindowAuthorizer {
    pub app: AppHandle,
}

const CALLBACK_DEFAULT: &str = "https://localhost/nexterm/oauth2/callback";

/// Whether `url` is (under) the callback URL: same scheme, host, port and path.
pub fn is_callback(url: &url::Url, callback: &url::Url) -> bool {
    url.scheme() == callback.scheme()
        && url.host_str() == callback.host_str()
        && url.port_or_known_default() == callback.port_or_known_default()
        && url.path().trim_end_matches('/') == callback.path().trim_end_matches('/')
}

impl OAuth2Interactive for WindowAuthorizer {
    fn authorize<'a>(&'a self, authorization_url: &'a str, callback_url: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(async move {
            let auth = url::Url::parse(authorization_url).map_err(|e| anyhow!("授权地址无效：{e}"))?;
            let callback = url::Url::parse(if callback_url.trim().is_empty() { CALLBACK_DEFAULT } else { callback_url })
                .map_err(|e| anyhow!("回调地址无效：{e}"))?;
            let (tx, rx) = tokio::sync::oneshot::channel::<Result<String>>();
            let tx = std::sync::Arc::new(Mutex::new(Some(tx)));
            let label = format!("oauth-{}", uuid::Uuid::new_v4().simple());
            let nav_tx = std::sync::Arc::clone(&tx);
            let close_app = self.app.clone();
            let close_label = label.clone();
            let window = WebviewWindowBuilder::new(&self.app, &label, WebviewUrl::External(auth))
                .title("OAuth 2.0")
                .inner_size(520.0, 720.0)
                .on_navigation(move |u| {
                    if is_callback(u, &callback) {
                        if let Some(tx) = nav_tx.lock().unwrap_or_else(|e| e.into_inner()).take() {
                            let _ = tx.send(Ok(u.to_string()));
                        }
                        let app = close_app.clone();
                        let label = close_label.clone();
                        // Not from inside the navigation callback.
                        tauri::async_runtime::spawn(async move {
                            if let Some(w) = app.get_webview_window(&label) {
                                let _ = w.close();
                            }
                        });
                        return false;
                    }
                    true
                })
                .build()
                .map_err(|e| anyhow!("无法打开授权窗口：{e}"))?;
            let closed_tx = std::sync::Arc::clone(&tx);
            window.on_window_event(move |e| {
                if matches!(e, tauri::WindowEvent::Destroyed) {
                    if let Some(tx) = closed_tx.lock().unwrap_or_else(|e| e.into_inner()).take() {
                        let _ = tx.send(Err(anyhow!("授权窗口已关闭")));
                    }
                }
            });
            match tokio::time::timeout(Duration::from_secs(600), rx).await {
                Ok(Ok(r)) => r,
                Ok(Err(_)) => Err(anyhow!("授权已取消")),
                Err(_) => {
                    let _ = window.close();
                    Err(anyhow!("等待授权超时"))
                }
            }
        })
    }

    fn default_callback_url(&self) -> Option<String> {
        Some(CALLBACK_DEFAULT.into())
    }
}

#[cfg(test)]
mod tests {
    use super::is_callback;

    #[test]
    fn callback_matching() {
        let cb = url::Url::parse("https://localhost/nexterm/oauth2/callback").unwrap();
        assert!(is_callback(&url::Url::parse("https://localhost/nexterm/oauth2/callback?code=1&state=s").unwrap(), &cb));
        assert!(is_callback(&url::Url::parse("https://localhost:443/nexterm/oauth2/callback/#access_token=x").unwrap(), &cb));
        assert!(!is_callback(&url::Url::parse("https://localhost:8443/nexterm/oauth2/callback").unwrap(), &cb));
        assert!(!is_callback(&url::Url::parse("https://idp.example.com/login").unwrap(), &cb));
    }
}
