//! Per-device permission policy of the remote node (`[default_policy]` /
//! `[password_policy]` in `node.toml`, per-device copies in `devices.json`).
//!
//! TCP rules are `target:port` strings:
//! - `10.1.0.0/16:22`, `10.0.0.5:*`, `[fd00::/8]:22`, `[::1]:8000-8100` (CIDR or single address)
//! - `db.internal:3306` (exact host name, case-insensitive)
//! - `*.corp.local:*` (any name ending in `.corp.local`; does not match `corp.local` itself)
//! - `*:443` (any target)
//!
//! Host-name rules match before resolution; address rules match each resolved address.
//! Deny rules always win over allow rules and over the `tcp` mode.

use std::net::{IpAddr, SocketAddr};

use serde::{Deserialize, Serialize};

use super::proto::OpenErr;

/// The TCP mode: which targets are allowed before `tcp_allow` is consulted.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum TcpMode {
    /// Any target that no deny rule matches.
    #[default]
    Any,
    /// Private addresses (RFC 1918, loopback, link-local, ULA, CGNAT) plus `tcp_allow`.
    Private,
    /// Only `tcp_allow`.
    List,
    /// No TCP at all.
    Off,
}

/// `serial = "all" | "off" | ["COM3", "/dev/ttyUSB*"]`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum SerialRule {
    #[default]
    All,
    Off,
    List(Vec<String>),
}

impl Serialize for SerialRule {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            SerialRule::All => s.serialize_str("all"),
            SerialRule::Off => s.serialize_str("off"),
            SerialRule::List(v) => v.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for SerialRule {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Bool(bool),
            Str(String),
            List(Vec<String>),
        }
        match Raw::deserialize(d)? {
            Raw::Bool(true) => Ok(SerialRule::All),
            Raw::Bool(false) => Ok(SerialRule::Off),
            Raw::Str(s) => match s.trim().to_ascii_lowercase().as_str() {
                "all" => Ok(SerialRule::All),
                "off" | "none" => Ok(SerialRule::Off),
                _ => Ok(SerialRule::List(vec![s])),
            },
            Raw::List(v) => Ok(SerialRule::List(v)),
        }
    }
}

/// Native files on Windows nodes. Missing in pre-files configurations.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FileMode {
    Off,
    Read,
    ReadWrite,
}

/// What one connected device may do on this node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct Policy {
    pub tcp: TcpMode,
    pub tcp_allow: Vec<String>,
    pub tcp_deny: Vec<String>,
    pub serial: SerialRule,
    pub adb: bool,
    pub pty: bool,
    pub pty_custom: bool,
    /// Inherit shell access unless explicitly restricted.
    pub files: Option<FileMode>,
    /// Absolute Windows folders. Empty permits all local drives.
    pub file_roots: Vec<String>,
    pub max_streams: u32,
}

/// Everything is allowed: the only gate is authorizing the connection. Stricter policies are
/// still possible by editing `node.toml` by hand (no UI exposes them).
impl Default for Policy {
    fn default() -> Self {
        Policy {
            tcp: TcpMode::Any,
            tcp_allow: Vec::new(),
            tcp_deny: Vec::new(),
            serial: SerialRule::All,
            adb: true,
            pty: true,
            pty_custom: true,
            files: None,
            file_roots: Vec::new(),
            max_streams: 64,
        }
    }
}

impl Policy {
    /// The defaults before "all permissions": private networks only, cloud metadata denied, no
    /// shell. Used to recognize (and upgrade) policies that were never customized.
    pub fn legacy_default() -> Self {
        Policy {
            tcp: TcpMode::Private,
            tcp_allow: Vec::new(),
            tcp_deny: vec!["169.254.169.254:*".into()],
            serial: SerialRule::All,
            adb: true,
            pty: false,
            pty_custom: false,
            files: None,
            file_roots: Vec::new(),
            max_streams: 64,
        }
    }

    /// Whether this equals [`Policy::legacy_default`].
    pub fn is_legacy_default(&self) -> bool {
        *self == Policy::legacy_default()
    }
}

/// A refused request. `message` is shown to the user as is (`OPEN_ERR {code: "denied"}`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denied {
    pub message: String,
}

impl Denied {
    fn new(message: impl Into<String>) -> Self {
        Denied { message: message.into() }
    }

    /// The `OPEN_ERR` payload.
    pub fn to_open_err(&self) -> serde_json::Value {
        serde_json::json!({ "code": OpenErr::DENIED, "message": self.message })
    }
}

/// Lets a node `Opener` return a policy refusal with `?` as an OPEN_ERR.
impl From<Denied> for OpenErr {
    fn from(d: Denied) -> Self {
        OpenErr::new(OpenErr::DENIED, d.message)
    }
}

impl std::fmt::Display for Denied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Denied {}

/// Errors of [`Policy::resolve_and_check`].
#[derive(Debug)]
pub enum ResolveError {
    /// Refused by the policy.
    Denied(Denied),
    /// The name did not resolve.
    Resolve(std::io::Error),
}

impl std::fmt::Display for ResolveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ResolveError::Denied(d) => d.fmt(f),
            ResolveError::Resolve(e) => write!(f, "解析地址失败：{e}"),
        }
    }
}

impl std::error::Error for ResolveError {}

// ---------------------------------------------------------------------------
// Rules

#[derive(Debug, Clone, PartialEq, Eq)]
enum Target {
    Any,
    Net(IpAddr, u8),
    Name(String),
    Suffix(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Rule {
    target: Target,
    lo: u16,
    hi: u16,
}

/// Parses one `target:port` rule. Returns `None` for malformed rules (they are ignored,
/// see [`Policy::invalid_rules`]).
fn parse_rule(rule: &str) -> Option<Rule> {
    let rule = rule.trim();
    let (target, port) = if let Some(rest) = rule.strip_prefix('[') {
        let end = rest.find(']')?;
        let port = rest[end + 1..].strip_prefix(':')?;
        (&rest[..end], port)
    } else {
        let idx = rule.rfind(':')?;
        let t = &rule[..idx];
        if t.contains(':') {
            return None; // bare IPv6 must be bracketed
        }
        (t, &rule[idx + 1..])
    };
    let (lo, hi) = parse_ports(port.trim())?;
    let target = parse_target(target.trim())?;
    Some(Rule { target, lo, hi })
}

fn parse_ports(p: &str) -> Option<(u16, u16)> {
    if p == "*" {
        return Some((0, u16::MAX));
    }
    if let Some((a, b)) = p.split_once('-') {
        let (a, b) = (a.trim().parse().ok()?, b.trim().parse().ok()?);
        return (a <= b).then_some((a, b));
    }
    let n = p.parse().ok()?;
    Some((n, n))
}

fn parse_target(t: &str) -> Option<Target> {
    if t.is_empty() {
        return None;
    }
    if t == "*" {
        return Some(Target::Any);
    }
    if let Some((addr, bits)) = t.split_once('/') {
        let ip: IpAddr = addr.parse().ok()?;
        let bits: u8 = bits.parse().ok()?;
        let max = if ip.is_ipv4() { 32 } else { 128 };
        return (bits <= max).then_some(Target::Net(ip, bits));
    }
    if let Ok(ip) = t.parse::<IpAddr>() {
        let bits = if ip.is_ipv4() { 32 } else { 128 };
        return Some(Target::Net(ip, bits));
    }
    if let Some(suffix) = t.strip_prefix("*.") {
        if suffix.is_empty() || suffix.contains('*') {
            return None;
        }
        return Some(Target::Suffix(format!(".{}", normalize_name(suffix))));
    }
    if t.contains('*') || t.contains('/') {
        return None;
    }
    Some(Target::Name(normalize_name(t)))
}

fn normalize_name(name: &str) -> String {
    name.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// IPv4-mapped IPv6 addresses are treated as their IPv4 address.
fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => ip,
        },
        v4 => v4,
    }
}

fn in_net(ip: IpAddr, net: IpAddr, bits: u8) -> bool {
    match (canonical(ip), canonical(net)) {
        (IpAddr::V4(a), IpAddr::V4(n)) => {
            let bits = bits.min(32);
            let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
            u32::from(a) & mask == u32::from(n) & mask
        }
        (IpAddr::V6(a), IpAddr::V6(n)) => {
            let bits = bits.min(128);
            let mask = if bits == 0 { 0 } else { u128::MAX << (128 - bits) };
            u128::from(a) & mask == u128::from(n) & mask
        }
        _ => false,
    }
}

impl Rule {
    fn port_ok(&self, port: u16) -> bool {
        self.lo <= port && port <= self.hi
    }

    fn matches_addr(&self, ip: IpAddr, port: u16) -> bool {
        self.port_ok(port)
            && match &self.target {
                Target::Any => true,
                Target::Net(net, bits) => in_net(ip, *net, *bits),
                _ => false,
            }
    }

    fn matches_name(&self, name: &str, port: u16) -> bool {
        self.port_ok(port)
            && match &self.target {
                Target::Any => true,
                Target::Name(n) => n == name,
                Target::Suffix(s) => name.ends_with(s.as_str()),
                Target::Net(..) => false,
            }
    }
}

/// RFC 1918, loopback, link-local, IPv6 ULA (fc00::/7) and CGNAT (100.64.0.0/10).
pub fn is_private(ip: IpAddr) -> bool {
    match canonical(ip) {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments()[0];
            v6.is_loopback() || (s & 0xfe00) == 0xfc00 || (s & 0xffc0) == 0xfe80
        }
    }
}

fn fmt_target(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// The literal address in `host` (`10.0.0.5`, `::1`, `[::1]`), if it is one.
fn literal_ip(host: &str) -> Option<IpAddr> {
    let h = host.trim();
    let h = h.strip_prefix('[').and_then(|x| x.strip_suffix(']')).unwrap_or(h);
    h.parse().ok()
}

/// Outcome of the host-name rules for one name.
enum NameVerdict {
    Deny,
    Allow,
    /// No name rule decided; resolved addresses must be checked.
    Undecided,
}

impl Policy {
    fn rules(list: &[String]) -> Vec<Rule> {
        list.iter().filter_map(|r| parse_rule(r)).collect()
    }

    /// Rules in `tcp_allow` / `tcp_deny` that do not parse (and are ignored).
    pub fn invalid_rules(&self) -> Vec<String> {
        self.tcp_allow
            .iter()
            .chain(self.tcp_deny.iter())
            .filter(|r| parse_rule(r).is_none())
            .cloned()
            .collect()
    }

    fn tcp_off(&self) -> Result<(), Denied> {
        if self.tcp == TcpMode::Off {
            Err(Denied::new("此节点不允许 TCP 连接"))
        } else {
            Ok(())
        }
    }

    fn name_verdict(&self, name: &str, port: u16) -> NameVerdict {
        let name = normalize_name(name);
        // `Target::Any` rules are not name rules; they apply to the resolved addresses.
        let named = |r: &Rule| !matches!(r.target, Target::Any) && r.matches_name(&name, port);
        if Self::rules(&self.tcp_deny).iter().any(named) {
            return NameVerdict::Deny;
        }
        if Self::rules(&self.tcp_allow).iter().any(named) {
            return NameVerdict::Allow;
        }
        NameVerdict::Undecided
    }

    /// Checks a target before resolution. A literal address is checked as an address.
    /// For a name, deny rules matching the name refuse it; otherwise it may proceed to
    /// resolution (call [`Policy::check_tcp_addr`] on every resolved address, or use
    /// [`Policy::resolve_and_check`]).
    pub fn check_tcp_name(&self, host: &str, port: u16) -> Result<(), Denied> {
        self.tcp_off()?;
        if let Some(ip) = literal_ip(host) {
            return self.check_tcp_addr(ip, port);
        }
        if host.trim().is_empty() {
            return Err(Denied::new("目标地址为空"));
        }
        match self.name_verdict(host, port) {
            NameVerdict::Deny => Err(Denied::new(format!("策略禁止连接 {}", fmt_target(host, port)))),
            _ => Ok(()),
        }
    }

    /// Checks one (resolved) address against the deny rules, the mode and the allow rules.
    pub fn check_tcp_addr(&self, ip: IpAddr, port: u16) -> Result<(), Denied> {
        self.tcp_off()?;
        let target = SocketAddr::new(ip, port);
        if Self::rules(&self.tcp_deny).iter().any(|r| r.matches_addr(ip, port)) {
            return Err(Denied::new(format!("策略禁止连接 {target}")));
        }
        let allowed = match self.tcp {
            TcpMode::Any => true,
            TcpMode::Private if is_private(ip) => true,
            _ => Self::rules(&self.tcp_allow).iter().any(|r| r.matches_addr(ip, port)),
        };
        if allowed {
            Ok(())
        } else if self.tcp == TcpMode::Private {
            Err(Denied::new(format!("{target} 不是内网地址，也不在允许列表中")))
        } else {
            Err(Denied::new(format!("{target} 不在允许列表中")))
        }
    }

    /// Whether a resolved address of an allowed-by-name host may be used: deny rules
    /// still apply, the mode and allow lists do not.
    fn check_named_addr(&self, ip: IpAddr, port: u16) -> Result<(), Denied> {
        if Self::rules(&self.tcp_deny).iter().any(|r| r.matches_addr(ip, port)) {
            return Err(Denied::new(format!("策略禁止连接 {}", SocketAddr::new(ip, port))));
        }
        Ok(())
    }

    /// Filters resolved addresses of `host`. Returns the allowed ones, or the first
    /// denial when none is allowed.
    pub fn filter_resolved(&self, host: &str, port: u16, addrs: &[SocketAddr]) -> Result<Vec<SocketAddr>, Denied> {
        self.check_tcp_name(host, port)?;
        let by_name = literal_ip(host).is_none() && matches!(self.name_verdict(host, port), NameVerdict::Allow);
        let mut ok = Vec::new();
        let mut first_err = None;
        for a in addrs {
            let ip = canonical(a.ip());
            let res = if by_name { self.check_named_addr(ip, port) } else { self.check_tcp_addr(ip, port) };
            match res {
                Ok(()) => ok.push(SocketAddr::new(ip, port)),
                Err(e) => {
                    first_err.get_or_insert(e);
                }
            }
        }
        if ok.is_empty() {
            Err(first_err.unwrap_or_else(|| Denied::new(format!("{} 没有可用的地址", fmt_target(host, port)))))
        } else {
            Ok(ok)
        }
    }

    /// Resolves `host`, checks every address and returns only the allowed ones. The
    /// caller must connect to exactly these addresses (not resolve again), so a DNS
    /// answer that changes between check and connect cannot bypass the policy.
    pub async fn resolve_and_check(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, ResolveError> {
        self.check_tcp_name(host, port).map_err(ResolveError::Denied)?;
        let addrs: Vec<SocketAddr> = match literal_ip(host) {
            Some(ip) => vec![SocketAddr::new(ip, port)],
            None => tokio::net::lookup_host((host.trim(), port))
                .await
                .map_err(ResolveError::Resolve)?
                .collect(),
        };
        self.filter_resolved(host, port, &addrs).map_err(ResolveError::Denied)
    }

    /// Checks a connection through a proxy: the proxy itself must be allowed (resolve it
    /// with [`Policy::resolve_and_check`] before connecting), and the target is checked
    /// by name rules only when it is a host name (the proxy resolves it), or as an
    /// address when it is a literal address.
    pub fn check_tcp_via_proxy(&self, target_host: &str, target_port: u16) -> Result<(), Denied> {
        self.tcp_off()?;
        if let Some(ip) = literal_ip(target_host) {
            return self.check_tcp_addr(ip, target_port);
        }
        match self.name_verdict(target_host, target_port) {
            NameVerdict::Deny => Err(Denied::new(format!(
                "策略禁止连接 {}",
                fmt_target(target_host, target_port)
            ))),
            NameVerdict::Allow => Ok(()),
            // The node cannot check what the proxy resolves the name to, so an unlisted
            // name needs mode "any" or a `*:port` allow rule (and no `*:port` deny rule).
            NameVerdict::Undecided if self.wildcard_denies(target_port) => Err(Denied::new(format!(
                "策略禁止连接 {}",
                fmt_target(target_host, target_port)
            ))),
            NameVerdict::Undecided if self.tcp == TcpMode::Any || self.wildcard_allows(target_port) => Ok(()),
            NameVerdict::Undecided => Err(Denied::new(format!(
                "经代理连接时 {} 必须在允许列表中",
                fmt_target(target_host, target_port)
            ))),
        }
    }

    fn wildcard_denies(&self, port: u16) -> bool {
        Self::rules(&self.tcp_deny).iter().any(|r| r.target == Target::Any && r.port_ok(port))
    }

    fn wildcard_allows(&self, port: u16) -> bool {
        Self::rules(&self.tcp_allow).iter().any(|r| r.target == Target::Any && r.port_ok(port))
    }

    /// Checks a serial port name. Globs support `*` and `?`; matching ignores case.
    pub fn check_serial(&self, port: &str) -> Result<(), Denied> {
        match &self.serial {
            SerialRule::All => Ok(()),
            SerialRule::Off => Err(Denied::new("此节点不允许使用串口")),
            SerialRule::List(globs) => {
                if globs.iter().any(|g| glob_match(g.trim(), port.trim())) {
                    Ok(())
                } else {
                    Err(Denied::new(format!("此节点不允许使用串口 {port}")))
                }
            }
        }
    }

    pub fn check_adb(&self) -> Result<(), Denied> {
        if self.adb {
            Ok(())
        } else {
            Err(Denied::new("此节点不允许使用 ADB"))
        }
    }

    /// `custom`: whether the shell is a custom command (needs `pty_custom` as well).
    pub fn check_pty(&self, custom: bool) -> Result<(), Denied> {
        if !self.pty {
            return Err(Denied::new("此节点不允许打开远端 Shell"));
        }
        if custom && !self.pty_custom {
            return Err(Denied::new("此节点不允许运行自定义命令"));
        }
        Ok(())
    }

    /// `open`: streams currently open for the device.
    pub fn check_streams(&self, open: usize) -> Result<(), Denied> {
        if (open as u64) < self.max_streams as u64 {
            Ok(())
        } else {
            Err(Denied::new(format!("同时打开的流已达上限（{}）", self.max_streams)))
        }
    }

    pub fn file_mode(&self) -> FileMode {
        if !cfg!(windows) || !self.pty {
            FileMode::Off
        } else {
            self.files.unwrap_or(FileMode::ReadWrite)
        }
    }

    pub fn check_files(&self, write: bool) -> Result<(), Denied> {
        match self.file_mode() {
            FileMode::Off => Err(Denied::new("节点禁止文件访问")),
            FileMode::Read if write => Err(Denied::new("节点仅允许读取文件")),
            _ => Ok(()),
        }
    }

    /// Capabilities this policy allows (for `HELLO.caps`).
    pub fn caps(&self) -> Vec<&'static str> {
        let mut caps = Vec::new();
        if self.tcp != TcpMode::Off {
            caps.push("tcp");
        }
        if self.serial != SerialRule::Off {
            caps.push("serial");
        }
        if self.adb {
            caps.push("adb");
        }
        if self.pty {
            caps.push("pty");
        }
        if self.file_mode() != FileMode::Off {
            caps.push("files");
        }
        caps
    }

    /// The `HELLO.policy` summary: what the UI may offer to this device.
    pub fn summary(&self) -> serde_json::Value {
        let serial = match &self.serial {
            SerialRule::All => serde_json::json!("all"),
            SerialRule::Off => serde_json::json!("off"),
            SerialRule::List(v) => serde_json::json!(v),
        };
        serde_json::json!({
            "caps": self.caps(),
            "tcp": self.tcp,
            "tcpAllow": self.tcp_allow,
            "tcpDeny": self.tcp_deny,
            "serial": serial,
            "adb": self.adb,
            "pty": self.pty,
            "files": self.file_mode(),
            "fileProtocol": 2,
            "ptyCustom": self.pty && self.pty_custom,
            "maxStreams": self.max_streams,
        })
    }
}

/// Case-insensitive glob with `*` (any run) and `?` (one character).
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().flat_map(char::to_lowercase).collect();
    let t: Vec<char> = text.chars().flat_map(char::to_lowercase).collect();
    let (mut pi, mut ti) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denied_converts_to_open_err() {
        let d = Denied::new("不允许");
        assert_eq!(serde_json::to_value(OpenErr::from(d.clone())).unwrap(), d.to_open_err());
        let e: OpenErr = d.into();
        assert_eq!(e.code, OpenErr::DENIED);
        assert_eq!(e.message, "不允许");
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    fn pol(tcp: TcpMode, allow: &[&str], deny: &[&str]) -> Policy {
        Policy {
            tcp,
            tcp_allow: allow.iter().map(|s| s.to_string()).collect(),
            tcp_deny: deny.iter().map(|s| s.to_string()).collect(),
            ..Policy::default()
        }
    }

    #[test]
    fn defaults() {
        let p = Policy::default();
        assert_eq!(p.tcp, TcpMode::Any);
        assert!(p.tcp_deny.is_empty() && p.tcp_allow.is_empty());
        assert_eq!(p.serial, SerialRule::All);
        assert!(p.adb && p.pty && p.pty_custom);
        assert_eq!(p.max_streams, 64);
        assert!(p.check_tcp_addr(ip("169.254.169.254"), 80).is_ok());
        assert!(!p.is_legacy_default());
        let old = Policy::legacy_default();
        assert!(old.is_legacy_default());
        assert_eq!(old.tcp_deny, vec!["169.254.169.254:*"]);
        // Empty JSON / TOML table gives the defaults.
        let q: Policy = serde_json::from_str("{}").unwrap();
        assert_eq!(q, p);
    }

    #[test]
    fn serde_field_names() {
        let p: Policy = serde_json::from_value(serde_json::json!({
            "tcp": "list", "tcp_allow": ["10.0.0.0/8:22"], "serial": ["COM3", "/dev/ttyUSB*"],
            "adb": false, "pty": true, "pty_custom": true, "max_streams": 8
        }))
        .unwrap();
        assert_eq!(p.tcp, TcpMode::List);
        assert_eq!(p.serial, SerialRule::List(vec!["COM3".into(), "/dev/ttyUSB*".into()]));
        assert!(!p.adb && p.pty && p.pty_custom);
        assert_eq!(p.max_streams, 8);
        // Deny list is empty when not given.
        assert!(p.tcp_deny.is_empty());
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["tcp"], "list");
        assert_eq!(v["serial"], serde_json::json!(["COM3", "/dev/ttyUSB*"]));
        let off: Policy = serde_json::from_value(serde_json::json!({"serial": "off", "tcp": "off"})).unwrap();
        assert_eq!(off.serial, SerialRule::Off);
        assert_eq!(off.tcp, TcpMode::Off);
        assert_eq!(serde_json::to_value(&off).unwrap()["serial"], "off");
    }

    #[test]
    fn rule_parsing() {
        assert!(parse_rule("10.1.0.0/16:22").is_some());
        assert!(parse_rule("[fd00::/8]:22").is_some());
        assert!(parse_rule("[::1]:1-100").is_some());
        assert!(parse_rule("*.corp.local:*").is_some());
        assert!(parse_rule("*:443").is_some());
        assert!(parse_rule("fd00::/8:22").is_none()); // unbracketed IPv6
        assert!(parse_rule("10.0.0.0/33:22").is_none());
        assert!(parse_rule("10.0.0.1").is_none());
        assert!(parse_rule("10.0.0.1:100-50").is_none());
        assert!(parse_rule("10.0.0.1:70000").is_none());
        assert!(parse_rule("a*b.com:22").is_none());
        let p = pol(TcpMode::List, &["bad", "10.0.0.0/8:22"], &[]);
        assert_eq!(p.invalid_rules(), vec!["bad"]);
    }

    #[test]
    fn cidr_v4_v6() {
        let p = pol(TcpMode::List, &["10.1.0.0/16:22", "[fd00::/8]:22", "[2001:db8::1]:*", "0.0.0.0/0:9"], &[]);
        assert!(p.check_tcp_addr(ip("10.1.200.3"), 22).is_ok());
        assert!(p.check_tcp_addr(ip("10.2.0.1"), 22).is_err());
        assert!(p.check_tcp_addr(ip("fd12:3456::1"), 22).is_ok());
        assert!(p.check_tcp_addr(ip("fe00::1"), 22).is_err());
        assert!(p.check_tcp_addr(ip("2001:db8::1"), 65535).is_ok());
        assert!(p.check_tcp_addr(ip("2001:db8::2"), 1).is_err());
        assert!(p.check_tcp_addr(ip("8.8.8.8"), 9).is_ok());
        // IPv4-mapped IPv6 is matched as IPv4.
        assert!(p.check_tcp_addr(ip("::ffff:10.1.2.3"), 22).is_ok());
    }

    #[test]
    fn port_ranges() {
        let p = pol(TcpMode::List, &["10.0.0.5:8000-8100", "10.0.0.6:*"], &[]);
        assert!(p.check_tcp_addr(ip("10.0.0.5"), 8000).is_ok());
        assert!(p.check_tcp_addr(ip("10.0.0.5"), 8100).is_ok());
        assert!(p.check_tcp_addr(ip("10.0.0.5"), 7999).is_err());
        assert!(p.check_tcp_addr(ip("10.0.0.5"), 8101).is_err());
        assert!(p.check_tcp_addr(ip("10.0.0.6"), 1).is_ok());
    }

    #[test]
    fn wildcard_suffix_and_names() {
        let p = pol(TcpMode::List, &["*.corp.local:*", "db.internal:3306"], &[]);
        assert!(p.filter_resolved("a.corp.local", 22, &["8.8.8.8:22".parse().unwrap()]).is_ok());
        assert!(p.filter_resolved("A.B.CORP.LOCAL.", 22, &["8.8.8.8:22".parse().unwrap()]).is_ok());
        assert!(p.filter_resolved("corp.local", 22, &["8.8.8.8:22".parse().unwrap()]).is_err());
        assert!(p.filter_resolved("evilcorp.local", 22, &["8.8.8.8:22".parse().unwrap()]).is_err());
        assert!(p.filter_resolved("db.internal", 3306, &["8.8.8.8:3306".parse().unwrap()]).is_ok());
        assert!(p.filter_resolved("db.internal", 3307, &["8.8.8.8:3307".parse().unwrap()]).is_err());
    }

    #[test]
    fn deny_wins_over_allow() {
        let p = pol(TcpMode::Any, &["10.0.0.0/8:*", "*.corp.local:*"], &["10.0.0.5:22", "bad.corp.local:*"]);
        assert!(p.check_tcp_addr(ip("10.0.0.5"), 22).is_err());
        assert!(p.check_tcp_addr(ip("10.0.0.5"), 23).is_ok());
        assert!(p.check_tcp_name("bad.corp.local", 80).is_err());
        assert!(p.check_tcp_name("good.corp.local", 80).is_ok());
        // Allowed by name but resolving to a denied address.
        let r = p.filter_resolved("good.corp.local", 22, &["10.0.0.5:22".parse().unwrap()]);
        assert!(r.is_err());
        // Only the allowed addresses are returned.
        let r = p
            .filter_resolved("good.corp.local", 22, &["10.0.0.5:22".parse().unwrap(), "10.0.0.6:22".parse().unwrap()])
            .unwrap();
        assert_eq!(r, vec!["10.0.0.6:22".parse::<SocketAddr>().unwrap()]);
    }

    #[test]
    fn private_classification() {
        for (s, want) in [
            ("10.0.0.1", true),
            ("172.15.255.255", false),
            ("172.16.0.0", true),
            ("172.31.255.255", true),
            ("172.32.0.0", false),
            ("192.168.1.1", true),
            ("192.169.0.1", false),
            ("100.63.255.255", false),
            ("100.64.0.0", true),
            ("100.127.255.255", true),
            ("100.128.0.0", false),
            ("127.0.0.1", true),
            ("169.254.1.1", true),
            ("8.8.8.8", false),
            ("::1", true),
            ("fe80::1", true),
            ("febf::1", true),
            ("fec0::1", false),
            ("fd00::1", true),
            ("fc00::1", true),
            ("fe00::1", false),
            ("2001:db8::1", false),
            ("::ffff:192.168.0.1", true),
            ("::ffff:8.8.8.8", false),
        ] {
            assert_eq!(is_private(ip(s)), want, "{s}");
        }
    }

    #[test]
    fn metadata_denied_by_legacy_default() {
        let p = Policy::legacy_default();
        let e = p.check_tcp_addr(ip("169.254.169.254"), 80).unwrap_err();
        assert!(e.message.contains("169.254.169.254"));
        assert_eq!(e.to_open_err()["code"], "denied");
        assert!(p.check_tcp_addr(ip("169.254.1.1"), 80).is_ok());
        assert!(p.check_tcp_name("169.254.169.254", 80).is_err());
        // Even with mode any and an explicit allow.
        let mut q = Policy { tcp: TcpMode::Any, ..Policy::legacy_default() };
        q.tcp_allow.push("169.254.169.254:80".into());
        assert!(q.check_tcp_addr(ip("169.254.169.254"), 80).is_err());
    }

    #[test]
    fn modes() {
        let off = pol(TcpMode::Off, &["10.0.0.0/8:*"], &[]);
        assert!(off.check_tcp_addr(ip("10.0.0.1"), 22).is_err());
        assert!(off.check_tcp_name("x.local", 22).is_err());
        assert!(!off.caps().contains(&"tcp"));

        let any = pol(TcpMode::Any, &[], &[]);
        assert!(any.check_tcp_addr(ip("8.8.8.8"), 443).is_ok());

        let private = pol(TcpMode::Private, &["8.8.8.8:53"], &[]);
        assert!(private.check_tcp_addr(ip("192.168.0.1"), 22).is_ok());
        assert!(private.check_tcp_addr(ip("8.8.8.8"), 53).is_ok());
        assert!(private.check_tcp_addr(ip("8.8.4.4"), 53).is_err());

        let list = pol(TcpMode::List, &["192.168.0.1:22"], &[]);
        assert!(list.check_tcp_addr(ip("192.168.0.1"), 22).is_ok());
        assert!(list.check_tcp_addr(ip("192.168.0.2"), 22).is_err());
        assert!(list.check_tcp_addr(ip("8.8.8.8"), 22).is_err());
    }

    #[tokio::test]
    async fn hostname_resolving_to_denied_address() {
        // Name-allowed, but loopback is denied: the resolved address wins.
        let p = pol(TcpMode::List, &["localhost:*"], &["127.0.0.0/8:*", "[::1]:*"]);
        assert!(p.check_tcp_name("localhost", 22).is_ok());
        match p.resolve_and_check("localhost", 22).await {
            Err(ResolveError::Denied(_)) => {}
            other => panic!("expected denial, got {other:?}"),
        }
        // Without the deny rule the checked addresses are returned.
        let p = pol(TcpMode::List, &["localhost:*"], &[]);
        let addrs = p.resolve_and_check("localhost", 22).await.unwrap();
        assert!(!addrs.is_empty());
        assert!(addrs.iter().all(|a| a.ip().is_loopback() && a.port() == 22));
        // Literal addresses skip resolution.
        let p = Policy::legacy_default();
        assert_eq!(
            p.resolve_and_check("127.0.0.1", 8).await.unwrap(),
            vec!["127.0.0.1:8".parse::<SocketAddr>().unwrap()]
        );
        assert!(matches!(p.resolve_and_check("[::1]", 8).await, Ok(v) if v.len() == 1));
        assert!(matches!(p.resolve_and_check("8.8.8.8", 53).await, Err(ResolveError::Denied(_))));
    }

    #[test]
    fn proxy_target() {
        let p = pol(TcpMode::Private, &["*.corp.local:*"], &["secret.corp.local:*", "169.254.169.254:*"]);
        assert!(p.check_tcp_via_proxy("a.corp.local", 22).is_ok());
        assert!(p.check_tcp_via_proxy("secret.corp.local", 22).is_err());
        assert!(p.check_tcp_via_proxy("example.com", 443).is_err());
        assert!(p.check_tcp_via_proxy("10.0.0.1", 22).is_ok());
        assert!(p.check_tcp_via_proxy("169.254.169.254", 80).is_err());
        let any = pol(TcpMode::Any, &[], &["*.bad:*"]);
        assert!(any.check_tcp_via_proxy("example.com", 443).is_ok());
        assert!(any.check_tcp_via_proxy("x.bad", 443).is_err());
        let w = pol(TcpMode::List, &["*:443"], &["*:25"]);
        assert!(w.check_tcp_via_proxy("example.com", 443).is_ok());
        assert!(w.check_tcp_via_proxy("example.com", 80).is_err());
        let a = pol(TcpMode::Any, &[], &["*:25"]);
        assert!(a.check_tcp_via_proxy("mail.example.com", 25).is_err());
    }

    #[test]
    fn serial_globs() {
        assert!(glob_match("COM3", "com3"));
        assert!(glob_match("/dev/ttyUSB*", "/dev/ttyUSB0"));
        assert!(!glob_match("/dev/ttyUSB*", "/dev/ttyACM0"));
        assert!(glob_match("COM?", "COM7"));
        assert!(!glob_match("COM?", "COM12"));
        assert!(glob_match("com*", "COM12"));
        assert!(glob_match("*", ""));
        assert!(glob_match("a*b*c", "aXXbYYc"));
        assert!(!glob_match("a*b*c", "aXXbYY"));

        let p = Policy { serial: SerialRule::List(vec!["COM3".into(), "/dev/ttyUSB*".into()]), ..Policy::default() };
        assert!(p.check_serial("com3").is_ok());
        assert!(p.check_serial("COM4").is_err());
        assert!(p.check_serial("/dev/ttyUSB1").is_ok());
        let off = Policy { serial: SerialRule::Off, ..Policy::default() };
        assert!(off.check_serial("COM1").is_err());
        assert!(Policy::default().check_serial("anything").is_ok());
    }

    #[test]
    fn pty_adb_streams_and_summary() {
        let p = Policy::legacy_default();
        assert!(p.check_pty(false).is_err());
        assert!(p.check_adb().is_ok());
        let q = Policy { pty: true, ..Policy::legacy_default() };
        assert!(q.check_pty(false).is_ok());
        assert!(q.check_pty(true).is_err());
        let r = Policy { pty: true, pty_custom: true, adb: false, ..Policy::legacy_default() };
        assert_eq!(Policy::default().summary()["caps"], if cfg!(windows) { serde_json::json!(["tcp", "serial", "adb", "pty", "files"]) } else { serde_json::json!(["tcp", "serial", "adb", "pty"]) });
        assert!(r.check_pty(true).is_ok());
        assert!(r.check_adb().is_err());
        assert!(p.check_streams(63).is_ok());
        assert!(p.check_streams(64).is_err());

        let s = p.summary();
        assert_eq!(s["caps"], serde_json::json!(["tcp", "serial", "adb"]));
        assert_eq!(s["tcp"], "private");
        assert_eq!(s["ptyCustom"], false);
        assert_eq!(s["maxStreams"], 64);
        assert_eq!(r.summary()["caps"], if cfg!(windows) { serde_json::json!(["tcp", "serial", "pty", "files"]) } else { serde_json::json!(["tcp", "serial", "pty"]) });
    }
}
