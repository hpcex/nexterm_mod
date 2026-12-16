//! The OpenCollection `grpc` request block and the collection's `config.protobuf`, typed.
//!
//! ```yaml
//! grpc:
//!   url: grpc://localhost:50051/Hello.Api
//!   method: /hello.HelloService/SayHello
//!   methodType: unary
//!   protoFilePath: protos/hello.proto      # relative to the collection root
//!   metadata:
//!     - name: authorization
//!       value: Bearer {{token}}
//!   message:                               # or a single string
//!     - title: message 1
//!       message: '{"greeting": "hi"}'
//!   auth: inherit
//! ```
//!
//! Variables are not interpolated here.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::describe::MethodKind;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrpcRequestSpec {
    #[serde(default)]
    pub url: String,
    /// `/package.Service/Method`
    #[serde(default)]
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method_type: Option<MethodKind>,
    /// A `.proto` file relative to the collection root; without one the methods come from
    /// server reflection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proto_file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub metadata: Vec<MetadataEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<MessageBody>,
    /// Left to the auth module.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MetadataEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub value: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MessageBody {
    Text(String),
    Variants(Vec<MessageVariant>),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MessageVariant {
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<bool>,
    #[serde(default)]
    pub message: String,
}

impl GrpcRequestSpec {
    /// The `grpc` block of a request file, as JSON.
    pub fn from_json(block: &Value) -> anyhow::Result<GrpcRequestSpec> {
        serde_json::from_value(block.clone()).map_err(|e| anyhow::anyhow!("gRPC 请求格式无效：{e}"))
    }

    /// Enabled metadata, in order.
    pub fn enabled_metadata(&self) -> Vec<(String, String)> {
        self.metadata.iter().filter(|m| !m.disabled && !m.name.trim().is_empty()).map(|m| (m.name.clone(), m.value.clone())).collect()
    }

    /// Every saved message, in order (a unary call sends the first, like Bruno).
    pub fn messages(&self) -> Vec<&str> {
        match &self.message {
            None => Vec::new(),
            Some(MessageBody::Text(t)) => vec![t.as_str()],
            Some(MessageBody::Variants(v)) => v.iter().map(|m| m.message.as_str()).collect(),
        }
    }
}

/// `config.protobuf` of `opencollection.yml`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtobufConfig {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub proto_files: Vec<ProtoFileEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub import_paths: Vec<ImportPathEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProtoFileEntry {
    #[serde(rename = "type", default = "file_type")]
    pub kind: String,
    pub path: String,
}

fn file_type() -> String {
    "file".into()
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ImportPathEntry {
    pub path: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disabled: bool,
}

impl ProtobufConfig {
    pub fn from_json(block: &Value) -> anyhow::Result<ProtobufConfig> {
        serde_json::from_value(block.clone()).map_err(|e| anyhow::anyhow!("protobuf 配置格式无效：{e}"))
    }

    /// The `.proto` files, resolved against the collection root.
    pub fn proto_files(&self, root: &Path) -> Vec<PathBuf> {
        self.proto_files.iter().filter(|f| f.kind == "file" && !f.path.trim().is_empty()).map(|f| resolve(root, &f.path)).collect()
    }

    /// Enabled import paths, resolved against the collection root.
    pub fn import_paths(&self, root: &Path) -> Vec<PathBuf> {
        self.import_paths.iter().filter(|p| !p.disabled && !p.path.trim().is_empty()).map(|p| resolve(root, &p.path)).collect()
    }
}

/// A path from a collection file: relative to the root unless absolute.
pub fn resolve(root: &Path, path: &str) -> PathBuf {
    let p = Path::new(path.trim());
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        root.join(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::yaml;

    fn fixture(name: &str) -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/yaml/bruno").join(name);
        yaml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap().to_json()
    }

    #[test]
    fn reads_bruno_requests() {
        let doc = fixture("grpc_run-lifecycle-hooks_LotsOfGreetings.yml");
        let spec = GrpcRequestSpec::from_json(&doc["grpc"]).unwrap();
        assert_eq!(spec.url, "{{host}}");
        assert_eq!(spec.method, "/hello.HelloService/LotsOfGreetings");
        assert_eq!(spec.method_type, Some(MethodKind::ClientStreaming));
        assert_eq!(spec.messages().len(), 3);
        assert!(spec.messages()[0].contains("streamed-1"));

        let doc = fixture("grpc_subpath_ReflectionUnderSubpath.yml");
        let spec = GrpcRequestSpec::from_json(&doc["grpc"]).unwrap();
        let target = crate::grpc::GrpcTarget::parse(&spec.url).unwrap();
        let (svc, m) = crate::grpc::target::split_method(&spec.method).unwrap();
        assert_eq!(target.method_path(&svc, &m), "/Hello.Api/hello.HelloService/SayHello");
        assert_eq!(spec.method_type, Some(MethodKind::Unary));

        let spec = GrpcRequestSpec::from_json(&serde_json::json!({
            "url": "localhost:50051",
            "method": "/a.B/C",
            "protoFilePath": "protos/a.proto",
            "metadata": [{"name": "x", "value": "1"}, {"name": "y", "value": "2", "disabled": true}],
            "message": "{\"a\": 1}"
        }))
        .unwrap();
        assert_eq!(spec.enabled_metadata(), vec![("x".to_string(), "1".to_string())]);
        assert_eq!(spec.messages(), vec!["{\"a\": 1}"]);
        assert_eq!(spec.proto_file_path.as_deref(), Some("protos/a.proto"));
        let back = serde_json::to_value(&spec).unwrap();
        assert_eq!(back["metadata"][1]["disabled"], true);
        assert!(back["metadata"][0].get("disabled").is_none());
    }

    #[test]
    fn reads_protobuf_config() {
        let cfg = ProtobufConfig::from_json(&serde_json::json!({
            "protoFiles": [{"type": "file", "path": "protos/hello.proto"}, {"path": "../shared/x.proto"}],
            "importPaths": [{"path": "protos"}, {"path": "old", "disabled": true}]
        }))
        .unwrap();
        let root = Path::new("/c/col");
        assert_eq!(cfg.proto_files(root), vec![root.join("protos/hello.proto"), root.join("../shared/x.proto")]);
        assert_eq!(cfg.import_paths(root), vec![root.join("protos")]);
    }
}
