//! NTLM over HTTP ([MS-NTHT]) with NTLMv2 responses ([MS-NLMP] §3.3.2), in pure Rust so it also
//! works off Windows. Bruno uses `axios-ntlm` (a port of `node-ntlm-client`): negotiate on the
//! first request, answer the server's challenge on the same connection, user name and domain as
//! configured (an empty domain stays empty). Here the NTLMv2 response is always used (modern
//! servers refuse NTLMv1), strings follow the encoding the server picked, and `DOMAIN\user` is
//! split when no domain is given.
//!
//! With no user name and no password the messages come from Windows instead (`sspi.rs`): the
//! logged-on account signs in without a stored password. [`NtlmAuth`] runs the handshake over
//! HTTP either way; [`NtlmTokens`] makes the messages.

use hmac::{KeyInit, Mac};
use md4::Digest as _;

use super::challenge;
use crate::http::{ChallengeAuth, OutgoingRequest};

const SIGNATURE: &[u8; 8] = b"NTLMSSP\0";

pub const NEGOTIATE_UNICODE: u32 = 0x0000_0001;
pub const NEGOTIATE_OEM: u32 = 0x0000_0002;
pub const REQUEST_TARGET: u32 = 0x0000_0004;
pub const NEGOTIATE_NTLM: u32 = 0x0000_0200;
pub const NEGOTIATE_ALWAYS_SIGN: u32 = 0x0000_8000;
pub const NEGOTIATE_EXTENDED_SESSIONSECURITY: u32 = 0x0008_0000;
pub const NEGOTIATE_TARGET_INFO: u32 = 0x0080_0000;
pub const NEGOTIATE_VERSION: u32 = 0x0200_0000;
pub const NEGOTIATE_KEY_EXCH: u32 = 0x4000_0000;

const AV_EOL: u16 = 0;
const AV_TIMESTAMP: u16 = 7;

type HmacMd5 = hmac::Hmac<md5::Md5>;

pub(crate) fn hmac_md5(key: &[u8], parts: &[&[u8]]) -> [u8; 16] {
    let mut m = <HmacMd5 as KeyInit>::new_from_slice(key).expect("HMAC accepts any key length");
    for p in parts {
        m.update(p);
    }
    m.finalize().into_bytes().into()
}

fn utf16le(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(|u| u.to_le_bytes()).collect()
}

/// NTOWFv1: MD4 of the UTF-16LE password.
pub fn nt_hash(password: &str) -> [u8; 16] {
    md4::Md4::digest(utf16le(password)).into()
}

/// NTOWFv2: HMAC-MD5 keyed with the NT hash over `UPPER(user) + domain` in UTF-16LE.
pub fn ntlmv2_hash(password: &str, username: &str, domain: &str) -> [u8; 16] {
    hmac_md5(&nt_hash(password), &[&utf16le(&format!("{}{domain}", username.to_uppercase()))])
}

/// The negotiate (type 1) message.
pub fn negotiate_message() -> Vec<u8> {
    let flags = NEGOTIATE_UNICODE | NEGOTIATE_OEM | REQUEST_TARGET | NEGOTIATE_NTLM | NEGOTIATE_ALWAYS_SIGN | NEGOTIATE_EXTENDED_SESSIONSECURITY;
    let mut m = Vec::with_capacity(32);
    m.extend_from_slice(SIGNATURE);
    m.extend_from_slice(&1u32.to_le_bytes());
    m.extend_from_slice(&flags.to_le_bytes());
    // Empty domain and workstation security buffers.
    m.extend_from_slice(&[0u8; 16]);
    m
}

/// A challenge (type 2) message.
#[derive(Debug, Clone, PartialEq)]
pub struct ChallengeMessage {
    pub flags: u32,
    pub server_challenge: [u8; 8],
    pub target_name: Vec<u8>,
    pub target_info: Vec<u8>,
}

impl ChallengeMessage {
    pub fn unicode(&self) -> bool {
        self.flags & NEGOTIATE_UNICODE != 0
    }

    /// The server's `MsvAvTimestamp`, when it sent one.
    pub fn timestamp(&self) -> Option<[u8; 8]> {
        let info = &self.target_info;
        let mut pos = 0;
        while pos + 4 <= info.len() {
            let id = u16::from_le_bytes([info[pos], info[pos + 1]]);
            let len = u16::from_le_bytes([info[pos + 2], info[pos + 3]]) as usize;
            pos += 4;
            if id == AV_EOL || pos + len > info.len() {
                break;
            }
            if id == AV_TIMESTAMP && len == 8 {
                return info[pos..pos + 8].try_into().ok();
            }
            pos += len;
        }
        None
    }
}

fn security_buffer(m: &[u8], at: usize) -> Option<&[u8]> {
    let len = u16::from_le_bytes(m.get(at..at + 2)?.try_into().ok()?) as usize;
    let offset = u32::from_le_bytes(m.get(at + 4..at + 8)?.try_into().ok()?) as usize;
    if len == 0 {
        return Some(&[]);
    }
    m.get(offset..offset.checked_add(len)?)
}

pub fn parse_challenge(m: &[u8]) -> Option<ChallengeMessage> {
    if m.len() < 32 || &m[..8] != SIGNATURE || u32::from_le_bytes(m[8..12].try_into().ok()?) != 2 {
        return None;
    }
    let flags = u32::from_le_bytes(m[20..24].try_into().ok()?);
    let server_challenge: [u8; 8] = m[24..32].try_into().ok()?;
    let target_name = security_buffer(m, 12)?.to_vec();
    let target_info = if flags & NEGOTIATE_TARGET_INFO != 0 && m.len() >= 48 { security_buffer(m, 40)?.to_vec() } else { Vec::new() };
    Some(ChallengeMessage { flags, server_challenge, target_name, target_info })
}

/// Windows FILETIME (100 ns since 1601) of now.
fn filetime_now() -> [u8; 8] {
    let unix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let ticks = (unix.as_nanos() / 100) as u64 + 116_444_736_000_000_000;
    ticks.to_le_bytes()
}

/// The NTLMv2 blob (`temp` in [MS-NLMP] §3.3.2).
pub fn ntlmv2_blob(timestamp: [u8; 8], client_challenge: [u8; 8], target_info: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(32 + target_info.len());
    b.extend_from_slice(&[1, 1, 0, 0, 0, 0, 0, 0]);
    b.extend_from_slice(&timestamp);
    b.extend_from_slice(&client_challenge);
    b.extend_from_slice(&[0; 4]);
    b.extend_from_slice(target_info);
    b.extend_from_slice(&[0; 4]);
    b
}

/// `(LmChallengeResponse, NtChallengeResponse)`.
pub fn ntlmv2_responses(hash: &[u8; 16], server_challenge: &[u8; 8], client_challenge: [u8; 8], timestamp: [u8; 8], target_info: &[u8], zero_lm: bool) -> (Vec<u8>, Vec<u8>) {
    let blob = ntlmv2_blob(timestamp, client_challenge, target_info);
    let proof = hmac_md5(hash, &[server_challenge, &blob]);
    let mut nt = proof.to_vec();
    nt.extend_from_slice(&blob);
    let lm = if zero_lm {
        vec![0u8; 24]
    } else {
        let mut lm = hmac_md5(hash, &[server_challenge, &client_challenge]).to_vec();
        lm.extend_from_slice(&client_challenge);
        lm
    };
    (lm, nt)
}

/// The authenticate (type 3) message.
pub fn authenticate_message(c: &ChallengeMessage, username: &str, password: &str, domain: &str, workstation: &str, client_challenge: [u8; 8], now: [u8; 8]) -> Vec<u8> {
    let hash = ntlmv2_hash(password, username, domain);
    let server_ts = c.timestamp();
    let (lm, nt) = ntlmv2_responses(&hash, &c.server_challenge, client_challenge, server_ts.unwrap_or(now), &c.target_info, server_ts.is_some());
    let enc = |s: &str| if c.unicode() { utf16le(s) } else { s.as_bytes().to_vec() };
    let fields = [lm, nt, enc(domain), enc(username), enc(workstation), Vec::new()];
    let flags = c.flags & !(NEGOTIATE_KEY_EXCH | NEGOTIATE_VERSION);
    let header_len = 64usize;
    let mut m = Vec::with_capacity(header_len + fields.iter().map(Vec::len).sum::<usize>());
    m.extend_from_slice(SIGNATURE);
    m.extend_from_slice(&3u32.to_le_bytes());
    let mut offset = header_len;
    for f in &fields {
        m.extend_from_slice(&(f.len() as u16).to_le_bytes());
        m.extend_from_slice(&(f.len() as u16).to_le_bytes());
        m.extend_from_slice(&(offset as u32).to_le_bytes());
        offset += f.len();
    }
    m.extend_from_slice(&flags.to_le_bytes());
    for f in &fields {
        m.extend_from_slice(f);
    }
    m
}

/// Fields of an authenticate message, for tests and servers.
#[derive(Debug, Clone, PartialEq)]
pub struct AuthenticateFields {
    pub lm: Vec<u8>,
    pub nt: Vec<u8>,
    pub domain: Vec<u8>,
    pub user: Vec<u8>,
    pub workstation: Vec<u8>,
    pub flags: u32,
}

pub fn parse_authenticate(m: &[u8]) -> Option<AuthenticateFields> {
    if m.len() < 64 || &m[..8] != SIGNATURE || u32::from_le_bytes(m[8..12].try_into().ok()?) != 3 {
        return None;
    }
    Some(AuthenticateFields {
        lm: security_buffer(m, 12)?.to_vec(),
        nt: security_buffer(m, 20)?.to_vec(),
        domain: security_buffer(m, 28)?.to_vec(),
        user: security_buffer(m, 36)?.to_vec(),
        workstation: security_buffer(m, 44)?.to_vec(),
        flags: u32::from_le_bytes(m[60..64].try_into().ok()?),
    })
}

/// This machine's name, as Windows sends it.
fn workstation() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_default().to_uppercase()
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum State {
    Start,
    Negotiated,
    Done,
}

/// Makes the messages of an NTLM handshake: computed here from a user name and password, or by
/// Windows for the logged-on user.
pub trait NtlmTokens: Send {
    /// The negotiate (type 1) message of a new handshake with `target` (the SPN, `HTTP/host`).
    fn negotiate(&mut self, target: &str) -> anyhow::Result<Vec<u8>>;
    /// The authenticate (type 3) message answering the server's challenge (type 2) message.
    fn authenticate(&mut self, challenge: &[u8]) -> anyhow::Result<Vec<u8>>;
}

/// NTLMv2 from a user name and password.
struct PasswordTokens {
    username: String,
    password: String,
    domain: String,
    workstation: String,
    /// Fixed client challenge and time (tests).
    fixed: Option<([u8; 8], [u8; 8])>,
}

impl NtlmTokens for PasswordTokens {
    fn negotiate(&mut self, _target: &str) -> anyhow::Result<Vec<u8>> {
        Ok(negotiate_message())
    }

    fn authenticate(&mut self, challenge: &[u8]) -> anyhow::Result<Vec<u8>> {
        let msg = parse_challenge(challenge).ok_or_else(|| anyhow::anyhow!("服务器的 NTLM 质询无效"))?;
        let (client_challenge, now) = self.fixed.unwrap_or_else(|| {
            use rand::RngCore;
            let mut cc = [0u8; 8];
            rand::rng().fill_bytes(&mut cc);
            (cc, filetime_now())
        });
        Ok(authenticate_message(&msg, &self.username, &self.password, &self.domain, &self.workstation, client_challenge, now))
    }
}

/// The service principal name NTLM is for: `HTTP/host` of the URL.
pub fn target_of(url: &str) -> String {
    let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| h.trim_start_matches('[').trim_end_matches(']').to_string())).unwrap_or_default();
    format!("HTTP/{host}")
}

pub struct NtlmAuth {
    tokens: Box<dyn NtlmTokens>,
    state: State,
    /// The URL the authenticate message was sent to.
    authenticated_url: Option<String>,
    /// A negotiate message made in advance, so that a failure shows up when the auth is applied.
    first: Option<Vec<u8>>,
}

impl NtlmAuth {
    pub fn new(username: &str, password: &str, domain: &str) -> Self {
        let (username, domain) = match (domain.trim().is_empty(), username.split_once('\\')) {
            (true, Some((d, u))) => (u.to_string(), d.to_string()),
            _ => (username.to_string(), domain.to_string()),
        };
        Self::with_tokens(Box::new(PasswordTokens { username, password: password.to_string(), domain, workstation: workstation(), fixed: None }))
    }

    /// The handshake with another source of messages.
    pub fn with_tokens(tokens: Box<dyn NtlmTokens>) -> Self {
        Self { tokens, state: State::Start, authenticated_url: None, first: None }
    }

    /// The Windows logon of this user (SSPI) for a request to `url`. Fails off Windows, and when
    /// Windows has no credentials to offer.
    pub fn windows_logon(url: &str) -> anyhow::Result<Self> {
        #[cfg(windows)]
        {
            let mut tokens = super::sspi::SspiNtlm::new()?;
            let first = tokens.negotiate(&target_of(url))?;
            let mut auth = Self::with_tokens(Box::new(tokens));
            auth.first = Some(first);
            Ok(auth)
        }
        #[cfg(not(windows))]
        {
            let _ = url;
            anyhow::bail!("只有在 Windows 上才能以当前登录账户进行 NTLM 认证，请填写用户名和密码")
        }
    }
}

fn b64decode(s: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s.trim()).ok()
}

impl ChallengeAuth for NtlmAuth {
    fn initial(&mut self, req: &OutgoingRequest) -> Option<(String, String)> {
        let msg = match self.first.take() {
            Some(m) => m,
            None => self.tokens.negotiate(&target_of(&req.url)).ok()?,
        };
        self.state = State::Negotiated;
        Some(("Authorization".into(), format!("NTLM {}", super::b64(&msg))))
    }

    fn respond(&mut self, req: &OutgoingRequest, challenges: &[String]) -> Option<(String, String)> {
        let parsed = challenge::parse(challenges);
        if self.state == State::Done {
            // A 401 for the URL we authenticated: wrong credentials. A 401 after a redirect: the
            // new connection is not authenticated, negotiate again (Bruno's `handleNtlmRedirect`).
            if self.authenticated_url.as_deref() == Some(req.url.as_str()) || !parsed.iter().any(|c| c.is("ntlm")) {
                return None;
            }
            return self.initial(req);
        }
        if self.state != State::Negotiated {
            return None;
        }
        let token = parsed.iter().filter(|c| c.is("ntlm")).find_map(|c| c.token68.clone())?;
        let m = self.tokens.authenticate(&b64decode(&token)?).ok()?;
        self.state = State::Done;
        self.authenticated_url = Some(req.url.clone());
        Some(("Authorization".into(), format!("NTLM {}", super::b64(&m))))
    }

    fn needs_same_connection(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    /// [MS-NLMP] §4.2.4 (NTLMv2 authentication) values.
    #[test]
    fn ms_nlmp_ntlmv2_vectors() {
        assert_eq!(super::super::hex(&nt_hash("Password")), "a4f49c406510bdcab6824ee7c30fd852");
        let hash = ntlmv2_hash("Password", "User", "Domain");
        assert_eq!(super::super::hex(&hash), "0c868a403bfd7a93a3001ef22ef02e3f");
        let server_challenge: [u8; 8] = unhex("0123456789abcdef").try_into().unwrap();
        let client_challenge = [0xaa; 8];
        // MsvAvNbDomainName "Domain", MsvAvNbComputerName "Server", MsvAvEOL.
        let target_info = unhex("02000c0044006f006d00610069006e0001000c0053006500720076006500720000000000");
        let (lm, nt) = ntlmv2_responses(&hash, &server_challenge, client_challenge, [0; 8], &target_info, false);
        assert_eq!(super::super::hex(&lm), "86c35097ac9cec102554764a57cccc19aaaaaaaaaaaaaaaa");
        assert_eq!(super::super::hex(&nt[..16]), "68cd0ab851e51c96aabc927bebef6a1c");
    }

    #[test]
    fn messages_round_trip() {
        let t1 = negotiate_message();
        assert_eq!(&t1[..8], SIGNATURE);
        assert_eq!(u32::from_le_bytes(t1[8..12].try_into().unwrap()), 1);
        // A type 2 with target info and a server timestamp.
        let info: Vec<u8> = [&unhex("02000c0044006f006d00610069006e00")[..], &unhex("07000800")[..], &[9u8; 8][..], &unhex("00000000")[..]].concat();
        let mut t2 = Vec::new();
        t2.extend_from_slice(SIGNATURE);
        t2.extend_from_slice(&2u32.to_le_bytes());
        t2.extend_from_slice(&(12u16).to_le_bytes());
        t2.extend_from_slice(&(12u16).to_le_bytes());
        t2.extend_from_slice(&(48u32).to_le_bytes());
        let flags = NEGOTIATE_UNICODE | NEGOTIATE_NTLM | NEGOTIATE_TARGET_INFO | NEGOTIATE_KEY_EXCH;
        t2.extend_from_slice(&flags.to_le_bytes());
        t2.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        t2.extend_from_slice(&[0; 8]);
        t2.extend_from_slice(&(info.len() as u16).to_le_bytes());
        t2.extend_from_slice(&(info.len() as u16).to_le_bytes());
        t2.extend_from_slice(&(60u32).to_le_bytes());
        t2.extend_from_slice(&utf16le("DOMAIN"));
        t2.extend_from_slice(&info);
        let c = parse_challenge(&t2).unwrap();
        assert_eq!(c.target_name, utf16le("DOMAIN"));
        assert_eq!(c.target_info, info);
        assert_eq!(c.timestamp(), Some([9; 8]));
        let t3 = authenticate_message(&c, "alice", "pw", "CORP", "WS", [7; 8], [0; 8]);
        let f = parse_authenticate(&t3).unwrap();
        assert_eq!(f.user, utf16le("alice"));
        assert_eq!(f.domain, utf16le("CORP"));
        assert_eq!(f.workstation, utf16le("WS"));
        assert_eq!(f.flags & NEGOTIATE_KEY_EXCH, 0);
        // The server's timestamp is used, and the LM response is zero with it.
        assert_eq!(f.lm, vec![0; 24]);
        assert_eq!(&f.nt[16 + 8..16 + 16], &[9; 8]);
        let blob = &f.nt[16..];
        let proof = hmac_md5(&ntlmv2_hash("pw", "alice", "CORP"), &[&[1, 2, 3, 4, 5, 6, 7, 8], blob]);
        assert_eq!(&f.nt[..16], &proof);
    }

    /// The user name and domain the authenticate message of `NtlmAuth::new(user, "x", domain)` carries.
    fn sent_identity(user: &str, domain: &str) -> (Vec<u8>, Vec<u8>) {
        let mut a = NtlmAuth::new(user, "x", domain);
        let req = OutgoingRequest { method: "GET".into(), url: "http://h/".into(), headers: vec![], body: Default::default() };
        a.initial(&req).unwrap();
        let t2 = challenge_message();
        let (_, h) = a.respond(&req, &[format!("NTLM {}", super::super::b64(&t2))]).unwrap();
        let f = parse_authenticate(&b64decode(h.strip_prefix("NTLM ").unwrap()).unwrap()).unwrap();
        (f.user, f.domain)
    }

    #[test]
    fn domain_from_user_name() {
        assert_eq!(sent_identity("CORP\\bob", ""), (utf16le("bob"), utf16le("CORP")));
        assert_eq!(sent_identity("CORP\\bob", "OTHER"), (utf16le("CORP\\bob"), utf16le("OTHER")));
    }

    /// A minimal unicode challenge message.
    fn challenge_message() -> Vec<u8> {
        let mut t2 = Vec::new();
        t2.extend_from_slice(SIGNATURE);
        t2.extend_from_slice(&2u32.to_le_bytes());
        t2.extend_from_slice(&[0u8; 8]);
        t2.extend_from_slice(&(NEGOTIATE_UNICODE | NEGOTIATE_NTLM).to_le_bytes());
        t2.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        t2.extend_from_slice(&[0; 8]);
        t2
    }

    /// Records what the handshake asks of its message source.
    struct FakeTokens(std::sync::Arc<std::sync::Mutex<Vec<String>>>, bool);

    impl NtlmTokens for FakeTokens {
        fn negotiate(&mut self, target: &str) -> anyhow::Result<Vec<u8>> {
            self.0.lock().unwrap().push(format!("negotiate {target}"));
            Ok(b"type1".to_vec())
        }

        fn authenticate(&mut self, challenge: &[u8]) -> anyhow::Result<Vec<u8>> {
            self.0.lock().unwrap().push(format!("authenticate {}", String::from_utf8_lossy(challenge)));
            if self.1 {
                anyhow::bail!("refused")
            }
            Ok(b"type3".to_vec())
        }
    }

    #[test]
    fn handshake_plumbing() {
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut a = NtlmAuth::with_tokens(Box::new(FakeTokens(calls.clone(), false)));
        let req = |url: &str| OutgoingRequest { method: "GET".into(), url: url.into(), headers: vec![], body: Default::default() };
        let b64 = |b: &[u8]| super::super::b64(b);
        // Not negotiated yet: a challenge is not answered.
        assert_eq!(a.respond(&req("https://a.corp/x"), &[format!("NTLM {}", b64(b"c1"))]), None);
        assert_eq!(a.initial(&req("https://a.corp/x")), Some(("Authorization".into(), format!("NTLM {}", b64(b"type1")))));
        // A bare `NTLM` (no message) is no challenge to answer.
        assert_eq!(a.respond(&req("https://a.corp/x"), &["NTLM".into()]), None);
        let h = a.respond(&req("https://a.corp/x"), &["Basic realm=\"x\"".into(), format!("NTLM {}", b64(b"c1"))]);
        assert_eq!(h, Some(("Authorization".into(), format!("NTLM {}", b64(b"type3")))));
        // 401 again for the same URL: wrong credentials, give up.
        assert_eq!(a.respond(&req("https://a.corp/x"), &["NTLM".into()]), None);
        // After a redirect: a new handshake for the new host.
        assert_eq!(a.respond(&req("https://b.corp:8443/y"), &["NTLM".into()]), Some(("Authorization".into(), format!("NTLM {}", b64(b"type1")))));
        // ...but not when the server no longer asks for NTLM.
        let mut other = NtlmAuth::with_tokens(Box::new(FakeTokens(calls.clone(), false)));
        other.initial(&req("https://a.corp/x"));
        other.respond(&req("https://a.corp/x"), &[format!("NTLM {}", b64(b"c2"))]);
        assert_eq!(other.respond(&req("https://c.corp/"), &["Basic realm=\"x\"".into()]), None);
        assert_eq!(
            *calls.lock().unwrap(),
            ["negotiate HTTP/a.corp", "authenticate c1", "negotiate HTTP/b.corp", "negotiate HTTP/a.corp", "authenticate c2"]
        );
        // A message source that fails: the 401 is returned as it is.
        let mut failing = NtlmAuth::with_tokens(Box::new(FakeTokens(calls.clone(), true)));
        failing.initial(&req("https://a.corp/x"));
        assert_eq!(failing.respond(&req("https://a.corp/x"), &[format!("NTLM {}", b64(b"c3"))]), None);
        assert_eq!(target_of("http://[::1]:80/"), "HTTP/::1");
    }

    #[cfg(not(windows))]
    #[test]
    fn windows_logon_needs_windows() {
        assert!(NtlmAuth::windows_logon("http://h/").is_err());
    }
}
