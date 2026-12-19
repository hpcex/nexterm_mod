//! A cookie jar (RFC 6265 matching, simplified: no public suffix list), kept per collection by
//! the app. Serializable so it can be saved and shown in the cookie manager.

use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    /// Without a leading dot.
    pub domain: String,
    /// Only for exactly `domain` (no Domain attribute was given).
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    /// Unix seconds; `None` for session cookies.
    pub expires: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub same_site: Option<String>,
    /// Unix seconds, for ordering.
    pub created: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CookieJar {
    pub cookies: Vec<StoredCookie>,
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn default_path(url: &Url) -> String {
    let path = url.path();
    match path.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => path[..i].to_string(),
    }
}

fn domain_match(host: &str, domain: &str) -> bool {
    host == domain || (host.ends_with(domain) && host[..host.len() - domain.len()].ends_with('.') && host.parse::<std::net::IpAddr>().is_err())
}

fn path_match(req_path: &str, cookie_path: &str) -> bool {
    req_path == cookie_path
        || (req_path.starts_with(cookie_path) && (cookie_path.ends_with('/') || req_path[cookie_path.len()..].starts_with('/')))
}

impl CookieJar {
    /// Stores the cookies of `Set-Cookie` headers received from `url`.
    pub fn store(&mut self, url: &Url, set_cookie_headers: &[String]) {
        let host = url.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
        for header in set_cookie_headers {
            let Ok(c) = cookie::Cookie::parse(header.as_str()) else { continue };
            let (domain, host_only) = match c.domain() {
                Some(d) => {
                    let d = d.trim_start_matches('.').to_ascii_lowercase();
                    if !domain_match(&host, &d) {
                        continue; // A server may not set cookies for other sites.
                    }
                    (d, false)
                }
                None => (host.clone(), true),
            };
            let path = c.path().filter(|p| p.starts_with('/')).map(str::to_string).unwrap_or_else(|| default_path(url));
            let expires = if let Some(max_age) = c.max_age() {
                Some(now() + max_age.whole_seconds())
            } else {
                c.expires_datetime().map(|t| t.unix_timestamp())
            };
            self.cookies.retain(|e| !(e.name == c.name() && e.domain == domain && e.path == path));
            if expires.is_some_and(|e| e <= now()) {
                continue; // Expired: a deletion.
            }
            self.cookies.push(StoredCookie {
                name: c.name().to_string(),
                value: c.value().to_string(),
                domain,
                host_only,
                path,
                secure: c.secure().unwrap_or(false),
                http_only: c.http_only().unwrap_or(false),
                expires,
                same_site: c.same_site().map(|s| s.to_string()),
                created: now(),
            });
        }
    }

    /// The `Cookie` header value for a request to `url` (`None` when there are none).
    pub fn header_for(&mut self, url: &Url) -> Option<String> {
        let t = now();
        self.cookies.retain(|c| c.expires.is_none_or(|e| e > t));
        let host = url.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
        let secure = matches!(url.scheme(), "https" | "wss" | "grpcs");
        let path = url.path();
        let mut matching: Vec<&StoredCookie> = self
            .cookies
            .iter()
            .filter(|c| if c.host_only { c.domain == host } else { domain_match(&host, &c.domain) })
            .filter(|c| path_match(path, &c.path))
            .filter(|c| !c.secure || secure || host == "localhost" || host == "127.0.0.1")
            .collect();
        if matching.is_empty() {
            return None;
        }
        // Longer paths first, then older first.
        matching.sort_by(|a, b| b.path.len().cmp(&a.path.len()).then(a.created.cmp(&b.created)));
        Some(matching.iter().map(|c| format!("{}={}", c.name, c.value)).collect::<Vec<_>>().join("; "))
    }

    pub fn clear(&mut self) {
        self.cookies.clear();
    }

    pub fn remove(&mut self, domain: &str, path: &str, name: &str) {
        self.cookies.retain(|c| !(c.domain == domain && c.path == path && c.name == name));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_and_match() {
        let mut jar = CookieJar::default();
        let u = Url::parse("https://api.example.com/v1/login").unwrap();
        jar.store(&u, &["sid=1; Path=/; HttpOnly".into(), "pref=x; Domain=example.com; Path=/".into(), "evil=1; Domain=other.com".into(), "s=2; Secure".into()]);
        assert_eq!(jar.cookies.len(), 3);
        // Longer paths first (`s` has the default path /v1), then older first.
        assert_eq!(jar.header_for(&Url::parse("https://api.example.com/v1/x").unwrap()).unwrap(), "s=2; sid=1; pref=x");
        assert_eq!(jar.header_for(&Url::parse("http://www.example.com/").unwrap()).unwrap(), "pref=x");
        assert!(jar.header_for(&Url::parse("https://other.com/").unwrap()).is_none());
        // Deletion through an expired cookie.
        jar.store(&u, &["sid=; Path=/; Max-Age=0".into()]);
        assert_eq!(jar.header_for(&Url::parse("https://api.example.com/").unwrap()).unwrap(), "pref=x");
    }
}
