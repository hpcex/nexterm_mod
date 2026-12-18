//! Authentication that [`crate::prepare::finalize`] leaves for the client (`Prepared.auth`):
//! Digest and NTLM answer the server's challenge ([`ChallengeAuth`]), OAuth 1, AWS SigV4 and
//! Akamai EdgeGrid sign the request, OAuth 2 fetches, caches and refreshes tokens. Behaviour
//! follows Bruno (`bruno-requests/src/auth/**`, `bruno-electron/src/ipc/network/index.js`,
//! `bruno-electron/src/utils/oauth2.js`); the auth objects are OpenCollection's
//! (`oc-types/src/common/auth*.ts`, plus Bruno's own `akamai-edgegrid`).
//!
//! Basic, bearer, API key and WSSE are applied by `finalize`; [`apply`] handles them too so
//! other protocols (WebSocket handshakes, gRPC metadata) can pass any interpolated auth object.

pub mod awsv4;
pub mod challenge;
pub mod digest;
pub mod edgegrid;
pub mod ntlm;
pub mod oauth1;
pub mod oauth2;
#[cfg(windows)]
mod sspi;

use std::path::Path;
use std::sync::Mutex;

use anyhow::{anyhow, bail, Result};
use base64::Engine;
use bytes::Bytes;
use futures_util::future::BoxFuture;
use serde_json::{Map, Value};

use crate::http::{ChallengeAuth, ClientConfig, Exchange, OutgoingRequest, RequestBody};
use crate::model::str_of;

pub use oauth2::{oauth2_clear, oauth2_fetch_token, oauth2_refresh_token, oauth2_variables, OAuth2Credentials, OAuth2Result};

/// OAuth 2 credentials (the token endpoint's JSON plus `created_at`), keyed like Bruno's
/// `oauth2Store`: the token URL (the authorization URL for the implicit flow) and the
/// credentials ID (`tokenConfig.id`, default `credentials`). One store per collection; the app
/// persists it (DPAPI), the command line runner may keep it in memory.
pub trait OAuth2Store: Send + Sync {
    fn get(&self, url: &str, credentials_id: &str) -> Option<Value>;
    fn put(&self, url: &str, credentials_id: &str, credentials: Value);
    fn remove(&self, url: &str, credentials_id: &str);
    /// Everything stored, for the `$oauth2.<id>.<key>` variables.
    fn list(&self) -> Vec<OAuth2Credentials>;

    /// Removes every entry with this credentials ID (`bru.resetOauth2Credential`).
    fn remove_id(&self, credentials_id: &str) {
        for e in self.list().into_iter().filter(|e| e.credentials_id == credentials_id) {
            self.remove(&e.url, &e.credentials_id);
        }
    }
}

/// An [`OAuth2Store`] in memory.
#[derive(Default)]
pub struct MemoryOAuth2Store {
    entries: Mutex<Vec<OAuth2Credentials>>,
}

impl OAuth2Store for MemoryOAuth2Store {
    fn get(&self, url: &str, credentials_id: &str) -> Option<Value> {
        let entries = self.entries.lock().unwrap();
        entries.iter().find(|e| e.url == url && e.credentials_id == credentials_id).map(|e| e.credentials.clone())
    }

    fn put(&self, url: &str, credentials_id: &str, credentials: Value) {
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|e| !(e.url == url && e.credentials_id == credentials_id));
        entries.push(OAuth2Credentials { url: url.to_string(), credentials_id: credentials_id.to_string(), credentials });
    }

    fn remove(&self, url: &str, credentials_id: &str) {
        self.entries.lock().unwrap().retain(|e| !(e.url == url && e.credentials_id == credentials_id));
    }

    fn list(&self) -> Vec<OAuth2Credentials> {
        self.entries.lock().unwrap().clone()
    }
}

/// The browser part of the authorization code and implicit flows, implemented by the app
/// (system browser plus a loopback listener on the callback URL).
pub trait OAuth2Interactive: Send + Sync {
    /// Opens `authorization_url` and resolves with the full URL the authorization server
    /// redirected to (`<callback>?code=...&state=...`, or `<callback>#access_token=...` for the
    /// implicit flow: a loopback listener never sees the fragment, so its page has to send
    /// `location.href` back). State checking and the code exchange are done here.
    fn authorize<'a>(&'a self, authorization_url: &'a str, callback_url: &'a str) -> BoxFuture<'a, Result<String>>;

    /// The callback URL to use when the auth has none (Bruno's default is its hosted page,
    /// which we cannot use).
    fn default_callback_url(&self) -> Option<String> {
        None
    }
}

pub struct AuthContext<'a> {
    /// For token requests: same route, TLS and proxy settings as the request.
    pub client: &'a ClientConfig,
    pub oauth2: &'a dyn OAuth2Store,
    /// `None` where no browser can be opened (command line runner, MCP): the authorization code
    /// and implicit flows then only use cached tokens.
    pub interactive: Option<&'a dyn OAuth2Interactive>,
    /// The collection directory, for relative paths (OAuth 1 private key files).
    pub collection_dir: Option<&'a Path>,
}

/// What applying the auth produced besides changes to the request.
#[derive(Default)]
pub struct Applied {
    /// Digest / NTLM: pass to [`crate::http::execute`].
    pub challenge: Option<Box<dyn ChallengeAuth>>,
    /// OAuth 2 token requests made on the way, for the timeline.
    pub exchanges: Vec<Exchange>,
    /// The OAuth 2 credentials the request used (Bruno's `request.oauth2Credentials`).
    pub oauth2: Option<OAuth2Credentials>,
}

impl std::fmt::Debug for Applied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Applied")
            .field("challenge", &self.challenge.is_some())
            .field("exchanges", &self.exchanges.len())
            .field("oauth2", &self.oauth2)
            .finish()
    }
}

/// Applies the auth left in `Prepared.auth` to the outgoing request (signing, tokens); returns a
/// challenge handler for Digest / NTLM.
pub async fn apply(auth: &Value, req: &mut OutgoingRequest, cx: &AuthContext<'_>) -> Result<Option<Box<dyn ChallengeAuth>>> {
    Ok(apply_detailed(auth, req, cx).await?.challenge)
}

/// [`apply`], also returning OAuth 2 token exchanges and credentials.
pub async fn apply_detailed(auth: &Value, req: &mut OutgoingRequest, cx: &AuthContext<'_>) -> Result<Applied> {
    let mut out = Applied::default();
    let kind = match auth {
        Value::Null => return Ok(out),
        Value::String(s) if s == "none" || s == "inherit" || s.is_empty() => return Ok(out),
        Value::Object(_) => match auth.get("type").and_then(Value::as_str) {
            Some(k) => k,
            None => bail!("认证配置无效：缺少 type"),
        },
        other => bail!("认证配置无效：{other}"),
    };
    let field = |k: &str| str_of(auth.get(k));
    match kind {
        "none" | "inherit" => {}
        "basic" => {
            let token = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", field("username"), field("password")));
            set_header(req, "Authorization", &format!("Basic {token}"));
        }
        "bearer" => set_header(req, "Authorization", &format!("Bearer {}", field("token"))),
        "apikey" => {
            let key = field("key");
            if !key.is_empty() {
                match auth.get("placement").and_then(Value::as_str) {
                    Some("query" | "queryparams") => req.url = crate::prepare::set_query_param(&req.url, &key, &field("value")),
                    _ => set_header(req, &key, &field("value")),
                }
            }
        }
        "wsse" => set_header(req, "X-WSSE", &crate::prepare::wsse_header(&field("username"), &field("password"))),
        "digest" => {
            // Bruno skips Digest without a user name.
            let username = field("username");
            if !username.trim().is_empty() {
                out.challenge = Some(Box::new(digest::DigestAuth::new(&username, &field("password"))));
            }
        }
        "ntlm" => {
            let (username, password) = (field("username"), field("password"));
            out.challenge = Some(Box::new(if username.trim().is_empty() && password.is_empty() {
                // No account given: the Windows logon (SSPI). Only where the caller allows it — a
                // collection cloned from somewhere must not make Nexterm sign in as the user to a
                // server of its choosing.
                if !cx.client.windows_logon {
                    bail!("NTLM 没有填写用户名：只有受信任的集合才能以当前 Windows 登录账户认证");
                }
                ntlm::NtlmAuth::windows_logon(&req.url)?
            } else {
                ntlm::NtlmAuth::new(&username, &password, &field("domain"))
            }));
        }
        "oauth1" => oauth1::apply(auth, req, cx.collection_dir).await?,
        "oauth2" => oauth2::apply(auth, req, cx, &mut out).await?,
        "awsv4" => awsv4::apply(auth, req).await?,
        "akamai-edgegrid" => edgegrid::apply(auth, req).await?,
        other => bail!("不支持的认证方式：{other}"),
    }
    Ok(out)
}

/// HTTP version the auth needs regardless of settings: NTLM authenticates a connection, which
/// only works over HTTP/1.1 (Bruno's `resolveRequestHttpVersion`). Set `ClientConfig.http_version`
/// to it.
pub fn required_http_version(auth: &Value) -> Option<&'static str> {
    (auth.get("type").and_then(Value::as_str) == Some("ntlm")).then_some("1.1")
}

/// Replaces every header of this name (any case) with one value.
pub(crate) fn set_header(req: &mut OutgoingRequest, name: &str, value: &str) {
    req.headers.retain(|(k, _)| !k.eq_ignore_ascii_case(name));
    req.headers.push((name.to_string(), value.to_string()));
}

pub(crate) fn header<'a>(req: &'a OutgoingRequest, name: &str) -> Option<&'a str> {
    req.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

/// The body bytes (files read from disk), at most `limit` bytes when given.
pub(crate) async fn body_bytes(body: &RequestBody, limit: Option<usize>) -> Result<Bytes> {
    match body {
        RequestBody::Empty => Ok(Bytes::new()),
        RequestBody::Bytes(b) => Ok(match limit {
            Some(l) if b.len() > l => b.slice(..l),
            _ => b.clone(),
        }),
        RequestBody::File(path) => {
            use tokio::io::AsyncReadExt;
            let file = tokio::fs::File::open(path).await.map_err(|e| anyhow!("无法读取文件 {}：{e}", path.display()))?;
            let mut buf = Vec::new();
            match limit {
                Some(l) => {
                    file.take(l as u64).read_to_end(&mut buf).await?;
                }
                None => {
                    let mut file = file;
                    file.read_to_end(&mut buf).await?;
                }
            }
            Ok(Bytes::from(buf))
        }
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Random lower-case hex.
pub(crate) fn random_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut b = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut b);
    hex(&b)
}

/// A string field, or a number written as one.
pub(crate) fn text(v: &Value, key: &str) -> String {
    str_of(v.get(key))
}

/// `true` / `false`, also as strings.
pub(crate) fn flag(v: &Value, key: &str) -> Option<bool> {
    match v.get(key) {
        Some(Value::Bool(b)) => Some(*b),
        Some(Value::String(s)) if s == "true" => Some(true),
        Some(Value::String(s)) if s == "false" => Some(false),
        _ => None,
    }
}

/// `$oauth2.<id>.<key>` → value for every stored credential (Bruno's
/// `getFormattedCollectionOauth2Credentials`), for `Scopes.oauth2`.
pub(crate) fn credential_variables(entries: &[OAuth2Credentials]) -> Map<String, Value> {
    let mut out = Map::new();
    for e in entries {
        if let Some(o) = e.credentials.as_object() {
            for (k, v) in o {
                out.insert(format!("$oauth2.{}.{k}", e.credentials_id), v.clone());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests;
