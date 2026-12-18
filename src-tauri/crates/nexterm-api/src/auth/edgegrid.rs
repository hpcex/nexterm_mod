//! Akamai EdgeGrid (EG1-HMAC-SHA256), as Bruno's `edgegrid-helper.js` and Akamai's reference
//! client (`AkamaiOPEN-edgegrid-node`) do it: signed with the access / client tokens and the
//! client secret, optionally against another host (`baseURL`), with selected headers and the
//! POST body (truncated to `maxBodySize`) in the signature.

use anyhow::{anyhow, bail, Result};
use serde_json::Value;

use super::{b64, set_header, text};
use crate::http::OutgoingRequest;

pub const MAX_BODY_SIZE_DEFAULT: usize = 131_072;

fn present(s: &str) -> bool {
    let t = s.trim();
    !t.is_empty() && t != "undefined"
}

fn hmac_b64(data: &str, key: &str) -> String {
    b64(ring::hmac::sign(&ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key.as_bytes()), data.as_bytes()).as_ref())
}

/// `name:value` per signed header that the request has (lower-case name, value trimmed with
/// inner whitespace collapsed), tab-joined, in the configured order.
pub fn canonicalize_headers(headers_to_sign: &str, headers: &[(String, String)]) -> String {
    if !present(headers_to_sign) {
        return String::new();
    }
    headers_to_sign
        .split(',')
        .map(|n| n.trim().to_ascii_lowercase())
        .filter(|n| !n.is_empty())
        .filter_map(|n| {
            // Like a JS object keyed by lower-case name: the last header of that name wins.
            let v = headers.iter().rev().find(|(k, _)| k.eq_ignore_ascii_case(&n))?;
            Some(format!("{n}:{}", v.1.split_whitespace().collect::<Vec<_>>().join(" ")))
        })
        .collect::<Vec<_>>()
        .join("\t")
}

/// The body hash: POST only, over the body as sent, cut to `max` UTF-16 units (JS `substring`).
pub fn content_hash(method: &str, body: &[u8], max: usize) -> String {
    if !method.eq_ignore_ascii_case("POST") || body.is_empty() {
        return String::new();
    }
    // The caller may have read only a prefix of a file: a character cut at the end is dropped.
    let text = match std::str::from_utf8(body) {
        Ok(s) => Ok(s),
        Err(e) if e.error_len().is_none() => std::str::from_utf8(&body[..e.valid_up_to()]),
        Err(e) => Err(e),
    };
    let cut: Vec<u8> = match text {
        Ok(s) => {
            let mut units = 0;
            let mut end = s.len();
            for (i, c) in s.char_indices() {
                if units + c.len_utf16() > max {
                    end = i;
                    break;
                }
                units += c.len_utf16();
            }
            s.as_bytes()[..end].to_vec()
        }
        Err(_) => body[..body.len().min(max)].to_vec(),
    };
    b64(ring::digest::digest(&ring::digest::SHA256, &cut).as_ref())
}

/// EdgeGrid timestamp: `YYYYMMDDTHH:MM:SS+0000`.
pub fn timestamp_now() -> String {
    chrono::Utc::now().format("%Y%m%dT%H:%M:%S+0000").to_string()
}

#[derive(Debug, Clone, Default)]
pub struct EdgeGrid {
    pub access_token: String,
    pub client_token: String,
    pub client_secret: String,
    pub base_url: String,
    pub nonce: String,
    pub timestamp: String,
    pub headers_to_sign: String,
    pub max_body_size: Option<usize>,
}

impl EdgeGrid {
    pub fn from_auth(auth: &Value) -> EdgeGrid {
        let max = match auth.get("maxBodySize") {
            Some(Value::Number(n)) => n.as_u64().map(|n| n as usize),
            Some(Value::String(s)) => s.trim().parse::<usize>().ok(),
            _ => None,
        };
        EdgeGrid {
            access_token: text(auth, "accessToken"),
            client_token: text(auth, "clientToken"),
            client_secret: text(auth, "clientSecret"),
            base_url: text(auth, "baseURL"),
            nonce: text(auth, "nonce"),
            timestamp: text(auth, "timestamp"),
            headers_to_sign: text(auth, "headersToSign"),
            max_body_size: max.filter(|m| *m > 0),
        }
    }

    /// The `Authorization` value.
    pub fn sign(&self, method: &str, url: &str, headers: &[(String, String)], body: &[u8]) -> Result<String> {
        if !present(&self.access_token) {
            bail!("EdgeGrid 认证缺少 Access Token");
        }
        if !present(&self.client_token) {
            bail!("EdgeGrid 认证缺少 Client Token");
        }
        if !present(&self.client_secret) {
            bail!("EdgeGrid 认证缺少 Client Secret");
        }
        let nonce = if present(&self.nonce) { self.nonce.clone() } else { uuid::Uuid::new_v4().to_string() };
        let timestamp = if present(&self.timestamp) { self.timestamp.clone() } else { timestamp_now() };
        let request_url = url::Url::parse(url).map_err(|e| anyhow!("URL 无效：{e}"))?;
        let signed_url = if present(&self.base_url) {
            let base = self.base_url.trim();
            let has_scheme = base.find("://").is_some_and(|i| {
                let s = &base[..i];
                s.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) && s.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
            });
            let normalized = if has_scheme { base.to_string() } else { format!("{}://{base}", request_url.scheme()) };
            let b = url::Url::parse(&normalized).map_err(|e| anyhow!("EdgeGrid 的 Base URL 无效：{e}"))?;
            let mut u = request_url.clone();
            u.set_scheme(b.scheme()).map_err(|_| anyhow!("EdgeGrid 的 Base URL 无效"))?;
            u.set_host(b.host_str()).map_err(|e| anyhow!("EdgeGrid 的 Base URL 无效：{e}"))?;
            u.set_port(b.port()).map_err(|_| anyhow!("EdgeGrid 的 Base URL 无效"))?;
            u
        } else {
            request_url
        };
        let host = match signed_url.port() {
            Some(p) => format!("{}:{p}", signed_url.host_str().unwrap_or("")),
            None => signed_url.host_str().unwrap_or("").to_string(),
        };
        let mut path = signed_url.path().to_string();
        if let Some(q) = signed_url.query() {
            path.push('?');
            path.push_str(q);
        }
        let auth_header = format!("EG1-HMAC-SHA256 client_token={};access_token={};timestamp={timestamp};nonce={nonce};", self.client_token, self.access_token);
        let data_to_sign = [
            method.to_uppercase(),
            signed_url.scheme().to_string(),
            host,
            path,
            canonicalize_headers(&self.headers_to_sign, headers),
            content_hash(method, body, self.max_body_size.unwrap_or(MAX_BODY_SIZE_DEFAULT)),
            auth_header.clone(),
        ]
        .join("\t");
        let signing_key = hmac_b64(&timestamp, &self.client_secret);
        Ok(format!("{auth_header}signature={}", hmac_b64(&data_to_sign, &signing_key)))
    }
}

pub async fn apply(auth: &Value, req: &mut OutgoingRequest) -> Result<()> {
    let eg = EdgeGrid::from_auth(auth);
    let body = if req.method.eq_ignore_ascii_case("POST") {
        super::body_bytes(&req.body, Some(eg.max_body_size.unwrap_or(MAX_BODY_SIZE_DEFAULT) * 4)).await?
    } else {
        bytes::Bytes::new()
    };
    let value = eg.sign(&req.method, &req.url, &req.headers, &body)?;
    set_header(req, "Authorization", &value);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Akamai's published test credentials (`AkamaiOPEN-edgegrid-node` test data, Bruno's spec).
    fn creds() -> EdgeGrid {
        EdgeGrid {
            client_token: "akab-client-token-xxx-xxxxxxxxxxxxxxxx".into(),
            access_token: "akab-access-token-xxx-xxxxxxxxxxxxxxxx".into(),
            client_secret: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=".into(),
            nonce: "nonce-xx-xxxx-xxxx-xxxx-xxxxxxxxxxxx".into(),
            timestamp: "20140321T19:34:21+0000".into(),
            ..Default::default()
        }
    }

    const HOST: &str = "https://akaa-baseurl-xxxxxxxxxxx-xxxxxxxxxxxxx.luna.akamaiapis.net";

    fn sig(eg: &EdgeGrid, method: &str, url: &str, headers: &[(&str, &str)], body: &str) -> String {
        let headers: Vec<(String, String)> = headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        eg.sign(method, url, &headers, body.as_bytes()).unwrap().split("signature=").nth(1).unwrap().to_string()
    }

    #[test]
    fn akamai_core_vectors() {
        let c = creds();
        assert_eq!(sig(&c, "GET", &format!("{HOST}/"), &[], ""), "tL+y4hxyHxgWVD30X3pWnGKHcPzmrIF+LThiAOhMxYU=");
        assert_eq!(sig(&c, "GET", &format!("{HOST}/testapi/v1/t1?p1=1&p2=2"), &[], ""), "hKDH1UlnQySSHjvIcZpDMbQHihTQ0XyVAKZaApabdeA=");
        assert_eq!(sig(&c, "POST", &format!("{HOST}/testapi/v1/t3"), &[], "datadatadatadatadatadatadatadata"), "hXm4iCxtpN22m4cbZb4lVLW5rhX8Ca82vCFqXzSTPe4=");
        assert_eq!(sig(&c, "POST", &format!("{HOST}/testapi/v1/t6"), &[], ""), "1gEDxeQGD5GovIkJJGcBaKnZ+VaPtrc4qBUHixjsPCQ=");
        assert_eq!(sig(&c, "PUT", &format!("{HOST}/testapi/v1/t6"), &[], "PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP"), "GNBWEYSEWOLtu+7dD52da2C39aX/Jchpon3K/AmBqBU=");
        let h = c.sign("GET", &format!("{HOST}/"), &[], b"").unwrap();
        assert!(h.starts_with(
            "EG1-HMAC-SHA256 client_token=akab-client-token-xxx-xxxxxxxxxxxxxxxx;access_token=akab-access-token-xxx-xxxxxxxxxxxxxxxx;\
             timestamp=20140321T19:34:21+0000;nonce=nonce-xx-xxxx-xxxx-xxxx-xxxxxxxxxxxx;signature="
        ));
    }

    #[test]
    fn akamai_header_vectors() {
        let c = EdgeGrid { headers_to_sign: "X-Test1,X-Test2,X-Test3".into(), max_body_size: Some(2048), ..creds() };
        let url = format!("{HOST}/testapi/v1/t4");
        assert_eq!(sig(&c, "GET", &url, &[("X-Test1", "test-simple-header")], ""), "8F9AybcRw+PLxnvT+H0JRkjROrrUgsxJTnRXMzqvcwY=");
        assert_eq!(sig(&c, "GET", &url, &[("X-Test1", "\"     test-header-with-spaces     \"")], ""), "ucq2AbjCNtobHfCTuS38fdkl5UDdWHZhQX46fYR8CqI=");
        assert_eq!(sig(&c, "GET", &url, &[("X-Test1", "     first-thing      second-thing")], ""), "WtnneL539UadAAOJwnsXvPqT4Kt6z7HMgBEwAFpt3+c=");
        assert_eq!(sig(&c, "GET", &url, &[("X-Test2", "t2"), ("X-Test1", "t1"), ("X-Test3", "t3")], ""), "Wus73Nx8jOYM+kkBFF2q8D1EATRIMr0WLWwpLBgkBqY=");
        assert_eq!(
            sig(&c, "GET", &format!("{HOST}/testapi/v1/t5"), &[("X-Test2", "t2"), ("X-Test1", "t1"), ("X-Test3", "t3"), ("X-Extra", "this won't be included")], ""),
            "Knd/jc0A5Ghhizjayr0AUUvl2MZjBpS3FDSzvtq4Ixc="
        );
    }

    #[test]
    fn body_truncation_and_base_url() {
        let c = EdgeGrid { max_body_size: Some(16), ..creds() };
        let a = sig(&c, "POST", &format!("{HOST}/x"), &[], &format!("{}AAAAAAAA", "d".repeat(16)));
        let b = sig(&c, "POST", &format!("{HOST}/x"), &[], &format!("{}BBBBBBBB", "d".repeat(16)));
        assert_eq!(a, b);
        let real = "https://realhost-xxxxxxxx.luna.akamaiapis.net";
        let via = EdgeGrid { base_url: real.into(), ..creds() };
        assert_eq!(sig(&via, "GET", "https://localhost/identity-management/v3/user-profile?q=1", &[], ""), sig(&creds(), "GET", &format!("{real}/identity-management/v3/user-profile?q=1"), &[], ""));
        assert_eq!(sig(&via, "GET", "http://localhost/path", &[], ""), sig(&creds(), "GET", &format!("{real}/path"), &[], ""));
        let schemeless = EdgeGrid { base_url: "localhost:6000".into(), ..creds() };
        assert_eq!(sig(&schemeless, "GET", "http://localhost:9999/path", &[], ""), sig(&creds(), "GET", "http://localhost:6000/path", &[], ""));
    }

    #[test]
    fn required_fields_and_generated_values() {
        let err = EdgeGrid { access_token: String::new(), ..creds() }.sign("GET", "https://h/", &[], b"").unwrap_err();
        assert!(err.to_string().contains("Access Token"));
        let auto = EdgeGrid { nonce: String::new(), timestamp: String::new(), ..creds() };
        let h = auto.sign("GET", "https://h/", &[], b"").unwrap();
        let ts = h.split("timestamp=").nth(1).unwrap().split(';').next().unwrap();
        assert_eq!(ts.len(), "20140321T19:34:21+0000".len());
        assert!(ts.ends_with("+0000") && ts.as_bytes()[8] == b'T');
        let nonce = h.split("nonce=").nth(1).unwrap().split(';').next().unwrap();
        assert!(uuid::Uuid::parse_str(nonce).is_ok());
    }
}
