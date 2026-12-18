//! Custom metadata: what the user typed into request headers, and response headers / trailers
//! back into name-value pairs.
//!
//! Binary metadata (names ending in `-bin`) is typed and shown as base64, like Bruno: the value
//! is decoded the lenient way Node's `Buffer.from(v, 'base64')` does and sent unpadded, as the
//! gRPC spec recommends.

use anyhow::{bail, Result};
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD_NO_PAD};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use http::header::{HeaderMap, HeaderName, HeaderValue};

/// Headers the transport sets itself, or that HTTP/2 forbids.
const MANAGED: &[&str] = &[
    "content-type",
    "te",
    "grpc-timeout",
    "grpc-encoding",
    "grpc-accept-encoding",
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "content-length",
];

/// Request metadata, ready for the request.
#[derive(Debug, Default, Clone)]
pub struct RequestMetadata {
    pub headers: HeaderMap,
    /// A `host` entry overrides `:authority`.
    pub authority: Option<String>,
    /// A `user-agent` entry goes in front of ours.
    pub user_agent: Option<String>,
}

pub fn build(entries: &[(String, String)]) -> Result<RequestMetadata> {
    let mut out = RequestMetadata::default();
    for (name, value) in entries {
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        if key.starts_with(':') || MANAGED.contains(&key.as_str()) {
            continue;
        }
        if key == "host" {
            out.authority = Some(value.trim().to_string());
            continue;
        }
        if key == "user-agent" {
            out.user_agent = Some(value.trim().to_string());
            continue;
        }
        let header = HeaderName::from_bytes(key.as_bytes()).map_err(|_| anyhow::anyhow!("元数据名称无效：{name}"))?;
        let value = if key.ends_with("-bin") {
            let bytes = lenient_base64(value);
            HeaderValue::from_str(&STANDARD_NO_PAD.encode(bytes)).expect("base64 is a valid header value")
        } else {
            if !value.bytes().all(|b| (0x20..0x7f).contains(&b)) {
                bail!("元数据 {name} 的值只能包含可见 ASCII 字符；二进制或非 ASCII 的值请使用以 -bin 结尾的名称，并填写 base64");
            }
            HeaderValue::from_str(value).map_err(|_| anyhow::anyhow!("元数据 {name} 的值无效"))?
        };
        out.headers.append(header, value);
    }
    Ok(out)
}

/// Header map to pairs, in order, values as text (binary metadata stays base64).
pub fn to_pairs(headers: &HeaderMap, skip: &[&str]) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(k, _)| !skip.contains(&k.as_str()))
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect()
}

/// Base64 the way Node reads it: standard or URL-safe alphabet, padding optional, characters
/// outside the alphabet ignored, a dangling last character dropped.
pub fn lenient_base64(s: &str) -> Vec<u8> {
    let mut clean: String = s
        .chars()
        .filter_map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '+' | '/' => Some(c),
            '-' => Some('+'),
            '_' => Some('/'),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    const LENIENT: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true).with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    LENIENT.decode(clean.as_bytes()).unwrap_or_default()
}

/// Strict-ish decoding of a received `-bin` value (padded or not, possibly comma-separated).
pub fn decode_bin(value: &str) -> Option<Vec<u8>> {
    const ENGINE: GeneralPurpose =
        GeneralPurpose::new(&base64::alphabet::STANDARD, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));
    let mut out = Vec::new();
    for part in value.split(',') {
        out.extend(ENGINE.decode(part.trim()).ok()?);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(v: &[(&str, &str)]) -> Vec<(String, String)> {
        v.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn builds_headers() {
        let md = build(&pairs(&[
            ("Authorization", "Bearer x"),
            ("x-trace", "1"),
            ("x-trace", "2"),
            ("content-type", "application/json"),
            ("te", "x"),
            (":path", "/evil"),
            ("grpc-timeout", "1S"),
            ("Host", "api.internal:443"),
            ("user-agent", "my-tool/1"),
            ("  ", "ignored"),
        ]))
        .unwrap();
        assert_eq!(md.headers.get("authorization").unwrap(), "Bearer x");
        assert_eq!(md.headers.get_all("x-trace").iter().collect::<Vec<_>>(), vec!["1", "2"]);
        assert!(md.headers.get("content-type").is_none());
        assert!(md.headers.get("te").is_none());
        assert!(md.headers.get("grpc-timeout").is_none());
        assert_eq!(md.headers.len(), 3);
        assert_eq!(md.authority.as_deref(), Some("api.internal:443"));
        assert_eq!(md.user_agent.as_deref(), Some("my-tool/1"));
    }

    #[test]
    fn binary_metadata_is_base64() {
        let md = build(&pairs(&[("trace-bin", "AAEC/w=="), ("other-bin", "AAEC_w"), ("hello-bin", "hello")])).unwrap();
        assert_eq!(md.headers.get("trace-bin").unwrap(), "AAEC/w");
        assert_eq!(md.headers.get("other-bin").unwrap(), "AAEC/w");
        // Node: Buffer.from('hello', 'base64') is 85 e9 65; re-encoded unpadded.
        assert_eq!(lenient_base64("hello"), vec![0x85, 0xe9, 0x65]);
        assert_eq!(md.headers.get("hello-bin").unwrap(), "hell");
        assert_eq!(decode_bin("AAEC/w==").unwrap(), vec![0, 1, 2, 255]);
        assert_eq!(decode_bin("AAEC/w").unwrap(), vec![0, 1, 2, 255]);
        assert_eq!(decode_bin("AA==,AQ").unwrap(), vec![0, 1]);
        assert!(decode_bin("!!").is_none());
    }

    #[test]
    fn rejects_bad_metadata() {
        assert!(build(&pairs(&[("bad name", "x")])).is_err());
        assert!(build(&pairs(&[("x-name", "中文")])).is_err());
        assert!(build(&pairs(&[("x-name", "line\nbreak")])).is_err());
        assert!(build(&pairs(&[("x-name-bin", "中文")])).is_ok());
    }
}
