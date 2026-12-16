//! OAuth 1.0 request signing (RFC 5849), a port of Bruno's `oauth1-request-authorization.ts`:
//! HMAC-SHA1 / SHA256 / SHA512, RSA-SHA1 / SHA256 / SHA512 (PEM private key, PKCS#8 or PKCS#1,
//! inline or a file relative to the collection), PLAINTEXT; parameters in the `Authorization`
//! header, the query string or a form body; optional body hash (draft-eaton-oauth-bodyhash-00);
//! realm, version, fixed timestamp / nonce, callback and verifier.

use std::path::Path;

use anyhow::{anyhow, bail, Result};
use bytes::Bytes;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::Value;

use super::{b64, set_header, text};
use crate::http::{OutgoingRequest, RequestBody};

const UNRESERVED: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

/// RFC 5849 §3.6 percent-encoding.
pub fn percent_encode(s: &str) -> String {
    utf8_percent_encode(s, UNRESERVED).to_string()
}

/// Query parameters of a URL, decoded; a bare `+` stays a `+` (RFC 5849 treats it literally).
pub fn query_params(url: &str) -> Vec<(String, String)> {
    let Ok(u) = url::Url::parse(url) else { return Vec::new() };
    let Some(q) = u.query() else { return Vec::new() };
    let q = q.replace('+', "%2B");
    form_urlencoded::parse(q.as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}

/// The base string URI (§3.4.1.2): lower-case scheme and host, no default port, no query.
pub fn base_url(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) => {
            let host = u.host_str().unwrap_or("").to_ascii_lowercase();
            let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
            format!("{}://{host}{port}{}", u.scheme().to_ascii_lowercase(), u.path())
        }
        Err(_) => url.split(['?', '#']).next().unwrap_or("").to_string(),
    }
}

/// The normalized parameter string (§3.4.1.3.2).
pub fn parameter_string(oauth: &[(String, String)], extra: &[(String, String)]) -> String {
    let mut all: Vec<(String, String)> = oauth.iter().chain(extra).map(|(k, v)| (percent_encode(k), percent_encode(v))).collect();
    all.sort();
    all.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

/// The signature base string (§3.4.1).
pub fn base_string(method: &str, base_url: &str, parameter_string: &str) -> String {
    format!("{}&{}&{}", method.to_uppercase(), percent_encode(base_url), percent_encode(parameter_string))
}

pub fn signing_key(consumer_secret: &str, token_secret: &str) -> String {
    format!("{}&{}", percent_encode(consumer_secret), percent_encode(token_secret))
}

fn hmac(alg: ring::hmac::Algorithm, key: &str, data: &str) -> String {
    b64(ring::hmac::sign(&ring::hmac::Key::new(alg, key.as_bytes()), data.as_bytes()).as_ref())
}

/// An RSA private key from PEM: PKCS#8 (`BEGIN PRIVATE KEY`) or PKCS#1 (`BEGIN RSA PRIVATE KEY`).
pub fn rsa_key(pem: &str) -> Result<rsa::RsaPrivateKey> {
    use rsa::pkcs1::DecodeRsaPrivateKey;
    use rsa::pkcs8::DecodePrivateKey;
    let pem = pem.trim();
    if pem.contains("BEGIN RSA PRIVATE KEY") {
        rsa::RsaPrivateKey::from_pkcs1_pem(pem).map_err(|e| anyhow!("RSA 私钥无效（PKCS#1）：{e}"))
    } else if pem.contains("BEGIN ENCRYPTED PRIVATE KEY") {
        bail!("不支持加密的私钥，请使用未加密的 PEM 私钥")
    } else {
        rsa::RsaPrivateKey::from_pkcs8_pem(pem).map_err(|e| anyhow!("RSA 私钥无效（需要 PEM 格式的 PKCS#8 或 PKCS#1 私钥）：{e}"))
    }
}

fn rsa_sign(method: &str, pem: Option<&str>, data: &str) -> Result<String> {
    use rsa::pkcs1v15::SigningKey;
    use rsa::signature::{SignatureEncoding, Signer};
    let pem = pem.filter(|p| !p.trim().is_empty()).ok_or_else(|| anyhow!("{method} 签名需要私钥"))?;
    let key = rsa_key(pem)?;
    let sig = match method {
        "RSA-SHA1" => SigningKey::<sha1::Sha1>::new(key).try_sign(data.as_bytes()),
        "RSA-SHA256" => SigningKey::<sha2::Sha256>::new(key).try_sign(data.as_bytes()),
        _ => SigningKey::<sha2::Sha512>::new(key).try_sign(data.as_bytes()),
    }
    .map_err(|e| anyhow!("RSA 签名失败：{e}"))?;
    Ok(b64(&sig.to_vec()))
}

/// `oauth_signature` for a base string.
pub fn sign(method: &str, base_string: &str, key: &str, private_key: Option<&str>) -> Result<String> {
    Ok(match method {
        "PLAINTEXT" => key.to_string(),
        "HMAC-SHA1" => hmac(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, key, base_string),
        "HMAC-SHA256" => hmac(ring::hmac::HMAC_SHA256, key, base_string),
        "HMAC-SHA512" => hmac(ring::hmac::HMAC_SHA512, key, base_string),
        "RSA-SHA1" | "RSA-SHA256" | "RSA-SHA512" => rsa_sign(method, private_key, base_string)?,
        other => bail!("不支持的 OAuth 1.0 签名方法：{other}"),
    })
}

/// `oauth_body_hash`: SHA-512 / SHA-256 for those methods, SHA-1 otherwise.
pub fn body_hash(body: &[u8], method: &str) -> String {
    let alg = match method {
        "HMAC-SHA512" | "RSA-SHA512" => &ring::digest::SHA512,
        "HMAC-SHA256" | "RSA-SHA256" => &ring::digest::SHA256,
        _ => &ring::digest::SHA1_FOR_LEGACY_USE_ONLY,
    };
    b64(ring::digest::digest(alg, body).as_ref())
}

/// What the signer needs besides the request.
#[derive(Debug, Clone, Default)]
pub struct Signer {
    pub consumer_key: String,
    pub consumer_secret: String,
    /// `HMAC-SHA1` when empty.
    pub signature_method: String,
    /// `1.0` when empty.
    pub version: String,
    pub private_key: Option<String>,
    pub token: Option<(String, String)>,
    pub callback: Option<String>,
    pub verifier: Option<String>,
    pub timestamp: Option<String>,
    pub nonce: Option<String>,
}

fn nonce() -> String {
    use rand::RngCore;
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut b = [0u8; 32];
    rand::rng().fill_bytes(&mut b);
    b.iter().map(|x| CHARS[*x as usize % CHARS.len()] as char).collect()
}

fn put(params: &mut Vec<(String, String)>, k: &str, v: String) {
    match params.iter_mut().find(|(pk, _)| pk == k) {
        Some(p) => p.1 = v,
        None => params.push((k.to_string(), v)),
    }
}

impl Signer {
    fn method(&self) -> &str {
        if self.signature_method.is_empty() { "HMAC-SHA1" } else { &self.signature_method }
    }

    /// The signed `oauth_*` parameters, in Bruno's order. `data` are form body parameters
    /// (`oauth_*` ones, like `oauth_body_hash`, join the OAuth parameters).
    pub fn authorize(&self, method: &str, url: &str, data: &[(String, String)]) -> Result<Vec<(String, String)>> {
        let mut oauth: Vec<(String, String)> = vec![
            ("oauth_consumer_key".into(), self.consumer_key.clone()),
            ("oauth_nonce".into(), self.nonce.clone().filter(|n| !n.is_empty()).unwrap_or_else(nonce)),
            ("oauth_signature_method".into(), self.method().to_string()),
            (
                "oauth_timestamp".into(),
                self.timestamp.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| chrono::Utc::now().timestamp().to_string()),
            ),
            ("oauth_version".into(), if self.version.is_empty() { "1.0".into() } else { self.version.clone() }),
        ];
        if let Some((key, _)) = self.token.as_ref().filter(|(k, _)| !k.is_empty()) {
            put(&mut oauth, "oauth_token", key.clone());
        }
        if let Some(c) = self.callback.as_ref().filter(|c| !c.is_empty()) {
            put(&mut oauth, "oauth_callback", c.clone());
        }
        if let Some(v) = self.verifier.as_ref().filter(|v| !v.is_empty()) {
            put(&mut oauth, "oauth_verifier", v.clone());
        }
        let mut extra = query_params(url);
        for (k, v) in data {
            if k.starts_with("oauth_") {
                put(&mut oauth, k, v.clone());
            } else {
                extra.push((k.clone(), v.clone()));
            }
        }
        let base = base_string(method, &base_url(url), &parameter_string(&oauth, &extra));
        let token_secret = self.token.as_ref().map(|(_, s)| s.as_str()).unwrap_or("");
        let signature = sign(self.method(), &base, &signing_key(&self.consumer_secret, token_secret), self.private_key.as_deref())?;
        put(&mut oauth, "oauth_signature", signature);
        Ok(oauth)
    }
}

/// The `Authorization` value: `oauth_*` parameters sorted by name, realm first.
pub fn header_value(params: &[(String, String)], realm: Option<&str>) -> String {
    let mut out = String::from("OAuth ");
    if let Some(r) = realm.filter(|r| !r.is_empty()) {
        out.push_str(&format!("realm=\"{}\", ", r.replace('\\', "\\\\").replace('"', "\\\"")));
    }
    let mut sorted: Vec<&(String, String)> = params.iter().filter(|(k, _)| k.starts_with("oauth_")).collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    out.push_str(&sorted.iter().map(|(k, v)| format!("{}=\"{}\"", percent_encode(k), percent_encode(v))).collect::<Vec<_>>().join(", "));
    out
}

fn media_type(ct: &str) -> String {
    ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase()
}

/// Signs `req` with the `oauth1` auth object (Bruno's `applyOAuth1ToRequest`).
pub async fn apply(auth: &Value, req: &mut OutgoingRequest, collection_dir: Option<&Path>) -> Result<()> {
    let method_name = text(auth, "signatureMethod");
    let method_name = if method_name.is_empty() { "HMAC-SHA1".to_string() } else { method_name };
    // `privateKey: { type: file | text, value }` (OpenCollection) or a plain string.
    let (key_type, key_value) = match auth.get("privateKey") {
        Some(Value::Object(o)) => (o.get("type").and_then(Value::as_str).unwrap_or("text").to_string(), crate::model::str_of(o.get("value"))),
        other => (text(auth, "privateKeyType"), crate::model::str_of(other)),
    };
    let private_key = if key_value.is_empty() {
        None
    } else if key_type == "file" {
        let p = Path::new(&key_value);
        let path = match collection_dir {
            Some(dir) if !p.is_absolute() => dir.join(p),
            _ => p.to_path_buf(),
        };
        Some(tokio::fs::read_to_string(&path).await.map_err(|e| anyhow!("无法读取私钥文件 {}：{e}", path.display()))?)
    } else {
        Some(key_value.replace("\\n", "\n"))
    };
    let access_token = text(auth, "accessToken");
    let signer = Signer {
        consumer_key: text(auth, "consumerKey"),
        consumer_secret: text(auth, "consumerSecret"),
        signature_method: method_name.clone(),
        version: text(auth, "version"),
        private_key,
        token: (!access_token.is_empty()).then(|| (access_token, text(auth, "accessTokenSecret"))),
        callback: Some(text(auth, "callbackUrl")),
        verifier: Some(text(auth, "verifier")),
        timestamp: Some(text(auth, "timestamp")),
        nonce: Some(text(auth, "nonce")),
    };
    let realm = text(auth, "realm");
    let placement = text(auth, "placement");
    let placement = if placement.is_empty() { "header".to_string() } else { placement };

    let ct_name = req.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(k, _)| k.clone());
    let is_form = req.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("content-type") && media_type(v) == "application/x-www-form-urlencoded");
    let method = req.method.to_uppercase();
    let has_body = method != "GET" && method != "HEAD";
    let body = super::body_bytes(&req.body, None).await?;
    let form_pairs = || form_urlencoded::parse(&body).map(|(k, v)| (k.into_owned(), v.into_owned())).collect::<Vec<_>>();

    // §3.4.1.3.1: form bodies are signed; with placement "body" Bruno sends the body even for GET.
    let mut data = Vec::new();
    if (placement == "body" || has_body) && is_form && !body.is_empty() {
        data = form_pairs();
    }
    if super::flag(auth, "includeBodyHash") == Some(true) && !is_form {
        data.push(("oauth_body_hash".into(), body_hash(&body, &method_name)));
    }
    let params = signer.authorize(&method, &req.url, &data).map_err(|e| anyhow!("OAuth 1.0 签名失败：{e}"))?;

    match placement.as_str() {
        "query" => {
            for (k, v) in params.iter().filter(|(_, v)| !v.is_empty()) {
                req.url = crate::prepare::set_query_param(&req.url, k, v);
            }
        }
        "body" => {
            let mut pairs = if is_form { form_pairs() } else { Vec::new() };
            for (k, v) in &params {
                // URLSearchParams.set: replace the first, drop the others, or append.
                match pairs.iter().position(|(pk, _)| pk == k) {
                    Some(i) => {
                        pairs[i].1 = v.clone();
                        let mut seen = 0;
                        pairs.retain(|(pk, _)| {
                            if pk == k {
                                seen += 1;
                                seen == 1
                            } else {
                                true
                            }
                        });
                    }
                    None => pairs.push((k.clone(), v.clone())),
                }
            }
            let encoded = form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs.iter()).finish();
            req.body = RequestBody::Bytes(Bytes::from(encoded));
            if !is_form {
                match ct_name {
                    Some(name) => set_header(req, &name, "application/x-www-form-urlencoded"),
                    None => set_header(req, "Content-Type", "application/x-www-form-urlencoded"),
                }
            }
        }
        _ => set_header(req, "Authorization", &header_value(&params, Some(&realm))),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TS: &str = "1318622958";
    const NONCE: &str = "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg";

    fn twitter() -> Signer {
        Signer {
            consumer_key: "xvz1evFS4wEEPTGEFPHBog".into(),
            consumer_secret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw".into(),
            token: Some(("370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb".into(), "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE".into())),
            timestamp: Some(TS.into()),
            nonce: Some(NONCE.into()),
            ..Default::default()
        }
    }

    /// Twitter's documented example (also Bruno's spec).
    #[test]
    fn twitter_example() {
        let data = vec![("status".to_string(), "Hello Ladies + Gentlemen, a signed OAuth request!".to_string())];
        let url = "https://api.twitter.com/1.1/statuses/update.json?include_entities=true";
        let params = twitter().authorize("POST", url, &data).unwrap();
        let sig = params.iter().find(|(k, _)| k == "oauth_signature").unwrap();
        assert_eq!(sig.1, "hCtSmYh+iHYCEqBWrE7C7hYmtUk=");
        let mut extra = query_params(url);
        extra.extend(data);
        let oauth: Vec<_> = params.iter().filter(|(k, _)| k != "oauth_signature").cloned().collect();
        assert_eq!(
            base_string("POST", &base_url(url), &parameter_string(&oauth, &extra)),
            "POST&https%3A%2F%2Fapi.twitter.com%2F1.1%2Fstatuses%2Fupdate.json&include_entities%3Dtrue%26oauth_consumer_key%3Dxvz1evFS4wEEPTGEFPHBog\
             %26oauth_nonce%3DkYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg%26oauth_signature_method%3DHMAC-SHA1%26oauth_timestamp%3D1318622958\
             %26oauth_token%3D370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb%26oauth_version%3D1.0\
             %26status%3DHello%2520Ladies%2520%252B%2520Gentlemen%252C%2520a%2520signed%2520OAuth%2520request%2521"
        );
        let h = header_value(&params, None);
        assert!(h.starts_with("OAuth oauth_consumer_key=\"xvz1evFS4wEEPTGEFPHBog\", oauth_nonce="));
        assert!(h.contains("oauth_signature=\"hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D\""));
    }

    /// RFC 5849 §3.4.1.1 (base string) and §1.2 (signature; no `oauth_version` there).
    #[test]
    fn rfc5849_examples() {
        let oauth: Vec<(String, String)> = [
            ("oauth_consumer_key", "9djdj82h48djs9d2"),
            ("oauth_token", "kkk9d7dh3k39sjv7"),
            ("oauth_signature_method", "HMAC-SHA1"),
            ("oauth_timestamp", "137131201"),
            ("oauth_nonce", "7d8f3e4a"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let url = "http://example.com/request?b5=%3D%253D&a3=a&c%40=&a2=r%20b";
        let mut extra = query_params(url);
        extra.extend(form_urlencoded::parse(b"c2&a3=2+q").map(|(k, v)| (k.into_owned(), v.into_owned())));
        assert_eq!(
            base_string("POST", &base_url(url), &parameter_string(&oauth, &extra)),
            "POST&http%3A%2F%2Fexample.com%2Frequest&a2%3Dr%2520b%26a3%3D2%2520q%26a3%3Da%26b5%3D%253D%25253D%26c%2540%3D%26c2%3D%26\
             oauth_consumer_key%3D9djdj82h48djs9d2%26oauth_nonce%3D7d8f3e4a%26oauth_signature_method%3DHMAC-SHA1%26oauth_timestamp%3D137131201\
             %26oauth_token%3Dkkk9d7dh3k39sjv7"
        );

        let oauth: Vec<(String, String)> = [
            ("oauth_consumer_key", "dpf43f3p2l4k3l03"),
            ("oauth_token", "nnch734d00sl2jdk"),
            ("oauth_signature_method", "HMAC-SHA1"),
            ("oauth_timestamp", "137131202"),
            ("oauth_nonce", "chapoH"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let url = "http://photos.example.net/photos?file=vacation.jpg&size=original";
        let base = base_string("GET", &base_url(url), &parameter_string(&oauth, &query_params(url)));
        assert_eq!(sign("HMAC-SHA1", &base, &signing_key("kd94hf93k423kf44", "pfkkdhi9sl3r4s00"), None).unwrap(), "MdpQcU8iPSUjWoN/UDMsK2sui9I=");
    }

    #[test]
    fn helpers_like_bruno() {
        assert_eq!(percent_encode("abcXYZ019-._~"), "abcXYZ019-._~");
        assert_eq!(percent_encode("it's (a)*!"), "it%27s%20%28a%29%2A%21");
        assert_eq!(percent_encode("café"), "caf%C3%A9");
        assert_eq!(base_url("HTTPS://EXAMPLE.COM:443/path?q=1#f"), "https://example.com/path");
        assert_eq!(base_url("https://example.com:80/path"), "https://example.com:80/path");
        assert_eq!(base_url("https://example.com"), "https://example.com/");
        assert_eq!(base_url("not-a-url?q=1#frag"), "not-a-url");
        assert_eq!(query_params("https://e.com/?a=x+y&b=x%20y"), vec![("a".into(), "x+y".into()), ("b".into(), "x y".into())]);
        assert_eq!(query_params("https://e.com/?bad=%ZZ&flag"), vec![("bad".into(), "%ZZ".into()), ("flag".into(), String::new())]);
        assert_eq!(sign("PLAINTEXT", "ignored", &signing_key("cs", "ts"), None).unwrap(), "cs&ts");
        assert_eq!(body_hash(b"", "HMAC-SHA1"), "2jmj7l5rSw0yVb/vlWAYkK/YBwk=");
        assert_eq!(body_hash(b"Hello World!", "HMAC-SHA256"), b64(ring::digest::digest(&ring::digest::SHA256, b"Hello World!").as_ref()));
    }

    const PKCS8: &str = include_str!("testdata/rsa-pkcs8.pem");

    #[test]
    fn rsa_signatures_verify() {
        use rsa::pkcs1v15::{Signature, VerifyingKey};
        use rsa::signature::Verifier;
        let key = rsa_key(PKCS8).unwrap();
        let public = key.to_public_key();
        let base = "GET&http%3A%2F%2Fexample.com%2F&a%3D1";
        for m in ["RSA-SHA1", "RSA-SHA256", "RSA-SHA512"] {
            let sig = sign(m, base, "ignored", Some(PKCS8)).unwrap();
            let raw = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &sig).unwrap();
            let sig = Signature::try_from(raw.as_slice()).unwrap();
            let ok = match m {
                "RSA-SHA1" => VerifyingKey::<sha1::Sha1>::new(public.clone()).verify(base.as_bytes(), &sig),
                "RSA-SHA256" => VerifyingKey::<sha2::Sha256>::new(public.clone()).verify(base.as_bytes(), &sig),
                _ => VerifyingKey::<sha2::Sha512>::new(public.clone()).verify(base.as_bytes(), &sig),
            };
            assert!(ok.is_ok(), "{m}");
        }
        // PKCS#1 v1.5 is deterministic: same bytes as `openssl dgst -sha1 / -sha256 -sign`.
        assert_eq!(
            sign("RSA-SHA1", base, "", Some(PKCS8)).unwrap(),
            "QZUnOBoA7U3rX2iNbI1ElXFJjJAQLlCERl10BWA2F3qUUyQl8NuYu1R6jaIXvrRaKoCEznRWFCMj9a9fArmyWAGE4tSIAbgC416EWlXC/qcO0E1JMXBqVgSr0w0YZEuNg6VfAhy077XNnZCXQANfLeWkFORxaJF8/71dxANNUep5XsaFw4hfuBNXtCl3yXG/gMbNVRdndX/UIp/0wTRolbJ/2n7gAXQI5Df2jf6A48iN7JCzbqLjtDwUY9FqHqcfqQRQzORMoZAhee/9YgQT6SH17cR+KPqOQSXJL3eGq6D+McQurnh+1ra3nsmMB254Kkee2eZn8jTc3L1MDGcJOQ=="
        );
        assert_eq!(
            sign("RSA-SHA256", base, "", Some(PKCS8)).unwrap(),
            "kE4zjxgtZdRO1qvhj1/9tScg89nW7H0Bonjqo6luD1X+OI88KElmiTVPWax/O5x8pQXAp+5URdUnuTZfLiR81SaWAIpbD1jJRDTTsm0cNyewimGeI45BpVrPL/YUdwUjQiEpl70p8cBDESQEzmbTrjPsyixvDXhXD31vlt0hJwRvWQ6aKFusPeagAeBl9kGDduE/IdPHQGUUhV1O9Swuzyi8tO1PYCwYXDrqbeZGMAb53Y3KuKRQZrgziyhDY4QNAEgMO6Vn8Irg3isL3PKK79xJaJg1Cf6OT+VTuL/bryr2Q9hIAB33G1jsJ9CjGS0WrtAxM8wjifpApr4kaZ+3rw=="
        );
        // PKCS#1 PEM works too, and gives the same (deterministic) signature.
        use rsa::pkcs1::EncodeRsaPrivateKey;
        let pkcs1 = key.to_pkcs1_pem(rsa::pkcs1::LineEnding::LF).unwrap();
        assert_eq!(sign("RSA-SHA256", base, "", Some(&pkcs1)).unwrap(), sign("RSA-SHA256", base, "", Some(PKCS8)).unwrap());
        assert!(sign("RSA-SHA256", base, "", None).is_err());
        assert!(sign("RSA-SHA256", base, "", Some("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----")).is_err());
    }

    fn req(method: &str, url: &str, headers: Vec<(&str, &str)>, body: &str) -> OutgoingRequest {
        OutgoingRequest {
            method: method.into(),
            url: url.into(),
            headers: headers.into_iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            body: if body.is_empty() { RequestBody::Empty } else { RequestBody::Bytes(Bytes::from(body.to_string())) },
        }
    }

    fn auth(placement: &str) -> Value {
        serde_json::json!({
            "type": "oauth1", "consumerKey": "ck", "consumerSecret": "cs", "accessToken": "at", "accessTokenSecret": "ts",
            "signatureMethod": "HMAC-SHA256", "timestamp": "1700000000", "nonce": "fixednonce", "placement": placement, "realm": "R"
        })
    }

    #[tokio::test]
    async fn placements() {
        // Header, with a form body that is part of the signature.
        let mut r = req("POST", "http://h.test/p?q=1", vec![("Content-Type", "application/x-www-form-urlencoded")], "a=1&b=x+y");
        apply(&auth("header"), &mut r, None).await.unwrap();
        let h = super::super::header(&r, "authorization").unwrap().to_string();
        assert!(h.starts_with("OAuth realm=\"R\", oauth_consumer_key=\"ck\""));
        let data = vec![("a".to_string(), "1".to_string()), ("b".to_string(), "x y".to_string())];
        let expected = Signer {
            consumer_key: "ck".into(),
            consumer_secret: "cs".into(),
            signature_method: "HMAC-SHA256".into(),
            token: Some(("at".into(), "ts".into())),
            timestamp: Some("1700000000".into()),
            nonce: Some("fixednonce".into()),
            ..Default::default()
        }
        .authorize("POST", "http://h.test/p?q=1", &data)
        .unwrap();
        assert_eq!(h, header_value(&expected, Some("R")));

        // Query.
        let mut r = req("GET", "http://h.test/p?q=1", vec![], "");
        apply(&auth("query"), &mut r, None).await.unwrap();
        assert!(r.url.starts_with("http://h.test/p?q=1&oauth_consumer_key=ck&oauth_nonce=fixednonce&oauth_signature_method=HMAC-SHA256"));
        assert!(r.url.contains("&oauth_signature="));
        assert!(super::super::header(&r, "authorization").is_none());

        // Body: a JSON body is replaced by the OAuth parameters.
        let mut r = req("POST", "http://h.test/p", vec![("content-type", "application/json")], "{\"x\":1}");
        apply(&auth("body"), &mut r, None).await.unwrap();
        assert_eq!(super::super::header(&r, "content-type"), Some("application/x-www-form-urlencoded"));
        let RequestBody::Bytes(b) = &r.body else { panic!() };
        let body = String::from_utf8(b.to_vec()).unwrap();
        assert!(body.starts_with("oauth_consumer_key=ck&oauth_nonce=fixednonce&"), "{body}");
        assert!(!body.contains('{') && !body.contains("%7B"));

        // Body hash for non-form bodies.
        let mut a = auth("header");
        a["includeBodyHash"] = Value::Bool(true);
        let mut r = req("POST", "http://h.test/p", vec![("content-type", "application/json")], "{\"x\":1}");
        apply(&a, &mut r, None).await.unwrap();
        let expected_hash = percent_encode(&body_hash(b"{\"x\":1}", "HMAC-SHA256"));
        assert!(super::super::header(&r, "authorization").unwrap().contains(&format!("oauth_body_hash=\"{expected_hash}\"")));
    }

    #[tokio::test]
    async fn private_key_file_relative_to_collection() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("key.pem"), PKCS8).unwrap();
        let a = serde_json::json!({ "type": "oauth1", "consumerKey": "ck", "signatureMethod": "RSA-SHA1", "privateKey": { "type": "file", "value": "key.pem" } });
        let mut r = req("GET", "http://h.test/", vec![], "");
        apply(&a, &mut r, Some(dir.path())).await.unwrap();
        assert!(super::super::header(&r, "authorization").unwrap().contains("oauth_signature_method=\"RSA-SHA1\""));
        let mut r = req("GET", "http://h.test/", vec![], "");
        let err = apply(&a, &mut r, Some(&dir.path().join("missing"))).await.unwrap_err();
        assert!(err.to_string().contains("无法读取私钥文件"));
    }
}
