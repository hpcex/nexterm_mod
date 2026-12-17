//! HTTP Digest (RFC 7616, RFC 2617): MD5, SHA-256 and SHA-512-256, each also `-sess`; qop
//! `auth`, `auth-int` or none; `opaque`, `userhash`, and one more try when the server says the
//! nonce was `stale`. Bruno (`digestauth-helper.js`) only does MD5; the header layout follows it.

use md5::Digest as _;

use super::challenge::{self, Challenge};
use crate::http::{ChallengeAuth, OutgoingRequest, RequestBody};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Algorithm {
    Md5,
    Sha256,
    Sha512_256,
}

impl Algorithm {
    /// `(algorithm, session variant)` from a challenge's `algorithm` value.
    pub fn parse(name: &str) -> Option<(Algorithm, bool)> {
        let upper = name.trim().to_ascii_uppercase();
        let (base, sess) = match upper.strip_suffix("-SESS") {
            Some(b) => (b.to_string(), true),
            None => (upper, false),
        };
        let a = match base.as_str() {
            "MD5" => Algorithm::Md5,
            "SHA-256" => Algorithm::Sha256,
            "SHA-512-256" => Algorithm::Sha512_256,
            _ => return None,
        };
        Some((a, sess))
    }

    pub fn hash(self, data: &[u8]) -> String {
        match self {
            Algorithm::Md5 => super::hex(&md5::Md5::digest(data)),
            Algorithm::Sha256 => super::hex(ring::digest::digest(&ring::digest::SHA256, data).as_ref()),
            Algorithm::Sha512_256 => super::hex(ring::digest::digest(&ring::digest::SHA512_256, data).as_ref()),
        }
    }
}

/// Everything the `response` value depends on.
pub struct DigestInput<'a> {
    pub username: &'a str,
    pub password: &'a str,
    pub realm: &'a str,
    pub nonce: &'a str,
    pub method: &'a str,
    pub uri: &'a str,
    pub algorithm: Algorithm,
    pub sess: bool,
    /// `auth`, `auth-int`, or `None` (RFC 2069 style).
    pub qop: Option<&'a str>,
    pub nc: &'a str,
    pub cnonce: &'a str,
    /// For `auth-int`.
    pub body: &'a [u8],
}

/// The `response` value.
pub fn response(i: &DigestInput) -> String {
    let h = |s: &str| i.algorithm.hash(s.as_bytes());
    let mut ha1 = h(&format!("{}:{}:{}", i.username, i.realm, i.password));
    if i.sess {
        ha1 = h(&format!("{ha1}:{}:{}", i.nonce, i.cnonce));
    }
    let ha2 = match i.qop {
        Some("auth-int") => h(&format!("{}:{}:{}", i.method, i.uri, i.algorithm.hash(i.body))),
        _ => h(&format!("{}:{}", i.method, i.uri)),
    };
    match i.qop {
        Some(q) => h(&format!("{ha1}:{}:{}:{}:{q}:{ha2}", i.nonce, i.nc, i.cnonce)),
        None => h(&format!("{ha1}:{}:{ha2}", i.nonce)),
    }
}

fn quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// The first Digest challenge with an algorithm we support (RFC 7616 §3.7: the server lists
/// them in its order of preference).
fn choose(challenges: &[Challenge]) -> Option<(&Challenge, Algorithm, bool)> {
    challenges.iter().filter(|c| c.is("digest")).find_map(|c| {
        let (a, sess) = match c.param("algorithm") {
            Some(name) => Algorithm::parse(name)?,
            None => (Algorithm::Md5, false),
        };
        Some((c, a, sess))
    })
}

/// The request target as Digest's `uri`: path and query.
fn request_uri(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) => {
            let mut s = u.path().to_string();
            if let Some(q) = u.query() {
                s.push('?');
                s.push_str(q);
            }
            s
        }
        Err(_) => "/".into(),
    }
}

pub struct DigestAuth {
    username: String,
    password: String,
    /// The URL last answered.
    answered: Option<String>,
    /// Fixed client nonce (tests).
    pub cnonce: Option<String>,
}

impl DigestAuth {
    pub fn new(username: &str, password: &str) -> Self {
        Self { username: username.to_string(), password: password.to_string(), answered: None, cnonce: None }
    }

    /// The `Authorization` value answering `challenges`, if one of them is a usable Digest
    /// challenge.
    pub fn authorization(&self, req: &OutgoingRequest, challenges: &[Challenge]) -> Option<String> {
        let (c, algorithm, sess) = choose(challenges)?;
        let realm = c.param("realm")?;
        let nonce = c.param("nonce")?;
        let body: &[u8] = match &req.body {
            RequestBody::Empty => &[],
            RequestBody::Bytes(b) => b,
            RequestBody::File(_) => &[],
        };
        let offered: Vec<String> = c.param("qop").map(|q| q.split(',').map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect()).unwrap_or_default();
        let qop = if offered.is_empty() {
            None
        } else if offered.iter().any(|q| q == "auth") {
            Some("auth")
        } else if offered.iter().any(|q| q == "auth-int") && !matches!(req.body, RequestBody::File(_)) {
            Some("auth-int")
        } else {
            return None;
        };
        let cnonce = self.cnonce.clone().unwrap_or_else(|| super::random_hex(16));
        let nc = "00000001";
        let method = req.method.to_ascii_uppercase();
        let uri = request_uri(&req.url);
        let userhash = c.param("userhash").is_some_and(|v| v.eq_ignore_ascii_case("true"));
        let resp = response(&DigestInput {
            username: &self.username,
            password: &self.password,
            realm,
            nonce,
            method: &method,
            uri: &uri,
            algorithm,
            sess,
            qop,
            nc,
            cnonce: &cnonce,
            body,
        });
        let username = if userhash { algorithm.hash(format!("{}:{realm}", self.username).as_bytes()) } else { self.username.clone() };
        let algorithm_name = c.param("algorithm").map(str::to_string).unwrap_or_else(|| "MD5".into());
        let mut fields = vec![
            format!("username={}", quote(&username)),
            format!("realm={}", quote(realm)),
            format!("nonce={}", quote(nonce)),
            format!("uri={}", quote(&uri)),
            format!("response=\"{resp}\""),
        ];
        if let Some(q) = qop {
            // RFC 7616 §3.4: algorithm, qop and nc are unquoted tokens.
            fields.push(format!("qop={q}"));
            fields.push(format!("algorithm={algorithm_name}"));
            fields.push(format!("nc={nc}"));
            fields.push(format!("cnonce={}", quote(&cnonce)));
        } else if c.param("algorithm").is_some() {
            fields.push(format!("algorithm={algorithm_name}"));
        }
        if let Some(o) = c.param("opaque") {
            fields.push(format!("opaque={}", quote(o)));
        }
        if userhash {
            fields.push("userhash=true".into());
        }
        Some(format!("Digest {}", fields.join(", ")))
    }
}

impl ChallengeAuth for DigestAuth {
    fn initial(&mut self, _req: &OutgoingRequest) -> Option<(String, String)> {
        None
    }

    fn respond(&mut self, req: &OutgoingRequest, challenges: &[String]) -> Option<(String, String)> {
        // Like Bruno: an Authorization header the user set wins.
        if super::header(req, "authorization").is_some() {
            return None;
        }
        let parsed = challenge::parse(challenges);
        let (c, _, _) = choose(&parsed)?;
        let stale = c.param("stale").is_some_and(|s| s.eq_ignore_ascii_case("true"));
        // One answer per URL (a redirect target asks again); another only for a fresh nonce.
        if self.answered.as_deref() == Some(req.url.as_str()) && !stale {
            return None;
        }
        let value = self.authorization(req, &parsed)?;
        self.answered = Some(req.url.clone());
        Some(("Authorization".into(), value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input<'a>(algorithm: Algorithm, password: &'a str, realm: &'a str, nonce: &'a str, cnonce: &'a str) -> DigestInput<'a> {
        DigestInput {
            username: "Mufasa",
            password,
            realm,
            nonce,
            method: "GET",
            uri: "/dir/index.html",
            algorithm,
            sess: false,
            qop: Some("auth"),
            nc: "00000001",
            cnonce,
            body: b"",
        }
    }

    #[test]
    fn rfc2617_example() {
        let i = input(Algorithm::Md5, "Circle Of Life", "testrealm@host.com", "dcd98b7102dd2f0e8b11d0f600bfb0c093", "0a4f113b");
        assert_eq!(response(&i), "6629fae49393a05397450978507c4ef1");
    }

    #[test]
    fn rfc7616_examples() {
        let nonce = "7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v";
        let cnonce = "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ";
        let i = input(Algorithm::Md5, "Circle of Life", "http-auth@example.org", nonce, cnonce);
        assert_eq!(response(&i), "8ca523f5e9506fed4657c9700eebdbec");
        let i = input(Algorithm::Sha256, "Circle of Life", "http-auth@example.org", nonce, cnonce);
        assert_eq!(response(&i), "753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1");
    }

    #[test]
    fn rfc7616_userhash_example() {
        // §3.9.2: SHA-512-256, userhash, a non-ASCII user name. The user hash is the RFC's; its
        // printed `response` cannot be reproduced (see the RFC errata), so the expected value
        // here comes from Python's hashlib with the same inputs.
        let realm = "api@example.org";
        let i = DigestInput {
            username: "J\u{e4}s\u{f8}n Doe",
            password: "Secret, or not?",
            realm,
            nonce: "5TsQWLVdgBdmrQ0XsxbDODV+57QdFR34I9HAbC/RVvkK",
            method: "GET",
            uri: "/doe.json",
            algorithm: Algorithm::Sha512_256,
            sess: false,
            qop: Some("auth"),
            nc: "00000001",
            cnonce: "NTg6RKcb9boFIAS3KrFK9BGeh+iDa/sm6jUMp2wds69v",
            body: b"",
        };
        assert_eq!(response(&i), "3798d4131c277846293534c3edc11bd8a5e4cdcbff78b05db9d95eeb1cec68a5");
        assert_eq!(
            Algorithm::Sha512_256.hash(format!("J\u{e4}s\u{f8}n Doe:{realm}").as_bytes()),
            "793263caabb707a56211940d90411ea4a575adeccb7e360aeb624ed06ece9b0b"
        );
    }

    fn req(url: &str) -> OutgoingRequest {
        OutgoingRequest { method: "get".into(), url: url.into(), headers: vec![], body: RequestBody::Empty }
    }

    #[test]
    fn header_layout_like_bruno() {
        let mut d = DigestAuth::new("Mufasa", "Circle Of Life");
        d.cnonce = Some("0a4f113b".into());
        let challenge = r#"Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41""#;
        let (name, value) = d.respond(&req("http://h/dir/index.html"), &[challenge.into()]).unwrap();
        assert_eq!(name, "Authorization");
        assert_eq!(
            value,
            "Digest username=\"Mufasa\", realm=\"testrealm@host.com\", nonce=\"dcd98b7102dd2f0e8b11d0f600bfb0c093\", uri=\"/dir/index.html\", \
             response=\"6629fae49393a05397450978507c4ef1\", qop=auth, algorithm=MD5, nc=00000001, cnonce=\"0a4f113b\", \
             opaque=\"5ccc069c403ebaf9f0171e9517f40e41\""
        );
        // A second 401 without `stale` gives up.
        assert!(d.respond(&req("http://h/dir/index.html"), &[challenge.into()]).is_none());
        // ...but a stale nonce gets one more answer.
        let stale = r#"Digest realm="testrealm@host.com", qop="auth", nonce="fresh", stale=true"#;
        assert!(d.respond(&req("http://h/dir/index.html"), &[stale.into()]).unwrap().1.contains("nonce=\"fresh\""));
    }

    #[test]
    fn uri_has_query_and_no_qop_has_no_nc() {
        let mut d = DigestAuth::new("user", "pass");
        let (_, v) = d.respond(&req("http://example.com/resource?foo=bar&baz=qux"), &[r#"Digest realm="test", nonce="abc""#.into()]).unwrap();
        assert!(v.contains("uri=\"/resource?foo=bar&baz=qux\""));
        assert!(!v.contains("nc="));
        assert!(!v.contains("qop="));
        assert!(!v.contains("algorithm="));
    }

    #[test]
    fn skips_unsupported_and_user_authorization() {
        let mut d = DigestAuth::new("u", "p");
        assert!(d.respond(&req("http://h/"), &[r#"Digest realm="r", nonce="n", algorithm=SHA-1"#.into()]).is_none());
        assert!(d.respond(&req("http://h/"), &[r#"Basic realm="r""#.into()]).is_none());
        // The second (supported) challenge is used.
        let v = d
            .respond(&req("http://h/"), &[r#"Digest realm="r", nonce="n", algorithm=SHA-1"#.into(), r#"Digest realm="r", nonce="n", algorithm=SHA-256-sess, qop=auth"#.into()])
            .unwrap()
            .1;
        assert!(v.contains("algorithm=SHA-256-sess"));
        let mut d = DigestAuth::new("u", "p");
        let mut r = req("http://h/");
        r.headers.push(("authorization".into(), "Bearer x".into()));
        assert!(d.respond(&r, &[r#"Digest realm="r", nonce="n""#.into()]).is_none());
    }
}
