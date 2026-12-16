//! AWS Signature Version 4, the way Bruno signs (`aws4-axios` → the `aws4` package): every
//! request header except a few is signed, `X-Amz-Date` / `X-Amz-Security-Token` (and
//! `X-Amz-Content-Sha256` for S3) are added, paths are encoded twice except for S3, service and
//! region come from the host name when not given, and `profileName` reads the shared AWS
//! credentials / config files (static keys only).

use std::path::PathBuf;

use anyhow::{anyhow, bail, Result};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::Value;

use super::{hex, set_header, text};
use crate::http::{OutgoingRequest, RequestBody};

pub const UNSIGNED_PAYLOAD: &str = "UNSIGNED-PAYLOAD";

/// Not signed (`aws4`'s list, plus `cookie`, which the client's cookie jar may extend).
const IGNORED_HEADERS: &[&str] = &["authorization", "connection", "x-amzn-trace-id", "user-agent", "expect", "presigned-expires", "range", "cookie"];

const UNRESERVED: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

fn uri_encode(s: &str) -> String {
    utf8_percent_encode(s, UNRESERVED).to_string()
}

fn sha256_hex(data: &[u8]) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, data).as_ref())
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    ring::hmac::sign(&ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key), msg.as_bytes()).as_ref().to_vec()
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AwsCredentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
}

/// The canonical URI: S3 paths are decoded and encoded once, others are normalized (`.`, `..`,
/// repeated slashes) and the already encoded path is encoded again.
pub fn canonical_path(path: &str, s3: bool) -> String {
    if path == "/" || path.is_empty() {
        return "/".into();
    }
    let mut p = path.to_string();
    if !s3 {
        while p.contains("//") {
            p = p.replace("//", "/");
        }
    }
    let mut segs: Vec<String> = Vec::new();
    for piece in p.split('/') {
        if !s3 && piece == ".." {
            segs.pop();
        } else if s3 || piece != "." {
            let piece = if s3 { percent_decode_str(&piece.replace('+', " ")).decode_utf8_lossy().into_owned() } else { piece.to_string() };
            segs.push(uri_encode(&piece));
        }
    }
    let mut out = segs.join("/");
    if !out.starts_with('/') {
        out.insert(0, '/');
    }
    if s3 {
        out = out.replace("%2F", "/");
    }
    out
}

/// The canonical query string: decoded, re-encoded, sorted (S3 keeps only the first value of a
/// repeated name, like `aws4`).
pub fn canonical_query(query: &str, s3: bool) -> String {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for (k, v) in form_urlencoded::parse(query.as_bytes()) {
        if k.is_empty() {
            continue;
        }
        let k = uri_encode(&k);
        if s3 && pairs.iter().any(|(pk, _)| *pk == k) {
            continue;
        }
        pairs.push((k, uri_encode(&v)));
    }
    pairs.sort();
    pairs.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

/// What is signed.
pub struct SignInput<'a> {
    pub method: &'a str,
    pub url: &'a url::Url,
    /// Every header to sign (including `host` and `x-amz-date`).
    pub headers: &'a [(String, String)],
    pub payload_hash: &'a str,
    pub service: &'a str,
    pub region: &'a str,
    /// `YYYYMMDDTHHMMSSZ`.
    pub datetime: &'a str,
}

/// `(canonical request, signed header names)`.
pub fn canonical_request(i: &SignInput) -> (String, String) {
    let s3 = i.service == "s3";
    let mut merged: Vec<(String, String)> = Vec::new();
    for (k, v) in i.headers {
        let k = k.trim().to_ascii_lowercase();
        let v = v.split_whitespace().collect::<Vec<_>>().join(" ");
        match merged.iter_mut().find(|(mk, _)| *mk == k) {
            Some((_, mv)) => {
                mv.push(',');
                mv.push_str(&v);
            }
            None => merged.push((k, v)),
        }
    }
    merged.sort();
    let canonical_headers: String = merged.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();
    let signed = merged.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(";");
    let canonical = format!(
        "{}\n{}\n{}\n{canonical_headers}\n{signed}\n{}",
        i.method.to_uppercase(),
        canonical_path(i.url.path(), s3),
        canonical_query(i.url.query().unwrap_or(""), s3),
        i.payload_hash
    );
    (canonical, signed)
}

/// The `Authorization` value.
pub fn authorization(i: &SignInput, creds: &AwsCredentials) -> String {
    let (canonical, signed) = canonical_request(i);
    let date = &i.datetime[..8.min(i.datetime.len())];
    let scope = format!("{date}/{}/{}/aws4_request", i.region, i.service);
    let to_sign = format!("AWS4-HMAC-SHA256\n{}\n{scope}\n{}", i.datetime, sha256_hex(canonical.as_bytes()));
    let k_date = hmac(format!("AWS4{}", creds.secret_access_key).as_bytes(), date);
    let k_region = hmac(&k_date, i.region);
    let k_service = hmac(&k_region, i.service);
    let k_signing = hmac(&k_service, "aws4_request");
    let signature = hex(&hmac(&k_signing, &to_sign));
    format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed}, Signature={signature}", creds.access_key_id)
}

/// `(service, region)` from an AWS host name (`aws4`'s `matchHost`); empty when unknown.
pub fn service_region_from_host(host: &str) -> (String, String) {
    let host = host.to_ascii_lowercase();
    let stem = host.strip_suffix(".amazonaws.com").or_else(|| host.strip_suffix(".amazonaws.com.cn"));
    let Some(stem) = stem else { return (String::new(), String::new()) };
    let labels: Vec<&str> = stem.split('.').collect();
    // `([^.]{1,63})\.(?:([^.]{0,63})\.)?amazonaws\.com`: the last two labels before the suffix.
    let mut parts: [String; 2] = match labels.as_slice() {
        [] => return (String::new(), String::new()),
        [one] => [one.to_string(), String::new()],
        [.., a, b] => [a.to_string(), b.to_string()],
    };
    if parts[1] == "es" || parts[1] == "aoss" {
        parts.swap(0, 1);
    }
    if parts[1] == "s3" {
        parts = ["s3".into(), "us-east-1".into()];
    } else {
        for i in 0..2 {
            if let Some(r) = parts[i].strip_prefix("s3-") {
                parts = ["s3".into(), r.to_string()];
                break;
            }
        }
    }
    let [service, region] = parts;
    (service, region)
}

/// The value of the `host` header the client will send.
fn host_value(url: &url::Url) -> String {
    let host = url.host_str().unwrap_or("");
    let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_string() };
    match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host,
    }
}

async fn file_sha256(path: &std::path::Path) -> Result<String> {
    use tokio::io::AsyncReadExt;
    let mut f = tokio::fs::File::open(path).await.map_err(|e| anyhow!("无法读取文件 {}：{e}", path.display()))?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(hex(ctx.finish().as_ref()))
}

/// Adds the AWS headers to `req` and signs it. `datetime` is used unless the request already has
/// `X-Amz-Date`.
pub async fn sign_request(req: &mut OutgoingRequest, creds: &AwsCredentials, service: &str, region: &str, datetime: &str) -> Result<()> {
    let url = url::Url::parse(&req.url).map_err(|e| anyhow!("URL 无效：{e}"))?;
    let (host_service, host_region) = service_region_from_host(url.host_str().unwrap_or(""));
    let mut service = if service.is_empty() { host_service } else { service.to_string() };
    if service == "email" {
        service = "ses".into();
    }
    let region = if !region.is_empty() {
        region.to_string()
    } else if !host_region.is_empty() {
        host_region
    } else {
        "us-east-1".into()
    };
    let has = |req: &OutgoingRequest, name: &str| super::header(req, name).is_some();
    let body_len = req.body.len();
    if body_len > 0 && !has(req, "content-type") {
        req.headers.push(("Content-Type".into(), "application/x-www-form-urlencoded; charset=utf-8".into()));
    }
    if body_len > 0 && !has(req, "content-length") {
        req.headers.push(("Content-Length".into(), body_len.to_string()));
    }
    if let Some(t) = creds.session_token.as_deref().filter(|t| !t.is_empty()) {
        if !has(req, "x-amz-security-token") {
            req.headers.push(("X-Amz-Security-Token".into(), t.to_string()));
        }
    }
    let payload_hash = match super::header(req, "x-amz-content-sha256") {
        Some(h) => h.to_string(),
        None => match &req.body {
            RequestBody::File(_) if service == "s3" => UNSIGNED_PAYLOAD.to_string(),
            RequestBody::File(p) => file_sha256(p).await?,
            RequestBody::Bytes(b) => sha256_hex(b),
            RequestBody::Empty => sha256_hex(b""),
        },
    };
    if service == "s3" && !has(req, "x-amz-content-sha256") {
        req.headers.push(("X-Amz-Content-Sha256".into(), payload_hash.clone()));
    }
    let datetime = match super::header(req, "x-amz-date") {
        Some(d) => d.to_string(),
        None => {
            req.headers.push(("X-Amz-Date".into(), datetime.to_string()));
            datetime.to_string()
        }
    };
    req.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));

    let mut signed: Vec<(String, String)> = req.headers.iter().filter(|(k, _)| !IGNORED_HEADERS.iter().any(|i| k.eq_ignore_ascii_case(i))).cloned().collect();
    if !signed.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        signed.push(("host".into(), host_value(&url)));
    }
    let value = authorization(
        &SignInput { method: &req.method, url: &url, headers: &signed, payload_hash: &payload_hash, service: &service, region: &region, datetime: &datetime },
        creds,
    );
    set_header(req, "Authorization", &value);
    Ok(())
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).filter(|h| !h.is_empty()).map(PathBuf::from)
}

/// Static keys of `section` in an AWS INI file.
pub fn parse_profile(text: &str, section: &str) -> Option<AwsCredentials> {
    let mut in_section = false;
    let mut found = false;
    let mut c = AwsCredentials::default();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            in_section = name.trim() == section;
            found |= in_section;
            continue;
        }
        if !in_section {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = v.trim().to_string();
        match k.trim().to_ascii_lowercase().as_str() {
            "aws_access_key_id" => c.access_key_id = v,
            "aws_secret_access_key" => c.secret_access_key = v,
            "aws_session_token" | "aws_security_token" => c.session_token = Some(v).filter(|t| !t.is_empty()),
            _ => {}
        }
    }
    found.then_some(c)
}

/// Keys of a named profile from `~/.aws/credentials` (or `AWS_SHARED_CREDENTIALS_FILE`), then
/// `~/.aws/config` (or `AWS_CONFIG_FILE`). SSO, roles and `credential_process` are not supported.
pub fn profile_credentials(profile: &str) -> Result<AwsCredentials> {
    let home = home();
    let creds_file = std::env::var_os("AWS_SHARED_CREDENTIALS_FILE").map(PathBuf::from).or_else(|| home.as_ref().map(|h| h.join(".aws").join("credentials")));
    let config_file = std::env::var_os("AWS_CONFIG_FILE").map(PathBuf::from).or_else(|| home.as_ref().map(|h| h.join(".aws").join("config")));
    let mut found = false;
    for (file, section) in [(creds_file, profile.to_string()), (config_file, if profile == "default" { "default".to_string() } else { format!("profile {profile}") })] {
        let Some(text) = file.and_then(|f| std::fs::read_to_string(f).ok()) else { continue };
        if let Some(c) = parse_profile(&text, &section) {
            found = true;
            if !c.access_key_id.is_empty() && !c.secret_access_key.is_empty() {
                return Ok(c);
            }
        }
    }
    if found {
        bail!("AWS 配置文件中的 profile「{profile}」没有 aws_access_key_id / aws_secret_access_key（不支持 SSO、角色等方式）")
    }
    bail!("在 AWS 配置文件中找不到 profile「{profile}」")
}

pub async fn apply(auth: &Value, req: &mut OutgoingRequest) -> Result<()> {
    let mut creds = AwsCredentials {
        access_key_id: text(auth, "accessKeyId"),
        secret_access_key: text(auth, "secretAccessKey"),
        session_token: Some(text(auth, "sessionToken")).filter(|t| !t.is_empty()),
    };
    let profile = text(auth, "profileName");
    if !profile.trim().is_empty() && profile != "undefined" {
        match profile_credentials(profile.trim()) {
            Ok(c) => creds = c,
            // Bruno logs the failure and signs with the fields; without them it is an error here.
            Err(e) if creds.access_key_id.is_empty() || creds.secret_access_key.is_empty() => return Err(e),
            Err(_) => {}
        }
    }
    // Like Bruno: no keys, no signature.
    if creds.access_key_id.is_empty() || creds.secret_access_key.is_empty() {
        return Ok(());
    }
    let now = chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    sign_request(req, &creds, text(auth, "service").trim(), text(auth, "region").trim(), &now).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;

    /// The AWS SigV4 test suite credentials.
    fn suite() -> AwsCredentials {
        AwsCredentials { access_key_id: "AKIDEXAMPLE".into(), secret_access_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY".into(), session_token: None }
    }

    fn suite_auth(method: &str, url: &str, extra: &[(&str, &str)], body: &str) -> String {
        let url = url::Url::parse(url).unwrap();
        let mut headers: Vec<(String, String)> = vec![("Host".into(), "example.amazonaws.com".into()), ("X-Amz-Date".into(), "20150830T123600Z".into())];
        headers.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let hash = sha256_hex(body.as_bytes());
        authorization(
            &SignInput { method, url: &url, headers: &headers, payload_hash: &hash, service: "service", region: "us-east-1", datetime: "20150830T123600Z" },
            &suite(),
        )
    }

    fn sig(auth: &str) -> &str {
        auth.split("Signature=").nth(1).unwrap()
    }

    #[test]
    fn aws_test_suite() {
        let a = suite_auth("GET", "https://example.amazonaws.com/", &[], "");
        assert_eq!(
            a,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, \
             Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
        assert_eq!(sig(&suite_auth("GET", "https://example.amazonaws.com/?Param2=value2&Param1=value1", &[], "")), "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500");
        assert_eq!(sig(&suite_auth("POST", "https://example.amazonaws.com/", &[], "")), "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b");
        assert_eq!(
            sig(&suite_auth("POST", "https://example.amazonaws.com/", &[("Content-Type", "application/x-www-form-urlencoded")], "Param1=value1")),
            "ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a"
        );
        let trim = suite_auth("GET", "https://example.amazonaws.com/", &[("My-Header1", " value1"), ("My-Header2", " \"a   b   c\"")], "");
        assert!(trim.contains("SignedHeaders=host;my-header1;my-header2;x-amz-date"));
        assert_eq!(sig(&trim), "acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736");
    }

    /// "Example: GET Object" from the S3 SigV4 documentation (same as `sync.rs`).
    #[test]
    fn s3_get_object_example() {
        let empty = sha256_hex(b"");
        let url = url::Url::parse("https://examplebucket.s3.amazonaws.com/test.txt").unwrap();
        let headers: Vec<(String, String)> = [
            ("host", "examplebucket.s3.amazonaws.com"),
            ("range", "bytes=0-9"),
            ("x-amz-content-sha256", empty.as_str()),
            ("x-amz-date", "20130524T000000Z"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let creds = AwsCredentials { access_key_id: "AKIAIOSFODNN7EXAMPLE".into(), secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(), session_token: None };
        assert_eq!(
            authorization(&SignInput { method: "GET", url: &url, headers: &headers, payload_hash: &empty, service: "s3", region: "us-east-1", datetime: "20130524T000000Z" }, &creds),
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, \
             SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, \
             Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn paths_queries_and_hosts() {
        assert_eq!(canonical_path("/a%20b/./c/../d//e", false), "/a%2520b/d/e");
        assert_eq!(canonical_path("/a%20b/c%2Fd+e", true), "/a%20b/c/d%20e");
        assert_eq!(canonical_path("/", false), "/");
        assert_eq!(canonical_query("b=2&a=1&a=0&c&=x&sp=a+b", false), "a=0&a=1&b=2&c=&sp=a%20b");
        assert_eq!(canonical_query("a=1&a=0", true), "a=1");
        let sr = |h: &str| service_region_from_host(h);
        assert_eq!(sr("dynamodb.us-west-2.amazonaws.com"), ("dynamodb".into(), "us-west-2".into()));
        assert_eq!(sr("sqs.amazonaws.com"), ("sqs".into(), String::new()));
        assert_eq!(sr("bucket.s3.amazonaws.com"), ("s3".into(), "us-east-1".into()));
        assert_eq!(sr("s3-eu-west-1.amazonaws.com"), ("s3".into(), "eu-west-1".into()));
        assert_eq!(sr("search-x-abc.us-east-1.es.amazonaws.com"), ("es".into(), "us-east-1".into()));
        assert_eq!(sr("example.com"), (String::new(), String::new()));
    }

    #[tokio::test]
    async fn sign_request_like_aws4() {
        let mut req = OutgoingRequest {
            method: "POST".into(),
            url: "https://example.amazonaws.com/".into(),
            headers: vec![("Content-Type".into(), "application/x-www-form-urlencoded".into()), ("User-Agent".into(), "x".into())],
            body: RequestBody::Bytes(Bytes::from_static(b"Param1=value1")),
        };
        let creds = AwsCredentials { session_token: Some("TOKEN".into()), ..suite() };
        sign_request(&mut req, &creds, "service", "us-east-1", "20150830T123600Z").await.unwrap();
        let h = |n: &str| super::super::header(&req, n).map(str::to_string);
        assert_eq!(h("x-amz-date").as_deref(), Some("20150830T123600Z"));
        assert_eq!(h("x-amz-security-token").as_deref(), Some("TOKEN"));
        assert_eq!(h("content-length").as_deref(), Some("13"));
        assert!(h("x-amz-content-sha256").is_none());
        let auth = h("authorization").unwrap();
        assert!(auth.contains("SignedHeaders=content-length;content-type;host;x-amz-date;x-amz-security-token,"), "{auth}");
        // Same as signing those headers directly.
        let url = url::Url::parse(&req.url).unwrap();
        let headers: Vec<(String, String)> = [
            ("content-length", "13"),
            ("content-type", "application/x-www-form-urlencoded"),
            ("host", "example.amazonaws.com"),
            ("x-amz-date", "20150830T123600Z"),
            ("x-amz-security-token", "TOKEN"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let hash = sha256_hex(b"Param1=value1");
        let expected = authorization(
            &SignInput { method: "POST", url: &url, headers: &headers, payload_hash: &hash, service: "service", region: "us-east-1", datetime: "20150830T123600Z" },
            &creds,
        );
        assert_eq!(auth, expected);

        // S3: content hash header, UNSIGNED-PAYLOAD for files, service / region from the host.
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("f.bin");
        std::fs::write(&file, b"data").unwrap();
        let mut req = OutgoingRequest {
            method: "PUT".into(),
            url: "https://bucket.s3-eu-west-1.amazonaws.com/k".into(),
            headers: vec![],
            body: RequestBody::File(file),
        };
        sign_request(&mut req, &suite(), "", "", "20150830T123600Z").await.unwrap();
        assert_eq!(super::super::header(&req, "x-amz-content-sha256"), Some(UNSIGNED_PAYLOAD));
        assert!(super::super::header(&req, "authorization").unwrap().contains("/20150830/eu-west-1/s3/aws4_request"));
    }

    #[test]
    fn profiles() {
        let text = "[default]\naws_access_key_id = A\naws_secret_access_key=B\n\n[profile dev]\n# c\naws_access_key_id=C\naws_secret_access_key=D\naws_session_token=E\n";
        assert_eq!(parse_profile(text, "default"), Some(AwsCredentials { access_key_id: "A".into(), secret_access_key: "B".into(), session_token: None }));
        assert_eq!(parse_profile(text, "profile dev").unwrap().session_token.as_deref(), Some("E"));
        assert_eq!(parse_profile(text, "missing"), None);
    }

    #[tokio::test]
    async fn missing_keys_skip_signing() {
        let mut req = OutgoingRequest { method: "GET".into(), url: "https://example.amazonaws.com/".into(), headers: vec![], body: RequestBody::Empty };
        apply(&serde_json::json!({ "type": "awsv4", "service": "s" }), &mut req).await.unwrap();
        assert!(req.headers.is_empty());
    }
}
