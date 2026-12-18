//! The cookie jar scripts reach through `bru.cookies` and `bru.cookies.jar()`.

use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::http::cookies::StoredCookie;
use crate::http::CookieJar;

/// A cookie as scripts see and set it (tough-cookie's fields, as Bruno passes them).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ScriptCookie {
    pub key: String,
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub secure: bool,
    pub http_only: bool,
    pub host_only: bool,
    /// ISO 8601 (also accepted: Unix milliseconds); `None` for a session cookie.
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "expires_of")]
    pub expires: Option<String>,
    /// Seconds, when setting.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_age: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub same_site: Option<String>,
}

fn expires_of<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<String>, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    Ok(match v {
        serde_json::Value::String(s) if !s.is_empty() && s != "Infinity" => Some(s),
        serde_json::Value::Number(n) => n.as_f64().and_then(|ms| chrono::DateTime::from_timestamp_millis(ms as i64)).map(|t| t.to_rfc3339()),
        _ => None,
    })
}

/// The cookie store scripts use. Synchronous: Bruno's cookie reads are synchronous too.
pub trait ScriptCookies: Send + Sync {
    /// The cookies a request to `url` would send.
    fn list(&self, url: &str) -> Result<Vec<ScriptCookie>>;
    /// Sets a cookie for `url` (domain defaults to its host, path to its default path).
    fn set(&self, url: &str, cookie: ScriptCookie) -> Result<()>;
    /// Removes the cookies named `name` that a request to `url` would send.
    fn delete(&self, url: &str, name: &str) -> Result<()>;
    /// Removes every cookie a request to `url` would send.
    fn delete_all(&self, url: &str) -> Result<()>;
    fn clear(&self) -> Result<()>;
}

/// [`ScriptCookies`] over the HTTP client's [`CookieJar`].
pub struct JarCookies(pub Arc<Mutex<CookieJar>>);

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn host_of(url: &Url) -> String {
    url.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase()
}

fn domain_match(host: &str, domain: &str) -> bool {
    host == domain || (host.ends_with(domain) && host[..host.len() - domain.len()].ends_with('.') && host.parse::<std::net::IpAddr>().is_err())
}

fn path_match(req_path: &str, cookie_path: &str) -> bool {
    req_path == cookie_path || (req_path.starts_with(cookie_path) && (cookie_path.ends_with('/') || req_path[cookie_path.len()..].starts_with('/')))
}

fn default_path(url: &Url) -> String {
    let path = url.path();
    match path.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => path[..i].to_string(),
    }
}

fn parse(url: &str) -> Result<Url> {
    Url::parse(url).map_err(|e| anyhow!("Invalid URL {url}: {e}"))
}

fn matches(c: &StoredCookie, url: &Url) -> bool {
    let host = host_of(url);
    let secure = matches!(url.scheme(), "https" | "wss") || host == "localhost" || host == "127.0.0.1";
    (if c.host_only { c.domain == host } else { domain_match(&host, &c.domain) })
        && path_match(url.path(), &c.path)
        && (!c.secure || secure)
        && c.expires.is_none_or(|e| e > now())
}

fn to_script(c: &StoredCookie) -> ScriptCookie {
    ScriptCookie {
        key: c.name.clone(),
        value: c.value.clone(),
        domain: Some(c.domain.clone()),
        path: Some(c.path.clone()),
        secure: c.secure,
        http_only: c.http_only,
        host_only: c.host_only,
        expires: c.expires.and_then(|e| chrono::DateTime::from_timestamp(e, 0)).map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        max_age: None,
        same_site: c.same_site.clone(),
    }
}

impl ScriptCookies for JarCookies {
    fn list(&self, url: &str) -> Result<Vec<ScriptCookie>> {
        let url = parse(url)?;
        let jar = self.0.lock().map_err(|_| anyhow!("cookie jar poisoned"))?;
        let mut found: Vec<&StoredCookie> = jar.cookies.iter().filter(|c| matches(c, &url)).collect();
        found.sort_by(|a, b| b.path.len().cmp(&a.path.len()).then(a.created.cmp(&b.created)));
        Ok(found.into_iter().map(to_script).collect())
    }

    fn set(&self, url: &str, cookie: ScriptCookie) -> Result<()> {
        let url = parse(url)?;
        if cookie.key.is_empty() {
            return Err(anyhow!("Cookie name is required"));
        }
        let host = host_of(&url);
        // `__Host-` cookies stay host-only; otherwise Bruno passes the URL's host as the domain.
        let host_only = cookie.key.starts_with("__Host-") || (cookie.host_only && cookie.domain.is_none());
        let domain = cookie.domain.as_deref().map(|d| d.trim_start_matches('.').to_ascii_lowercase()).filter(|d| !d.is_empty()).unwrap_or_else(|| host.clone());
        if !domain_match(&host, &domain) {
            return Ok(()); // tough-cookie ignores a cookie for another site (`ignoreError`).
        }
        let path = cookie.path.filter(|p| p.starts_with('/')).unwrap_or_else(|| default_path(&url));
        let expires = match (cookie.max_age, &cookie.expires) {
            (Some(max_age), _) => Some(now() + max_age as i64),
            (None, Some(e)) => chrono::DateTime::parse_from_rfc3339(e).ok().map(|t| t.timestamp()).or_else(|| {
                chrono::DateTime::parse_from_rfc2822(e).ok().map(|t| t.timestamp())
            }),
            _ => None,
        };
        let mut jar = self.0.lock().map_err(|_| anyhow!("cookie jar poisoned"))?;
        jar.cookies.retain(|c| !(c.name == cookie.key && c.domain == domain && c.path == path));
        if expires.is_some_and(|e| e <= now()) {
            return Ok(());
        }
        jar.cookies.push(StoredCookie {
            name: cookie.key,
            value: cookie.value,
            domain,
            host_only,
            path,
            secure: cookie.secure,
            http_only: cookie.http_only,
            expires,
            same_site: cookie.same_site,
            created: now(),
        });
        Ok(())
    }

    fn delete(&self, url: &str, name: &str) -> Result<()> {
        let url = parse(url)?;
        let mut jar = self.0.lock().map_err(|_| anyhow!("cookie jar poisoned"))?;
        jar.cookies.retain(|c| !(c.name == name && matches(c, &url)));
        Ok(())
    }

    fn delete_all(&self, url: &str) -> Result<()> {
        let url = parse(url)?;
        let mut jar = self.0.lock().map_err(|_| anyhow!("cookie jar poisoned"))?;
        jar.cookies.retain(|c| !matches(c, &url));
        Ok(())
    }

    fn clear(&self) -> Result<()> {
        self.0.lock().map_err(|_| anyhow!("cookie jar poisoned"))?.clear();
        Ok(())
    }
}
