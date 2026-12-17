//! gRPC for the API workbench, without tonic at runtime.
//!
//! - [`target`]: the request URL (`grpc://`, `grpcs://`, `http(s)://`, bare `host:port`, with an
//!   optional path prefix), parsed the way Bruno does.
//! - [`transport`] (private): one HTTP/2 connection per call, dialed through a
//!   [`Connector`](crate::net::Connector) (TLS with ALPN `h2`, or h2c with prior knowledge), the
//!   5-byte message framing, `grpc-timeout`, gzip, headers / messages / trailers.
//! - Descriptors: [`reflection`] (server reflection `v1`, falling back to `v1alpha`) or
//!   [`protos`] (`.proto` files compiled in pure Rust by protox). Both give a
//!   [`DescriptorPool`](prost_reflect::DescriptorPool).
//! - [`describe`]: services and methods for the UI, a JSON Schema of a message type for editor
//!   completion, and an example message.
//! - [`call`]: dynamic calls of all four kinds with protobuf JSON in and out.
//! - [`spec`]: the OpenCollection `grpc` request block and the collection's `protobuf` config.

pub mod call;
pub mod describe;
mod frame;
mod metadata;
pub mod proto_import;
pub mod protos;
pub mod reflection;
pub mod spec;
pub mod status;
pub mod target;
mod transport;

#[cfg(test)]
pub(crate) mod tests;

pub use call::{invoke, message_from_json, message_to_json, start_call, unary, CallEvent, CallEvents, CallOptions, CallResult, CallSender, GrpcCall, JsonOptions, ReceivedMessage};
pub use describe::{example_message, find_method, list_services, message_schema, MethodInfo, MethodKind, ServiceInfo};
pub use frame::Compression;
pub use protos::{compile_protos, compile_sources};
pub use reflection::{reflect, ReflectionResult, ReflectionVersion};
pub use status::{status_name, GrpcStatus};
pub use target::GrpcTarget;
pub use transport::{ConnectInfo, ConnectTiming};

/// Re-exported so callers can hold descriptors without depending on prost-reflect themselves.
pub use prost_reflect::{DescriptorPool, MessageDescriptor, MethodDescriptor};
