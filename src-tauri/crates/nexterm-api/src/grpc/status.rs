//! The status that ends a call: `grpc-status`, `grpc-message` (percent-encoded UTF-8) and
//! `grpc-status-details-bin` (a `google.rpc.Status` whose `details` are `Any`s, usually the
//! standard error details from `google/rpc/error_details.proto`).

use std::sync::OnceLock;

use base64::Engine;
use prost::Message;
use prost_reflect::{DescriptorPool, DynamicMessage};
use serde::Serialize;
use serde_json::{Map, Value};

use super::call::JsonOptions;
use super::metadata;

pub const OK: i32 = 0;
pub const CANCELLED: i32 = 1;
pub const UNKNOWN: i32 = 2;
pub const DEADLINE_EXCEEDED: i32 = 4;
pub const PERMISSION_DENIED: i32 = 7;
pub const UNIMPLEMENTED: i32 = 12;
pub const INTERNAL: i32 = 13;
pub const UNAVAILABLE: i32 = 14;
pub const UNAUTHENTICATED: i32 = 16;

/// The final status of a call.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrpcStatus {
    pub code: i32,
    /// `OK`, `UNIMPLEMENTED` ...
    pub name: &'static str,
    pub message: String,
    /// `grpc-status-details-bin` as JSON: `{code, message, details: [{"@type": ..., ...}]}`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    /// Trailers (or the headers of a trailers-only response) without `grpc-status` and
    /// `grpc-message`.
    pub metadata: Vec<(String, String)>,
}

impl GrpcStatus {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        GrpcStatus { code, name: status_name(code), message: message.into(), details: None, metadata: Vec::new() }
    }

    pub fn is_ok(&self) -> bool {
        self.code == OK
    }
}

pub fn status_name(code: i32) -> &'static str {
    match code {
        0 => "OK",
        1 => "CANCELLED",
        2 => "UNKNOWN",
        3 => "INVALID_ARGUMENT",
        4 => "DEADLINE_EXCEEDED",
        5 => "NOT_FOUND",
        6 => "ALREADY_EXISTS",
        7 => "PERMISSION_DENIED",
        8 => "RESOURCE_EXHAUSTED",
        9 => "FAILED_PRECONDITION",
        10 => "ABORTED",
        11 => "OUT_OF_RANGE",
        12 => "UNIMPLEMENTED",
        13 => "INTERNAL",
        14 => "UNAVAILABLE",
        15 => "DATA_LOSS",
        16 => "UNAUTHENTICATED",
        _ => "UNKNOWN",
    }
}

/// The status as received, before the details are turned into JSON (that needs descriptors).
#[derive(Debug, Clone)]
pub(crate) struct RawStatus {
    pub code: i32,
    pub message: String,
    pub details: Option<Vec<u8>>,
    pub metadata: Vec<(String, String)>,
}

impl RawStatus {
    pub fn local(code: i32, message: impl Into<String>) -> Self {
        RawStatus { code, message: message.into(), details: None, metadata: Vec::new() }
    }

    /// Reads `grpc-status` and friends from trailers (or trailers-only headers).
    pub fn from_headers(headers: &http::HeaderMap) -> Option<RawStatus> {
        let code_text = headers.get("grpc-status")?;
        let code = std::str::from_utf8(code_text.as_bytes()).ok().and_then(|s| s.trim().parse::<i32>().ok());
        let message = headers.get("grpc-message").map(|v| decode_message(v.as_bytes())).unwrap_or_default();
        let Some(code) = code else {
            return Some(RawStatus { code: UNKNOWN, message: format!("无效的 grpc-status：{}", String::from_utf8_lossy(code_text.as_bytes())), details: None, metadata: Vec::new() });
        };
        let details = headers.get("grpc-status-details-bin").and_then(|v| metadata::decode_bin(&String::from_utf8_lossy(v.as_bytes())));
        let metadata = metadata::to_pairs(headers, &["grpc-status", "grpc-message"]);
        Some(RawStatus { code, message, details, metadata })
    }

    /// Details as JSON, resolving `Any` payloads in `pool`, then in the standard error details.
    pub fn resolve(self, pool: Option<&DescriptorPool>, json: &JsonOptions) -> GrpcStatus {
        let details = self.details.as_deref().map(|b| details_json(b, pool, json));
        GrpcStatus { code: self.code, name: status_name(self.code), message: self.message, details, metadata: self.metadata }
    }
}

/// `grpc-message` is percent-encoded UTF-8; anything malformed is kept as is.
pub fn decode_message(raw: &[u8]) -> String {
    percent_encoding::percent_decode(raw).decode_utf8_lossy().into_owned()
}

/// The status for a response that is not gRPC, from the HTTP status
/// (<https://github.com/grpc/grpc/blob/master/doc/http-grpc-status-mapping.md>).
pub fn from_http_status(status: u16) -> i32 {
    match status {
        400 => INTERNAL,
        401 => UNAUTHENTICATED,
        403 => PERMISSION_DENIED,
        404 => UNIMPLEMENTED,
        429 | 502 | 503 | 504 => UNAVAILABLE,
        _ => UNKNOWN,
    }
}

/// `google.rpc.Status`.
#[derive(Clone, PartialEq, Message)]
pub(crate) struct RpcStatus {
    #[prost(int32, tag = "1")]
    pub code: i32,
    #[prost(string, tag = "2")]
    pub message: String,
    #[prost(message, repeated, tag = "3")]
    pub details: Vec<prost_types::Any>,
}

fn details_json(bytes: &[u8], pool: Option<&DescriptorPool>, json: &JsonOptions) -> Value {
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let Ok(status) = RpcStatus::decode(bytes) else {
        return serde_json::json!({ "@error": "无法解析 grpc-status-details-bin", "base64": b64 });
    };
    let details: Vec<Value> = status.details.iter().map(|any| any_json(any, pool, json)).collect();
    serde_json::json!({ "code": status.code, "message": status.message, "details": details })
}

/// An `Any` as protobuf JSON (`{"@type": url, ...fields}`), or its bytes when the type is unknown.
pub(crate) fn any_json(any: &prost_types::Any, pool: Option<&DescriptorPool>, json: &JsonOptions) -> Value {
    let type_name = any.type_url.rsplit('/').next().unwrap_or_default();
    let desc = pool.and_then(|p| p.get_message_by_name(type_name)).or_else(|| rpc_pool().get_message_by_name(type_name));
    let decoded = desc.and_then(|d| DynamicMessage::decode(d, any.value.as_slice()).ok()).and_then(|m| super::call::message_to_json(&m, json).ok());
    let mut obj = Map::new();
    obj.insert("@type".into(), Value::String(any.type_url.clone()));
    match decoded {
        // Well-known types are wrapped in "value" by the JSON mapping.
        Some(Value::Object(fields)) => obj.extend(fields),
        Some(other) => {
            obj.insert("value".into(), other);
        }
        None => {
            obj.insert("value".into(), Value::String(base64::engine::general_purpose::STANDARD.encode(&any.value)));
        }
    }
    Value::Object(obj)
}

/// `google/rpc/status.proto` and `google/rpc/error_details.proto` (googleapis, Apache-2.0), so
/// standard error details decode even when the server's descriptors do not include them.
pub(crate) fn rpc_pool() -> &'static DescriptorPool {
    static POOL: OnceLock<DescriptorPool> = OnceLock::new();
    POOL.get_or_init(|| {
        super::protos::compile_sources(&[("google/rpc/status.proto", STATUS_PROTO), ("google/rpc/error_details.proto", ERROR_DETAILS_PROTO)])
            .expect("bundled google.rpc protos compile")
    })
}

const STATUS_PROTO: &str = r#"
syntax = "proto3";
package google.rpc;
import "google/protobuf/any.proto";

message Status {
  int32 code = 1;
  string message = 2;
  repeated google.protobuf.Any details = 3;
}
"#;

const ERROR_DETAILS_PROTO: &str = r#"
syntax = "proto3";
package google.rpc;
import "google/protobuf/duration.proto";

message ErrorInfo {
  string reason = 1;
  string domain = 2;
  map<string, string> metadata = 3;
}

message RetryInfo {
  google.protobuf.Duration retry_delay = 1;
}

message DebugInfo {
  repeated string stack_entries = 1;
  string detail = 2;
}

message QuotaFailure {
  message Violation {
    string subject = 1;
    string description = 2;
    string api_service = 3;
    string quota_metric = 4;
    string quota_id = 5;
    map<string, string> quota_dimensions = 6;
    int64 quota_value = 7;
    optional int64 future_quota_value = 8;
  }
  repeated Violation violations = 1;
}

message PreconditionFailure {
  message Violation {
    string type = 1;
    string subject = 2;
    string description = 3;
  }
  repeated Violation violations = 1;
}

message BadRequest {
  message FieldViolation {
    string field = 1;
    string description = 2;
    string reason = 3;
    LocalizedMessage localized_message = 4;
  }
  repeated FieldViolation field_violations = 1;
}

message RequestInfo {
  string request_id = 1;
  string serving_data = 2;
}

message ResourceInfo {
  string resource_type = 1;
  string resource_name = 2;
  string owner = 3;
  string description = 4;
}

message Help {
  message Link {
    string description = 1;
    string url = 2;
  }
  repeated Link links = 1;
}

message LocalizedMessage {
  string locale = 1;
  string message = 2;
}
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_trailers() {
        let mut h = http::HeaderMap::new();
        h.insert("grpc-status", "3".parse().unwrap());
        h.insert("grpc-message", "%E5%90%8D%E5%AD%97 100%25 bad%zz".parse().unwrap());
        h.insert("x-extra", "1".parse().unwrap());
        let s = RawStatus::from_headers(&h).unwrap();
        assert_eq!(s.code, 3);
        assert_eq!(s.message, "名字 100% bad%zz");
        assert_eq!(s.metadata, vec![("x-extra".to_string(), "1".to_string())]);
        assert!(RawStatus::from_headers(&http::HeaderMap::new()).is_none());

        let mut h = http::HeaderMap::new();
        h.insert("grpc-status", "abc".parse().unwrap());
        assert_eq!(RawStatus::from_headers(&h).unwrap().code, UNKNOWN);
    }

    #[test]
    fn decodes_standard_details() {
        let bad = rpc_pool().get_message_by_name("google.rpc.BadRequest").unwrap();
        let json = serde_json::json!({"field_violations": [{"field": "name", "description": "required"}]});
        let msg = DynamicMessage::deserialize(bad, json).unwrap();
        let retry = DynamicMessage::deserialize(rpc_pool().get_message_by_name("google.rpc.RetryInfo").unwrap(), serde_json::json!({"retryDelay": "1.5s"})).unwrap();
        let status = RpcStatus {
            code: 3,
            message: "invalid".into(),
            details: vec![
                prost_types::Any { type_url: "type.googleapis.com/google.rpc.BadRequest".into(), value: msg.encode_to_vec() },
                prost_types::Any { type_url: "type.googleapis.com/google.rpc.RetryInfo".into(), value: retry.encode_to_vec() },
                prost_types::Any { type_url: "type.googleapis.com/acme.Unknown".into(), value: vec![1, 2, 3] },
            ],
        };
        let raw = RawStatus { code: 3, message: "invalid".into(), details: Some(status.encode_to_vec()), metadata: vec![] };
        let st = raw.resolve(None, &JsonOptions::default());
        let d = st.details.unwrap();
        assert_eq!(d["code"], 3);
        assert_eq!(d["details"][0]["@type"], "type.googleapis.com/google.rpc.BadRequest");
        assert_eq!(d["details"][0]["field_violations"][0]["field"], "name");
        assert_eq!(d["details"][1]["retry_delay"], "1.500s");
        assert_eq!(d["details"][2]["@type"], "type.googleapis.com/acme.Unknown");
        assert_eq!(d["details"][2]["value"], "AQID");
        assert_eq!(st.name, "INVALID_ARGUMENT");
    }

    #[test]
    fn http_mapping() {
        assert_eq!(from_http_status(404), UNIMPLEMENTED);
        assert_eq!(from_http_status(503), UNAVAILABLE);
        assert_eq!(from_http_status(401), UNAUTHENTICATED);
        assert_eq!(from_http_status(500), UNKNOWN);
        assert_eq!(status_name(12), "UNIMPLEMENTED");
        assert_eq!(status_name(99), "UNKNOWN");
    }
}
