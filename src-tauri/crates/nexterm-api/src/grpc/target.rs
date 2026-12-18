//! The server address of a gRPC request, read the way Bruno reads it:
//!
//! - `grpcs://` and `https://` use TLS, `grpc://` and `http://` are plaintext (h2c);
//! - without a scheme, loopback hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) get
//!   `grpc://` and everything else `grpcs://`;
//! - a path after the host is a prefix in front of every method path (servers mounted under a
//!   subpath, e.g. `grpc://localhost:50051/Hello.Api`), case preserved, one trailing `/` dropped;
//! - the host is lower-cased.
//!
//! Unlike grpc-js (which defaults every target to port 443) a missing port follows the scheme:
//! 443 with TLS, 80 without.

use anyhow::{anyhow, bail, Result};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrpcTarget {
    /// TLS (`grpcs` / `https`) or plaintext HTTP/2 with prior knowledge.
    pub tls: bool,
    /// Host name or IP address, without IPv6 brackets.
    pub host: String,
    pub port: u16,
    /// Prefix of every method path: empty, or `/Hello.Api` (no trailing slash).
    pub path_prefix: String,
    /// The `:authority` sent: the host (bracketed for IPv6), plus the port when the URL has one.
    pub authority: String,
}

impl GrpcTarget {
    pub fn parse(url: &str) -> Result<GrpcTarget> {
        let s = url.trim();
        if s.is_empty() {
            bail!("请填写 gRPC 服务器地址");
        }
        let lower = s.to_ascii_lowercase();
        if lower.starts_with("unix:") || lower.starts_with("unix-abstract:") || lower.starts_with(r"\\.\pipe\") || lower.starts_with("//./pipe/") {
            bail!("不支持 Unix 套接字和命名管道地址：{s}");
        }

        let (scheme, rest) = match s.find("://") {
            Some(i) => (Some(s[..i].to_ascii_lowercase()), &s[i + 3..]),
            None => (None, s),
        };

        // Authority up to the first '/', '?' or '#'; the path up to '?' or '#'.
        let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority_part = &rest[..auth_end];
        let after = &rest[auth_end..];
        let path = if after.starts_with('/') {
            let end = after.find(['?', '#']).unwrap_or(after.len());
            &after[..end]
        } else {
            ""
        };
        // Credentials in the URL are not used for gRPC.
        let hostport = authority_part.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority_part);

        let (host, port) = split_host_port(hostport)?;
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        if host.is_empty() {
            bail!("gRPC 地址缺少主机名：{s}");
        }

        let scheme = match scheme {
            Some(sc) => sc,
            None if is_loopback(&host) => "grpc".to_string(),
            None => "grpcs".to_string(),
        };
        let tls = match scheme.as_str() {
            "grpcs" | "https" => true,
            "grpc" | "http" => false,
            other => bail!("不支持的地址协议 {other}://，请使用 grpc://、grpcs://、http:// 或 https://"),
        };

        let mut path_prefix = path.to_string();
        if path_prefix.ends_with('/') {
            path_prefix.pop();
        }

        let host_for_authority = if host.contains(':') { format!("[{host}]") } else { host.clone() };
        let authority = match port {
            Some(p) => format!("{host_for_authority}:{p}"),
            None => host_for_authority,
        };
        Ok(GrpcTarget { tls, port: port.unwrap_or(if tls { 443 } else { 80 }), host, path_prefix, authority })
    }

    /// The `:path` of a method: the prefix, then `/package.Service/Method`.
    pub fn method_path(&self, service: &str, method: &str) -> String {
        format!("{}/{}/{}", self.path_prefix, service, method)
    }

    /// `grpc://host:port/prefix` or `grpcs://...`, for display.
    pub fn display_url(&self) -> String {
        let host = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        format!("{}://{}:{}{}", if self.tls { "grpcs" } else { "grpc" }, host, self.port, self.path_prefix)
    }
}

/// `host`, `host:port`, `[v6]`, `[v6]:port`.
fn split_host_port(s: &str) -> Result<(String, Option<u16>)> {
    if let Some(rest) = s.strip_prefix('[') {
        let close = rest.find(']').ok_or_else(|| anyhow!("IPv6 地址缺少右方括号：{s}"))?;
        let host = &rest[..close];
        let after = &rest[close + 1..];
        let port = match after.strip_prefix(':') {
            Some(p) => parse_port(p, s)?,
            None if after.is_empty() => None,
            None => bail!("地址格式无效：{s}"),
        };
        return Ok((host.to_string(), port));
    }
    match s.matches(':').count() {
        0 => Ok((s.to_string(), None)),
        1 => {
            let (h, p) = s.split_once(':').unwrap();
            Ok((h.to_string(), parse_port(p, s)?))
        }
        _ => bail!("IPv6 地址需要用方括号括起来，例如 [::1]:50051"),
    }
}

fn parse_port(p: &str, whole: &str) -> Result<Option<u16>> {
    if p.is_empty() {
        return Ok(None);
    }
    match p.parse::<u16>() {
        Ok(0) | Err(_) => bail!("端口无效：{whole}"),
        Ok(n) => Ok(Some(n)),
    }
}

/// Loopback per RFC 6761 / RFC 4291, as Bruno's `isLoopbackHost`.
pub(crate) fn is_loopback(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => v4.octets()[0] == 127,
            std::net::IpAddr::V6(v6) => v6 == std::net::Ipv6Addr::LOCALHOST,
        };
    }
    let lower = h.to_ascii_lowercase();
    lower == "localhost" || lower.ends_with(".localhost")
}

/// `package.Service` and `Method` from `/package.Service/Method`, `package.Service/Method` or
/// `package.Service.Method`.
pub fn split_method(method: &str) -> Result<(String, String)> {
    let m = method.trim().trim_start_matches('/');
    let split = m.rsplit_once('/').or_else(|| m.rsplit_once('.'));
    match split {
        Some((svc, name)) if !svc.is_empty() && !name.is_empty() && !svc.contains('/') => Ok((svc.to_string(), name.to_string())),
        _ => bail!("方法名无效：{method}（应为 /包名.服务/方法）"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(url: &str) -> GrpcTarget {
        GrpcTarget::parse(url).unwrap_or_else(|e| panic!("{url}: {e}"))
    }

    #[test]
    fn schemes_and_defaults() {
        let a = t("grpc://localhost:50051");
        assert_eq!((a.tls, a.host.as_str(), a.port, a.path_prefix.as_str(), a.authority.as_str()), (false, "localhost", 50051, "", "localhost:50051"));
        let b = t("grpcs://api.example.com");
        assert_eq!((b.tls, b.port, b.authority.as_str()), (true, 443, "api.example.com"));
        let c = t("http://10.0.0.5:8080/");
        assert_eq!((c.tls, c.port, c.path_prefix.as_str()), (false, 8080, ""));
        let d = t("https://Grpc.Example.COM:8443");
        assert_eq!((d.tls, d.host.as_str(), d.authority.as_str()), (true, "grpc.example.com", "grpc.example.com:8443"));
        assert_eq!(t("grpc://svc").port, 80);
        assert!(t("GRPCS://svc").tls);
    }

    #[test]
    fn bare_addresses_follow_bruno() {
        // Loopback without a scheme is plaintext, anything else TLS.
        assert!(!t("localhost:50051").tls);
        assert!(!t("127.0.0.1:50051").tls);
        assert!(!t("127.1.2.3:9000").tls);
        assert!(!t("[::1]:50051").tls);
        assert!(!t("app.localhost:50051").tls);
        assert!(t("grpcb.in:9001").tls);
        assert!(t("10.0.0.1:50051").tls);
        assert_eq!(t("grpcb.in").port, 443);
    }

    #[test]
    fn path_prefix_keeps_case() {
        let a = t("grpc://localhost:50051/Hello.Api");
        assert_eq!(a.path_prefix, "/Hello.Api");
        assert_eq!(a.method_path("hello.HelloService", "SayHello"), "/Hello.Api/hello.HelloService/SayHello");
        assert_eq!(t("grpc://localhost:50051/hello.api/").path_prefix, "/hello.api");
        assert_eq!(t("localhost:50051/a/b?x=1#f").path_prefix, "/a/b");
        assert_eq!(t("grpc://localhost:50051").method_path("a.B", "C"), "/a.B/C");
    }

    #[test]
    fn ipv6_and_userinfo() {
        let a = t("grpc://[::1]:50051");
        assert_eq!((a.host.as_str(), a.authority.as_str()), ("::1", "[::1]:50051"));
        let b = t("grpcs://[2001:db8::1]");
        assert_eq!((b.host.as_str(), b.port, b.authority.as_str()), ("2001:db8::1", 443, "[2001:db8::1]"));
        assert_eq!(t("grpc://user:pw@host:1").authority, "host:1");
    }

    #[test]
    fn rejects_bad_addresses() {
        for bad in ["", "  ", "grpc://", "grpc://:50051", "ftp://host", "unix:/tmp/sock", r"\\.\pipe\grpc", "::1:50051", "grpc://host:0", "grpc://host:99999", "grpc://host:abc"] {
            assert!(GrpcTarget::parse(bad).is_err(), "{bad:?} should fail");
        }
    }

    #[test]
    fn method_names() {
        assert_eq!(split_method("/hello.HelloService/SayHello").unwrap(), ("hello.HelloService".into(), "SayHello".into()));
        assert_eq!(split_method("hello.HelloService/SayHello").unwrap(), ("hello.HelloService".into(), "SayHello".into()));
        assert_eq!(split_method("hello.HelloService.SayHello").unwrap(), ("hello.HelloService".into(), "SayHello".into()));
        assert_eq!(split_method("Svc/M").unwrap(), ("Svc".into(), "M".into()));
        for bad in ["", "/", "SayHello", "/svc/", "a/b/c"] {
            assert!(split_method(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn loopback() {
        assert!(is_loopback("localhost"));
        assert!(is_loopback("LOCALHOST."));
        assert!(is_loopback("127.0.0.1"));
        assert!(is_loopback("::1"));
        assert!(is_loopback("[::1]"));
        assert!(!is_loopback("128.0.0.1"));
        assert!(!is_loopback("localhost.example.com"));
    }
}
