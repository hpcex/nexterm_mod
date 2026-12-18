//! Server reflection: `grpc.reflection.v1.ServerReflection/ServerReflectionInfo`, falling back to
//! `v1alpha` (older servers) when the server answers v1 with an error status. Both versions have
//! the same messages; they are defined here with prost derive, so no protoc is needed.
//!
//! One bidi stream: list the services, ask for the file containing each one, then ask for every
//! dependency not received yet. The well-known types, and dependencies the server does not serve,
//! come from the bundled `google/protobuf` and `google/rpc` files.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Result};
use prost::Message;
use prost_reflect::DescriptorPool;
use prost_types::FileDescriptorProto;
use serde::Serialize;
use tokio::sync::mpsc;

use super::call::CallOptions;
use super::frame::Compression;
use super::metadata;
use super::status::{self, RawStatus};
use super::target::GrpcTarget;
use super::transport::{self, ConnectInfo, RawEvent, RawSender};
use crate::net::Connector;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReflectionVersion {
    V1,
    V1alpha,
}

impl ReflectionVersion {
    pub fn service(self) -> &'static str {
        match self {
            ReflectionVersion::V1 => "grpc.reflection.v1.ServerReflection",
            ReflectionVersion::V1alpha => "grpc.reflection.v1alpha.ServerReflection",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ReflectionResult {
    pub pool: DescriptorPool,
    pub version: ReflectionVersion,
    /// Services found (the reflection service itself left out), sorted.
    pub services: Vec<String>,
    /// Services the server listed but could not describe, and similar.
    pub warnings: Vec<String>,
    pub connection: Option<ConnectInfo>,
}

/// Fetches the server's descriptors. `opts.deadline` (default 30 s) covers each stream.
pub async fn reflect(connector: Arc<dyn Connector>, target: &GrpcTarget, metadata: Vec<(String, String)>, opts: CallOptions) -> Result<ReflectionResult> {
    let md = metadata::build(&metadata)?;
    let mut raw = opts.raw();
    raw.deadline = Some(opts.deadline.unwrap_or(Duration::from_secs(30)));
    raw.compression = Compression::Identity;

    let session = |version: ReflectionVersion| Session {
        connector: connector.clone(),
        target: target.clone(),
        path: target.method_path(version.service(), "ServerReflectionInfo"),
        metadata: md.clone(),
        opts: raw.clone(),
        stream: None,
        connection: None,
    };
    let v1_status = match run(session(ReflectionVersion::V1), ReflectionVersion::V1).await {
        Ok(r) => return Ok(r),
        Err(Failure::Status(st)) => st,
        Err(Failure::Other(e)) => return Err(e),
    };
    match run(session(ReflectionVersion::V1alpha), ReflectionVersion::V1alpha).await {
        Ok(r) => Ok(r),
        Err(Failure::Status(st)) => {
            // Report the v1 answer unless v1alpha has something more telling to say.
            let st = if st.code == status::UNIMPLEMENTED { v1_status } else { st };
            let mut msg = format!("服务器反射不可用：{}（{}）", status::status_name(st.code), st.code);
            if !st.message.is_empty() {
                msg.push('：');
                msg.push_str(&st.message);
            }
            if st.code == status::UNIMPLEMENTED {
                msg.push_str("。服务器可能没有开启反射，可以改用 .proto 文件");
            }
            Err(anyhow!(msg))
        }
        Err(Failure::Other(e)) => Err(e),
    }
}

enum Failure {
    /// The stream ended with a status.
    Status(RawStatus),
    Other(anyhow::Error),
}

impl From<anyhow::Error> for Failure {
    fn from(e: anyhow::Error) -> Self {
        Failure::Other(e)
    }
}

/// Requests and responses on a reflection stream. Some servers (tonic's among them) end the
/// stream with a status instead of answering with an `ErrorResponse`, e.g. NOT_FOUND for a file
/// they do not have; the next request then opens a new stream.
struct Session {
    connector: Arc<dyn Connector>,
    target: GrpcTarget,
    path: String,
    metadata: metadata::RequestMetadata,
    opts: transport::RawOptions,
    stream: Option<(RawSender, mpsc::Receiver<RawEvent>)>,
    connection: Option<ConnectInfo>,
}

impl Session {
    async fn ask(&mut self, request: MessageRequest) -> Result<MessageResponse, Failure> {
        let result = self.exchange(request).await;
        if result.is_err() {
            self.stream = None;
        }
        result
    }

    async fn exchange(&mut self, request: MessageRequest) -> Result<MessageResponse, Failure> {
        let (tx, rx) = self.stream.get_or_insert_with(|| {
            transport::start_raw(self.connector.clone(), self.target.clone(), self.path.clone(), self.metadata.clone(), self.opts.clone())
        });
        let req = ServerReflectionRequest { host: String::new(), message_request: Some(request) };
        // If the stream has already ended the reason is in the events.
        let _ = tx.send(&req.encode_to_vec()).await;
        loop {
            match rx.recv().await {
                Some(RawEvent::Connected(info)) => self.connection = Some(*info),
                Some(RawEvent::Headers(_)) => {}
                Some(RawEvent::Message(bytes)) => {
                    let resp = ServerReflectionResponse::decode(bytes.as_ref()).map_err(|e| anyhow!("无法解析服务器反射的响应：{e}"))?;
                    return resp.message_response.ok_or_else(|| Failure::Other(anyhow!("服务器反射返回了空响应")));
                }
                Some(RawEvent::Trailers(st)) if st.code == status::OK => return Err(Failure::Other(anyhow!("服务器反射在回答之前结束了调用"))),
                Some(RawEvent::Trailers(st)) => return Err(Failure::Status(st)),
                Some(RawEvent::Error(e)) => return Err(Failure::Other(anyhow!(e))),
                None => return Err(Failure::Other(anyhow!("服务器反射的调用意外结束"))),
            }
        }
    }

    fn close(&mut self) {
        if let Some((tx, _)) = &self.stream {
            tx.close();
        }
    }
}

async fn run(mut s: Session, version: ReflectionVersion) -> Result<ReflectionResult, Failure> {
    let listed = match s.ask(MessageRequest::ListServices("*".into())).await? {
        MessageResponse::ListServicesResponse(l) => l.service.into_iter().map(|s| s.name).collect::<Vec<_>>(),
        MessageResponse::ErrorResponse(e) => {
            return Err(Failure::Status(RawStatus::local(e.error_code, e.error_message)));
        }
        _ => return Err(Failure::Other(anyhow!("服务器反射对列出服务的请求返回了意外的响应"))),
    };

    let mut files: HashMap<String, FileDescriptorProto> = HashMap::new();
    let mut warnings = Vec::new();
    for service in listed.iter().filter(|s| !s.starts_with("grpc.reflection.")) {
        match s.ask(MessageRequest::FileContainingSymbol(service.clone())).await {
            Ok(MessageResponse::FileDescriptorResponse(r)) => add_files(&mut files, &r.file_descriptor_proto)?,
            Ok(MessageResponse::ErrorResponse(e)) => warnings.push(format!("无法获取服务 {service} 的描述：{}", e.error_message)),
            Ok(_) => warnings.push(format!("无法获取服务 {service} 的描述：意外的响应")),
            Err(Failure::Status(st)) => warnings.push(format!("无法获取服务 {service} 的描述：{} {}", status::status_name(st.code), st.message)),
            Err(e) => return Err(e),
        }
    }

    // Dependencies, until nothing is missing. The well-known types are taken from the bundled
    // copies without asking.
    let mut asked = BTreeSet::new();
    loop {
        let missing: BTreeSet<String> = files.values().flat_map(|f| f.dependency.iter()).filter(|d| !files.contains_key(*d)).cloned().collect();
        if missing.is_empty() {
            break;
        }
        for name in missing {
            if !name.starts_with("google/protobuf/") && asked.insert(name.clone()) {
                match s.ask(MessageRequest::FileByFilename(name.clone())).await {
                    Ok(MessageResponse::FileDescriptorResponse(r)) => add_files(&mut files, &r.file_descriptor_proto)?,
                    Ok(_) | Err(Failure::Status(_)) => {}
                    Err(e) => return Err(e),
                }
            }
            if let std::collections::hash_map::Entry::Vacant(slot) = files.entry(name) {
                let Some(f) = bundled_file(slot.key()) else {
                    return Err(Failure::Other(anyhow!("服务器反射没有提供依赖的文件 {}", slot.key())));
                };
                slot.insert(f);
            }
        }
    }
    s.close();

    let mut pool = DescriptorPool::new();
    pool.add_file_descriptor_protos(files.into_values()).map_err(|e| anyhow!("服务器反射返回的描述无效：{e}"))?;
    let mut services: Vec<String> = pool.services().map(|s| s.full_name().to_string()).filter(|n| !n.starts_with("grpc.reflection.")).collect();
    services.sort();
    for name in listed.iter().filter(|s| !s.starts_with("grpc.reflection.")) {
        if !services.contains(name) && !warnings.iter().any(|w| w.contains(name.as_str())) {
            warnings.push(format!("服务器列出了服务 {name}，但描述中没有它"));
        }
    }
    Ok(ReflectionResult { pool, version, services, warnings, connection: s.connection })
}

fn add_files(files: &mut HashMap<String, FileDescriptorProto>, encoded: &[Vec<u8>]) -> Result<()> {
    for bytes in encoded {
        let fd = FileDescriptorProto::decode(bytes.as_slice()).map_err(|e| anyhow!("无法解析服务器反射返回的文件描述：{e}"))?;
        files.entry(fd.name().to_string()).or_insert(fd);
    }
    Ok(())
}

/// Well-known types and `google/rpc/*.proto` for servers that leave them out.
fn bundled_file(name: &str) -> Option<FileDescriptorProto> {
    DescriptorPool::global()
        .get_file_by_name(name)
        .or_else(|| status::rpc_pool().get_file_by_name(name))
        .map(|f| f.file_descriptor_proto().clone())
}

// grpc/reflection/v1/reflection.proto (v1alpha is identical apart from the package).

#[derive(Clone, PartialEq, Message)]
pub(crate) struct ServerReflectionRequest {
    #[prost(string, tag = "1")]
    pub host: String,
    #[prost(oneof = "MessageRequest", tags = "3, 4, 5, 6, 7")]
    pub message_request: Option<MessageRequest>,
}

#[derive(Clone, PartialEq, prost::Oneof)]
pub(crate) enum MessageRequest {
    #[prost(string, tag = "3")]
    FileByFilename(String),
    #[prost(string, tag = "4")]
    FileContainingSymbol(String),
    #[prost(message, tag = "5")]
    FileContainingExtension(ExtensionRequest),
    #[prost(string, tag = "6")]
    AllExtensionNumbersOfType(String),
    #[prost(string, tag = "7")]
    ListServices(String),
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct ExtensionRequest {
    #[prost(string, tag = "1")]
    pub containing_type: String,
    #[prost(int32, tag = "2")]
    pub extension_number: i32,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct ServerReflectionResponse {
    #[prost(string, tag = "1")]
    pub valid_host: String,
    #[prost(message, optional, tag = "2")]
    pub original_request: Option<ServerReflectionRequest>,
    #[prost(oneof = "MessageResponse", tags = "4, 5, 6, 7")]
    pub message_response: Option<MessageResponse>,
}

#[derive(Clone, PartialEq, prost::Oneof)]
#[allow(clippy::enum_variant_names)]
pub(crate) enum MessageResponse {
    #[prost(message, tag = "4")]
    FileDescriptorResponse(FileDescriptorResponse),
    #[prost(message, tag = "5")]
    AllExtensionNumbersResponse(ExtensionNumberResponse),
    #[prost(message, tag = "6")]
    ListServicesResponse(ListServiceResponse),
    #[prost(message, tag = "7")]
    ErrorResponse(ErrorResponse),
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct FileDescriptorResponse {
    #[prost(bytes = "vec", repeated, tag = "1")]
    pub file_descriptor_proto: Vec<Vec<u8>>,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct ExtensionNumberResponse {
    #[prost(string, tag = "1")]
    pub base_type_name: String,
    #[prost(int32, repeated, tag = "2")]
    pub extension_number: Vec<i32>,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct ListServiceResponse {
    #[prost(message, repeated, tag = "1")]
    pub service: Vec<ServiceResponse>,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct ServiceResponse {
    #[prost(string, tag = "1")]
    pub name: String,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct ErrorResponse {
    #[prost(int32, tag = "1")]
    pub error_code: i32,
    #[prost(string, tag = "2")]
    pub error_message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wire format matches the real reflection.proto (checked against tonic-reflection's
    /// generated types).
    #[test]
    fn messages_match_reflection_proto() {
        use tonic_reflection::pb::v1 as pb;
        let ours = ServerReflectionRequest { host: "h".into(), message_request: Some(MessageRequest::FileContainingSymbol("a.B".into())) };
        let theirs = pb::ServerReflectionRequest::decode(ours.encode_to_vec().as_slice()).unwrap();
        assert_eq!(theirs.host, "h");
        assert_eq!(theirs.message_request, Some(pb::server_reflection_request::MessageRequest::FileContainingSymbol("a.B".into())));

        let theirs = pb::ServerReflectionResponse {
            valid_host: String::new(),
            original_request: None,
            message_response: Some(pb::server_reflection_response::MessageResponse::ListServicesResponse(pb::ListServiceResponse {
                service: vec![pb::ServiceResponse { name: "x.Y".into() }],
            })),
        };
        let ours = ServerReflectionResponse::decode(theirs.encode_to_vec().as_slice()).unwrap();
        assert_eq!(ours.message_response, Some(MessageResponse::ListServicesResponse(ListServiceResponse { service: vec![ServiceResponse { name: "x.Y".into() }] })));

        let theirs = pb::ServerReflectionResponse {
            valid_host: String::new(),
            original_request: None,
            message_response: Some(pb::server_reflection_response::MessageResponse::ErrorResponse(pb::ErrorResponse { error_code: 5, error_message: "nope".into() })),
        };
        let ours = ServerReflectionResponse::decode(theirs.encode_to_vec().as_slice()).unwrap();
        assert_eq!(ours.message_response, Some(MessageResponse::ErrorResponse(ErrorResponse { error_code: 5, error_message: "nope".into() })));
    }

    #[test]
    fn bundles_well_known_and_rpc_files() {
        assert!(bundled_file("google/protobuf/timestamp.proto").is_some());
        assert!(bundled_file("google/rpc/error_details.proto").is_some());
        assert!(bundled_file("acme/nope.proto").is_none());
    }
}
