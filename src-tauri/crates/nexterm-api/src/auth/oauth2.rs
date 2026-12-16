//! OAuth 2.0 the way Bruno's desktop app does it (`bruno-electron/src/utils/oauth2.js`,
//! `ipc/network/index.js`): client credentials, password, authorization code (+ PKCE) and
//! implicit grants; client credentials in a Basic header or the body; extra parameters for the
//! authorization, token and refresh requests; tokens cached per (token URL, credentials ID) and
//! reused until they expire, then refreshed (`autoRefreshToken`) or fetched again
//! (`autoFetchToken`); the token goes into a header (with a prefix) or the query.
//!
//! Differences from Bruno: a failed token request is an error instead of sending the request
//! without a token; a refresh that fails falls back to fetching a new token when
//! `autoFetchToken` is on (Bruno's comments say so, its code sends no token); a refresh response
//! without `refresh_token` keeps the old one; the callback URL defaults to the app's listener.

use anyhow::{anyhow, bail, Result};
use bytes::Bytes;
use serde_json::{Map, Value};

use super::{flag, set_header, text, Applied, AuthContext, OAuth2Store};
use crate::http::{ClientConfig, Exchange, OutgoingRequest, RequestBody};

/// Stored credentials and where they are kept.
#[derive(Debug, Clone, PartialEq)]
pub struct OAuth2Credentials {
    /// The token URL (authorization URL for the implicit flow).
    pub url: String,
    pub credentials_id: String,
    /// The token endpoint's JSON plus `created_at` (ms).
    pub credentials: Value,
}

/// Result of an explicit fetch / refresh (the "Get Access Token" buttons).
#[derive(Debug, Clone)]
pub struct OAuth2Result {
    pub credentials: Option<OAuth2Credentials>,
    pub exchanges: Vec<Exchange>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    ClientCredentials,
    Password,
    AuthorizationCode,
    Implicit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pkce {
    S256,
    Plain,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenPlacement {
    /// `Authorization: <prefix> <token>`.
    Header(String),
    /// `?<key>=<token>`.
    Query(String),
}

/// An additional parameter: `placement` is `header`, `query` or `body`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Param {
    pub name: String,
    pub value: String,
    pub placement: String,
}

/// The `oauth2` auth object (OpenCollection shape).
#[derive(Debug, Clone)]
pub struct OAuth2Config {
    pub flow: Flow,
    pub access_token_url: String,
    pub refresh_token_url: String,
    pub authorization_url: String,
    pub callback_url: String,
    pub client_id: String,
    pub client_secret: String,
    /// `credentials.placement == basic_auth_header` (Bruno's desktop default is the body).
    pub basic_auth: bool,
    pub username: String,
    pub password: String,
    pub scope: String,
    pub state: String,
    pub pkce: Option<Pkce>,
    pub credentials_id: String,
    pub token_placement: TokenPlacement,
    pub id_token: bool,
    pub auto_fetch: bool,
    pub auto_refresh: bool,
    pub authorization_params: Vec<Param>,
    pub token_params: Vec<Param>,
    pub refresh_params: Vec<Param>,
}

fn params(v: Option<&Value>) -> Vec<Param> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|p| flag(p, "disabled") != Some(true) && flag(p, "enabled") != Some(false))
                .filter_map(|p| {
                    let name = text(p, "name").trim().to_string();
                    if name.is_empty() {
                        return None;
                    }
                    // OpenCollection `placement`; Bruno's own `sendIn` names too.
                    let placement = match (p.get("placement").or_else(|| p.get("sendIn"))).and_then(Value::as_str).unwrap_or("header") {
                        "query" | "queryparams" => "query",
                        "body" => "body",
                        _ => "header",
                    };
                    Some(Param { name, value: text(p, "value"), placement: placement.into() })
                })
                .collect()
        })
        .unwrap_or_default()
}

impl OAuth2Config {
    pub fn from_auth(auth: &Value) -> Result<OAuth2Config> {
        let flow_name = auth.get("flow").or_else(|| auth.get("grantType")).and_then(Value::as_str).unwrap_or("");
        let flow = match flow_name {
            "client_credentials" => Flow::ClientCredentials,
            "resource_owner_password_credentials" | "password" => Flow::Password,
            "authorization_code" => Flow::AuthorizationCode,
            "implicit" => Flow::Implicit,
            "" => bail!("OAuth 2.0 认证缺少授权方式（flow）"),
            other => bail!("不支持的 OAuth 2.0 授权方式：{other}"),
        };
        let empty = Value::Null;
        let credentials = auth.get("credentials").unwrap_or(&empty);
        let owner = auth.get("resourceOwner").unwrap_or(&empty);
        let token_config = auth.get("tokenConfig").unwrap_or(&empty);
        let settings = auth.get("settings").unwrap_or(&empty);
        let extra = auth.get("additionalParameters").unwrap_or(&empty);
        let token_placement = match token_config.get("placement") {
            Some(p) if p.get("query").is_some() => {
                let key = text(p, "query");
                TokenPlacement::Query(if key.is_empty() { "access_token".into() } else { key })
            }
            Some(p) if p.get("header").is_some() => TokenPlacement::Header(text(p, "header")),
            _ => TokenPlacement::Header("Bearer".into()),
        };
        let pkce = match auth.get("pkce") {
            Some(Value::Bool(true)) => Some(Pkce::S256),
            Some(p @ Value::Object(_)) if flag(p, "disabled") != Some(true) => {
                Some(if text(p, "method").eq_ignore_ascii_case("plain") { Pkce::Plain } else { Pkce::S256 })
            }
            _ => None,
        };
        let id = text(token_config, "id");
        Ok(OAuth2Config {
            flow,
            access_token_url: text(auth, "accessTokenUrl").trim().to_string(),
            refresh_token_url: text(auth, "refreshTokenUrl").trim().to_string(),
            authorization_url: text(auth, "authorizationUrl").trim().to_string(),
            callback_url: text(auth, "callbackUrl").trim().to_string(),
            client_id: text(credentials, "clientId"),
            client_secret: text(credentials, "clientSecret"),
            basic_auth: text(credentials, "placement") == "basic_auth_header",
            username: text(owner, "username"),
            password: text(owner, "password"),
            scope: text(auth, "scope"),
            state: text(auth, "state"),
            pkce: if flow == Flow::AuthorizationCode { pkce } else { None },
            credentials_id: if id.trim().is_empty() { "credentials".into() } else { id },
            token_placement,
            id_token: text(token_config, "source") == "id_token",
            auto_fetch: flag(settings, "autoFetchToken").unwrap_or(true),
            auto_refresh: flag(settings, "autoRefreshToken").unwrap_or(false),
            authorization_params: params(extra.get("authorizationRequest")),
            token_params: params(extra.get("accessTokenRequest")),
            refresh_params: params(extra.get("refreshTokenRequest")),
        })
    }

    /// Where the credentials are cached.
    pub fn cache_url(&self) -> &str {
        if self.flow == Flow::Implicit { &self.authorization_url } else { &self.access_token_url }
    }

    fn validate(&self) -> Result<()> {
        match self.flow {
            Flow::Implicit => {
                if self.authorization_url.is_empty() {
                    bail!("OAuth 2.0（implicit）缺少授权地址（Authorization URL）");
                }
            }
            _ => {
                if self.flow == Flow::AuthorizationCode && self.authorization_url.is_empty() {
                    bail!("OAuth 2.0（authorization code）缺少授权地址（Authorization URL）");
                }
                if self.access_token_url.is_empty() {
                    bail!("OAuth 2.0 缺少令牌地址（Access Token URL）");
                }
                if self.client_id.is_empty() {
                    bail!("OAuth 2.0 缺少 Client ID");
                }
            }
        }
        Ok(())
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// Bruno's `isTokenExpired`: no access token is expired, no expiry information is not.
pub fn is_expired(c: &Value) -> bool {
    if c.get("access_token").and_then(Value::as_str).is_none_or(str::is_empty) {
        return true;
    }
    match (number(c.get("expires_in")), number(c.get("created_at"))) {
        (Some(exp), Some(created)) if exp > 0.0 => now_ms() as f64 > created + exp * 1000.0,
        _ => false,
    }
}

/// `application/x-www-form-urlencoded` the way `qs.stringify` writes it (RFC 3986, `%20`).
fn qs_encode(pairs: &[(String, String)]) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", percent_encoding::utf8_percent_encode(k, SET), percent_encoding::utf8_percent_encode(v, SET)))
        .collect::<Vec<_>>()
        .join("&")
}

fn set_pair(pairs: &mut Vec<(String, String)>, k: &str, v: &str) {
    match pairs.iter_mut().find(|(pk, _)| pk == k) {
        Some(p) => p.1 = v.to_string(),
        None => pairs.push((k.to_string(), v.to_string())),
    }
}

fn append_query(url: &str, name: &str, value: &str) -> Result<String> {
    let mut u = url::Url::parse(url).map_err(|e| anyhow!("地址无效：{url}（{e}）"))?;
    u.query_pairs_mut().append_pair(name, value);
    Ok(u.to_string())
}

/// A client for token requests: the request's route and TLS settings, nothing that belongs to
/// the main response (streaming callback, spill directory, omitted headers).
fn token_client(c: &ClientConfig) -> ClientConfig {
    let mut t = ClientConfig::new(c.connector.clone());
    t.insecure = c.insecure;
    t.roots = c.roots.clone();
    t.identities = c.identities.clone();
    t.http_version = c.http_version.clone();
    t.timeout = c.timeout;
    t.max_redirects = c.max_redirects;
    t.cookies = c.cookies.clone();
    t.cancel = c.cancel.clone();
    t
}

/// POSTs a token request and returns the credentials (with `created_at`).
async fn token_request(cx: &AuthContext<'_>, cfg: &OAuth2Config, url: &str, mut data: Vec<(String, String)>, extra: &[Param], exchanges: &mut Vec<Exchange>) -> Result<Value> {
    let mut headers: Vec<(String, String)> =
        vec![("content-type".into(), "application/x-www-form-urlencoded".into()), ("Accept".into(), "application/json".into())];
    if cfg.basic_auth {
        let token = super::b64(format!("{}:{}", cfg.client_id, cfg.client_secret).as_bytes());
        headers.push(("Authorization".into(), format!("Basic {token}")));
    }
    let mut url = url.to_string();
    for p in extra {
        match p.placement.as_str() {
            "query" => url = append_query(&url, &p.name, &p.value)?,
            "body" => set_pair(&mut data, &p.name, &p.value),
            _ => {
                headers.retain(|(k, _)| !k.eq_ignore_ascii_case(&p.name));
                headers.push((p.name.clone(), p.value.clone()));
            }
        }
    }
    let req = OutgoingRequest { method: "POST".into(), url: url.clone(), headers, body: RequestBody::Bytes(Bytes::from(qs_encode(&data))) };
    let resp = crate::http::execute(&token_client(cx.client), req, None).await.map_err(|e| anyhow!("OAuth 2.0 令牌请求失败（{url}）：{e}"))?;
    exchanges.extend(resp.exchanges.iter().cloned());
    let body = resp.bytes().unwrap_or_default();
    let mut parsed: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    if !parsed.is_object() {
        // Some servers (GitHub without Accept) answer with a form.
        let text = String::from_utf8_lossy(body);
        if text.contains('=') && !text.trim_start().starts_with('<') {
            parsed = Value::Object(form_urlencoded::parse(text.trim().as_bytes()).map(|(k, v)| (k.into_owned(), Value::String(v.into_owned()))).collect());
        }
    }
    let token = parsed.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty());
    if !(200..300).contains(&resp.status) || parsed.get("error").is_some() || token.is_none() {
        let detail = match (parsed.get("error"), parsed.get("error_description")) {
            (Some(e), Some(d)) => format!("{}：{}", crate::model::str_of(Some(e)), crate::model::str_of(Some(d))),
            (Some(e), None) => crate::model::str_of(Some(e)),
            _ if token.is_none() && (200..300).contains(&resp.status) => "响应中没有 access_token".into(),
            _ => String::from_utf8_lossy(body).chars().take(300).collect::<String>(),
        };
        bail!("获取 OAuth 2.0 令牌失败（HTTP {}）：{}", resp.status, detail.trim());
    }
    if let Some(o) = parsed.as_object_mut() {
        o.insert("created_at".into(), Value::from(now_ms()));
    }
    Ok(parsed)
}

/// Client ID / secret in the body, unless they go in a Basic header.
fn push_client(cfg: &OAuth2Config, data: &mut Vec<(String, String)>) {
    if !cfg.basic_auth {
        set_pair(data, "client_id", &cfg.client_id);
        if !cfg.client_secret.trim().is_empty() {
            set_pair(data, "client_secret", &cfg.client_secret);
        }
    }
}

fn store(st: &dyn OAuth2Store, cfg: &OAuth2Config, credentials: &Value) {
    st.put(cfg.cache_url(), &cfg.credentials_id, credentials.clone());
}

/// A random PKCE verifier (43 characters) and its challenge.
pub fn pkce_pair(method: Pkce) -> (String, String) {
    use base64::Engine;
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::rng().fill_bytes(&mut b);
    let url_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let verifier = url_b64.encode(b);
    let challenge = match method {
        Pkce::S256 => url_b64.encode(ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes()).as_ref()),
        Pkce::Plain => verifier.clone(),
    };
    (verifier, challenge)
}

/// The configured state (trimmed) or a random one.
fn effective_state(state: &str) -> String {
    let s = state.trim();
    if s.is_empty() { super::random_hex(16) } else { s.to_string() }
}

/// The authorization request URL (Bruno's parameter order).
pub fn authorization_url(cfg: &OAuth2Config, response_type: &str, callback: &str, state: &str, code_challenge: Option<&str>) -> Result<String> {
    let mut u = url::Url::parse(&cfg.authorization_url).map_err(|e| anyhow!("授权地址无效：{}（{e}）", cfg.authorization_url))?;
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("response_type", response_type);
        q.append_pair("client_id", &cfg.client_id);
        if !callback.is_empty() {
            q.append_pair("redirect_uri", callback);
        }
        if !cfg.scope.is_empty() {
            q.append_pair("scope", &cfg.scope);
        }
        if let (Some(c), Some(method)) = (code_challenge, cfg.pkce) {
            q.append_pair("code_challenge", c);
            q.append_pair("code_challenge_method", if method == Pkce::S256 { "S256" } else { "plain" });
        }
        q.append_pair("state", state);
        for p in cfg.authorization_params.iter().filter(|p| p.placement == "query") {
            q.append_pair(&p.name, &p.value);
        }
    }
    Ok(u.to_string())
}

/// Parameters of the redirect: query, then fragment.
fn callback_params(redirect: &str) -> Vec<(String, String)> {
    let Ok(u) = url::Url::parse(redirect) else { return Vec::new() };
    let mut out: Vec<(String, String)> = u.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    if let Some(f) = u.fragment() {
        out.extend(form_urlencoded::parse(f.as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())));
    }
    out
}

async fn browser(cx: &AuthContext<'_>, cfg: &OAuth2Config, response_type: &str, code_challenge: Option<&str>) -> Result<(String, Vec<(String, String)>)> {
    let interactive = cx.interactive.ok_or_else(|| anyhow!("此 OAuth 2.0 授权方式需要在浏览器中登录，当前环境不支持；请先在界面中获取令牌"))?;
    let callback = if cfg.callback_url.is_empty() {
        interactive.default_callback_url().ok_or_else(|| anyhow!("OAuth 2.0 缺少回调地址（Callback URL）"))?
    } else {
        cfg.callback_url.clone()
    };
    let state = effective_state(&cfg.state);
    let url = authorization_url(cfg, response_type, &callback, &state, code_challenge)?;
    let redirect = interactive.authorize(&url, &callback).await?;
    let params = callback_params(&redirect);
    let get = |k: &str| params.iter().find(|(pk, _)| pk == k).map(|(_, v)| v.clone());
    if let Some(e) = get("error") {
        let desc = get("error_description").map(|d| format!("：{d}")).unwrap_or_default();
        bail!("OAuth 2.0 授权失败：{e}{desc}");
    }
    if get("state").as_deref() != Some(state.as_str()) {
        bail!("OAuth 2.0 回调中的 state 与请求不一致，已拒绝（可能是伪造的回调）");
    }
    Ok((callback, params))
}

/// Gets new credentials through the grant (opens the browser for code / implicit).
async fn fetch(cx: &AuthContext<'_>, cfg: &OAuth2Config, exchanges: &mut Vec<Exchange>) -> Result<Value> {
    cfg.validate()?;
    let scope = || (!cfg.scope.trim().is_empty()).then(|| ("scope".to_string(), cfg.scope.clone()));
    let creds = match cfg.flow {
        Flow::ClientCredentials => {
            let mut data = vec![("grant_type".to_string(), "client_credentials".to_string())];
            push_client(cfg, &mut data);
            data.extend(scope());
            token_request(cx, cfg, &cfg.access_token_url, data, &cfg.token_params, exchanges).await?
        }
        Flow::Password => {
            let mut data = vec![
                ("grant_type".to_string(), "password".to_string()),
                ("username".to_string(), cfg.username.clone()),
                ("password".to_string(), cfg.password.clone()),
            ];
            push_client(cfg, &mut data);
            data.extend(scope());
            token_request(cx, cfg, &cfg.access_token_url, data, &cfg.token_params, exchanges).await?
        }
        Flow::AuthorizationCode => {
            let pkce = cfg.pkce.map(pkce_pair);
            let (callback, params) = browser(cx, cfg, "code", pkce.as_ref().map(|(_, c)| c.as_str())).await?;
            let code = params.iter().find(|(k, _)| k == "code").map(|(_, v)| v.clone()).ok_or_else(|| anyhow!("OAuth 2.0 回调地址中没有授权码（code）"))?;
            let mut data = vec![
                ("grant_type".to_string(), "authorization_code".to_string()),
                ("code".to_string(), code),
                ("redirect_uri".to_string(), callback),
            ];
            push_client(cfg, &mut data);
            if let Some((verifier, _)) = pkce {
                data.push(("code_verifier".into(), verifier));
            }
            token_request(cx, cfg, &cfg.access_token_url, data, &cfg.token_params, exchanges).await?
        }
        Flow::Implicit => {
            let (_, params) = browser(cx, cfg, "token", None).await?;
            let get = |k: &str| params.iter().find(|(pk, _)| pk == k).map(|(_, v)| v.clone());
            let token = get("access_token").filter(|t| !t.is_empty()).ok_or_else(|| anyhow!("授权服务器没有返回 access_token"))?;
            let mut c = Map::new();
            c.insert("access_token".into(), token.into());
            c.insert("token_type".into(), get("token_type").unwrap_or_else(|| "Bearer".into()).into());
            c.insert("state".into(), get("state").unwrap_or_default().into());
            if let Some(e) = get("expires_in").and_then(|e| e.trim().parse::<i64>().ok()) {
                c.insert("expires_in".into(), e.into());
            }
            if let Some(s) = get("scope") {
                c.insert("scope".into(), s.into());
            }
            if let Some(t) = get("id_token") {
                c.insert("id_token".into(), t.into());
            }
            c.insert("created_at".into(), now_ms().into());
            Value::Object(c)
        }
    };
    store(cx.oauth2, cfg, &creds);
    Ok(creds)
}

/// New credentials from the refresh token in `old`.
async fn refresh(cx: &AuthContext<'_>, cfg: &OAuth2Config, old: &Value, exchanges: &mut Vec<Exchange>) -> Result<Value> {
    let refresh_token = old.get("refresh_token").and_then(Value::as_str).filter(|t| !t.is_empty()).ok_or_else(|| anyhow!("没有可用的刷新令牌（refresh_token）"))?;
    let url = if cfg.refresh_token_url.is_empty() { &cfg.access_token_url } else { &cfg.refresh_token_url };
    if url.is_empty() {
        bail!("OAuth 2.0 缺少令牌地址（Access Token URL）");
    }
    let mut data = vec![("grant_type".to_string(), "refresh_token".to_string()), ("refresh_token".to_string(), refresh_token.to_string())];
    push_client(cfg, &mut data);
    let mut creds = token_request(cx, cfg, url, data, &cfg.refresh_params, exchanges).await?;
    if creds.get("refresh_token").is_none() {
        if let Some(o) = creds.as_object_mut() {
            o.insert("refresh_token".into(), refresh_token.into());
        }
    }
    store(cx.oauth2, cfg, &creds);
    Ok(creds)
}

/// The credentials to use for a request: cached, refreshed or fetched per the settings
/// (`None`: send without a token).
async fn credentials_for_request(cx: &AuthContext<'_>, cfg: &OAuth2Config, exchanges: &mut Vec<Exchange>) -> Result<Option<Value>> {
    cfg.validate()?;
    let url = cfg.cache_url().to_string();
    match cx.oauth2.get(&url, &cfg.credentials_id) {
        Some(c) if !is_expired(&c) => Ok(Some(c)),
        Some(c) => {
            let can_refresh = cfg.flow != Flow::Implicit && c.get("refresh_token").and_then(Value::as_str).is_some_and(|t| !t.is_empty());
            if cfg.auto_refresh && can_refresh {
                match refresh(cx, cfg, &c, exchanges).await {
                    Ok(n) => return Ok(Some(n)),
                    Err(_) => {
                        cx.oauth2.remove(&url, &cfg.credentials_id);
                        if !cfg.auto_fetch {
                            // Bruno proceeds with the expired token.
                            return Ok(Some(c));
                        }
                    }
                }
            } else if cfg.auto_fetch {
                cx.oauth2.remove(&url, &cfg.credentials_id);
            } else {
                return Ok(Some(c));
            }
            fetch(cx, cfg, exchanges).await.map(Some)
        }
        None if cfg.auto_fetch => fetch(cx, cfg, exchanges).await.map(Some),
        None => Ok(None),
    }
}

/// Puts the token into the request.
pub fn place_token(cfg: &OAuth2Config, credentials: &Value, req: &mut OutgoingRequest) {
    let key = if cfg.id_token { "id_token" } else { "access_token" };
    let Some(token) = credentials.get(key).and_then(Value::as_str).filter(|t| !t.is_empty()) else { return };
    match &cfg.token_placement {
        TokenPlacement::Header(prefix) => set_header(req, "Authorization", format!("{prefix} {token}").trim()),
        TokenPlacement::Query(k) => req.url = crate::prepare::set_query_param(&req.url, k, token),
    }
}

pub(super) async fn apply(auth: &Value, req: &mut OutgoingRequest, cx: &AuthContext<'_>, out: &mut Applied) -> Result<()> {
    let cfg = OAuth2Config::from_auth(auth)?;
    if let Some(c) = credentials_for_request(cx, &cfg, &mut out.exchanges).await? {
        place_token(&cfg, &c, req);
        out.oauth2 = Some(OAuth2Credentials { url: cfg.cache_url().to_string(), credentials_id: cfg.credentials_id.clone(), credentials: c });
    }
    Ok(())
}

/// Fetches a new token through the grant, ignoring the cache ("Get Access Token").
pub async fn oauth2_fetch_token(auth: &Value, cx: &AuthContext<'_>) -> Result<OAuth2Result> {
    let cfg = OAuth2Config::from_auth(auth)?;
    let mut exchanges = Vec::new();
    let c = fetch(cx, &cfg, &mut exchanges).await?;
    Ok(OAuth2Result { credentials: Some(OAuth2Credentials { url: cfg.cache_url().into(), credentials_id: cfg.credentials_id, credentials: c }), exchanges })
}

/// Refreshes the cached token with its refresh token ("Refresh Token").
pub async fn oauth2_refresh_token(auth: &Value, cx: &AuthContext<'_>) -> Result<OAuth2Result> {
    let cfg = OAuth2Config::from_auth(auth)?;
    let old = cx.oauth2.get(cfg.cache_url(), &cfg.credentials_id).ok_or_else(|| anyhow!("还没有获取过令牌，无法刷新"))?;
    let mut exchanges = Vec::new();
    match refresh(cx, &cfg, &old, &mut exchanges).await {
        Ok(c) => Ok(OAuth2Result { credentials: Some(OAuth2Credentials { url: cfg.cache_url().into(), credentials_id: cfg.credentials_id, credentials: c }), exchanges }),
        Err(e) => {
            cx.oauth2.remove(cfg.cache_url(), &cfg.credentials_id);
            Err(e)
        }
    }
}

/// Forgets the cached token of this auth ("Clear Cache").
pub fn oauth2_clear(auth: &Value, store: &dyn OAuth2Store) -> Result<()> {
    let cfg = OAuth2Config::from_auth(auth)?;
    store.remove(cfg.cache_url(), &cfg.credentials_id);
    Ok(())
}

/// `$oauth2.<credentialsId>.<key>` variables of everything stored, for `Scopes.oauth2`.
pub fn oauth2_variables(store: &dyn OAuth2Store) -> Map<String, Value> {
    super::credential_variables(&store.list())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn config_from_opencollection_yaml() {
        // Bruno's e2e fixture (inherited-auth/oauth2-folder/folder.yml).
        let auth = json!({
            "type": "oauth2", "flow": "client_credentials",
            "accessTokenUrl": "http://localhost:8081/api/auth/oauth2/client_credentials/token",
            "credentials": { "clientId": "client_id_1", "clientSecret": "client_secret_1", "placement": "body" },
            "scope": "admin",
            "tokenConfig": { "id": "credentials", "placement": { "header": "Bearer" }, "source": "access_token" },
            "settings": { "autoFetchToken": false, "autoRefreshToken": false }
        });
        let c = OAuth2Config::from_auth(&auth).unwrap();
        assert_eq!(c.flow, Flow::ClientCredentials);
        assert!(!c.basic_auth && !c.auto_fetch && !c.auto_refresh && !c.id_token);
        assert_eq!(c.token_placement, TokenPlacement::Header("Bearer".into()));
        assert_eq!(c.cache_url(), "http://localhost:8081/api/auth/oauth2/client_credentials/token");

        let c = OAuth2Config::from_auth(&json!({
            "type": "oauth2", "flow": "authorization_code", "authorizationUrl": "https://a/auth", "accessTokenUrl": "https://a/token",
            "pkce": { "method": "plain" }, "tokenConfig": { "placement": { "query": "token" }, "source": "id_token" },
            "additionalParameters": { "authorizationRequest": [{ "name": "audience", "value": "api", "placement": "query" }, { "name": "", "value": "x", "placement": "query" }] }
        }))
        .unwrap();
        assert_eq!(c.pkce, Some(Pkce::Plain));
        assert_eq!(c.credentials_id, "credentials");
        assert!(c.auto_fetch && c.id_token);
        assert_eq!(c.token_placement, TokenPlacement::Query("token".into()));
        assert_eq!(c.authorization_params, vec![Param { name: "audience".into(), value: "api".into(), placement: "query".into() }]);
        assert!(OAuth2Config::from_auth(&json!({ "type": "oauth2", "flow": "device_code" })).unwrap_err().to_string().contains("device_code"));
    }

    #[test]
    fn authorization_url_order_and_pkce() {
        let mut c = OAuth2Config::from_auth(&json!({
            "type": "oauth2", "flow": "authorization_code", "authorizationUrl": "https://a.test/auth?x=1", "accessTokenUrl": "https://a.test/token",
            "credentials": { "clientId": "cid" }, "scope": "read write", "pkce": {},
            "additionalParameters": { "authorizationRequest": [{ "name": "prompt", "value": "consent", "placement": "query" }, { "name": "h", "value": "v", "placement": "header" }] }
        }))
        .unwrap();
        let u = authorization_url(&c, "code", "http://127.0.0.1:9/cb", "st", Some("CH")).unwrap();
        assert_eq!(
            u,
            "https://a.test/auth?x=1&response_type=code&client_id=cid&redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcb&scope=read+write&code_challenge=CH&code_challenge_method=S256&state=st&prompt=consent"
        );
        c.pkce = None;
        assert!(!authorization_url(&c, "code", "cb", "st", Some("CH")).unwrap().contains("code_challenge"));
        let (v, ch) = pkce_pair(Pkce::S256);
        assert_eq!(v.len(), 43);
        use base64::Engine;
        assert_eq!(ch, base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, v.as_bytes()).as_ref()));
        // RFC 7636 appendix B.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes()).as_ref()),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn expiry_and_encoding() {
        let now = now_ms();
        assert!(is_expired(&json!({})));
        assert!(!is_expired(&json!({ "access_token": "a" })));
        assert!(!is_expired(&json!({ "access_token": "a", "expires_in": 60, "created_at": now })));
        assert!(is_expired(&json!({ "access_token": "a", "expires_in": "60", "created_at": now - 61_000 })));
        assert_eq!(qs_encode(&[("scope".into(), "read write".into()), ("x".into(), "a+b/c~".into())]), "scope=read%20write&x=a%2Bb%2Fc~");
    }

    #[test]
    fn token_placement() {
        let mut req = OutgoingRequest { method: "GET".into(), url: "http://h/p?a=1".into(), headers: vec![("authorization".into(), "old".into())], body: RequestBody::Empty };
        let creds = json!({ "access_token": "AT", "id_token": "IT" });
        let mut c = OAuth2Config::from_auth(&json!({ "type": "oauth2", "flow": "client_credentials" })).unwrap();
        place_token(&c, &creds, &mut req);
        assert_eq!(req.headers, vec![("Authorization".to_string(), "Bearer AT".to_string())]);
        c.token_placement = TokenPlacement::Header(String::new());
        c.id_token = true;
        place_token(&c, &creds, &mut req);
        assert_eq!(super::super::header(&req, "authorization"), Some("IT"));
        c.token_placement = TokenPlacement::Query("access_token".into());
        place_token(&c, &creds, &mut req);
        assert_eq!(req.url, "http://h/p?a=1&access_token=IT");
    }

    #[test]
    fn variables_from_store() {
        let s = super::super::MemoryOAuth2Store::default();
        s.put("https://a/token", "main", json!({ "access_token": "AT", "expires_in": 60 }));
        let vars = oauth2_variables(&s);
        assert_eq!(vars.get("$oauth2.main.access_token"), Some(&json!("AT")));
        assert_eq!(vars.get("$oauth2.main.expires_in"), Some(&json!(60)));
        s.remove_id("main");
        assert!(oauth2_variables(&s).is_empty());
    }
}
