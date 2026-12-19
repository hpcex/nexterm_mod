//! Dynamic calls: protobuf JSON in, protobuf JSON out, for all four kinds of methods.
//!
//! [`start_call`] returns at once with a [`GrpcCall`]; the connection is made in the
//! background and reported as [`CallEvent::Connected`]. Every call ends with exactly one
//! [`CallEvent::Trailers`] (the server's status, or one made up for a non-gRPC response, a
//! cancel or the deadline) or [`CallEvent::Error`] (connection or protocol failure), after
//! which the event stream ends.
//!
//! JSON follows Bruno (protobufjs with `keepCase`, `defaults`, `longs: String`, `enums: String`)
//! by default: proto field names, fields with default values included, 64-bit integers as
//! strings, enums by name. Input accepts both proto and lowerCamelCase names.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use prost::Message;
use prost_reflect::{DeserializeOptions, DescriptorPool, DynamicMessage, MessageDescriptor, MethodDescriptor, ReflectMessage, SerializeOptions};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

use super::describe::{find_method, MethodKind};
use super::frame::Compression;
use super::metadata;
use super::status::GrpcStatus;
use super::target::GrpcTarget;
use super::transport::{self, Canceller, ConnectInfo, RawEvent, RawOptions, RawSender};
use crate::net::{Connector, TlsOptions};

/// How messages are written as JSON.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JsonOptions {
    /// `user_name` (as in the .proto, like Bruno) rather than `userName`.
    pub proto_field_names: bool,
    /// Include fields that have their default value.
    pub emit_defaults: bool,
}

impl Default for JsonOptions {
    fn default() -> Self {
        JsonOptions { proto_field_names: true, emit_defaults: true }
    }
}

#[derive(Clone)]
pub struct CallOptions {
    /// Sent as `grpc-timeout` and enforced here (DEADLINE_EXCEEDED); covers connecting too.
    pub deadline: Option<Duration>,
    /// Compression of the messages we send.
    pub compression: Compression,
    /// Certificates for `grpcs://` (ALPN is always `h2`).
    pub tls: TlsOptions,
    pub json: JsonOptions,
    /// Largest message accepted from the server (after decompression).
    pub max_message_size: usize,
    /// Overrides `:authority` (a `host` metadata entry does too).
    pub authority: Option<String>,
}

impl Default for CallOptions {
    fn default() -> Self {
        CallOptions {
            deadline: None,
            compression: Compression::Identity,
            tls: TlsOptions::default(),
            json: JsonOptions::default(),
            max_message_size: 64 << 20,
            authority: None,
        }
    }
}

impl CallOptions {
    pub(crate) fn raw(&self) -> RawOptions {
        RawOptions {
            deadline: self.deadline,
            compression: self.compression,
            tls: self.tls.clone(),
            max_message_size: self.max_message_size,
            authority: self.authority.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CallEvent {
    /// The connection is up (route, address, timing, TLS).
    Connected(ConnectInfo),
    /// Response headers (not sent for a trailers-only response).
    Headers { metadata: Vec<(String, String)> },
    /// A message from the server; `size` is its protobuf size in bytes.
    Message { json: Value, size: usize },
    /// The status that ended the call. Last event.
    Trailers(GrpcStatus),
    /// The call failed without a status (connection, TLS, protocol). Last event.
    Error { message: String },
}

impl CallEvent {
    pub fn is_final(&self) -> bool {
        matches!(self, CallEvent::Trailers(_) | CallEvent::Error { .. })
    }
}

/// A running call.
pub struct GrpcCall {
    sender: CallSender,
    events: CallEvents,
}

impl GrpcCall {
    pub fn method(&self) -> &MethodDescriptor {
        &self.sender.method
    }

    /// Sends one message (JSON of the input type). Unary and server-streaming calls take exactly
    /// one, and sending it also half-closes the request.
    pub async fn send(&self, json: &str) -> Result<usize> {
        self.sender.send(json).await
    }

    pub async fn send_message(&self, message: &DynamicMessage) -> Result<usize> {
        self.sender.send_message(message).await
    }

    /// Ends the request stream (half-close); the server's replies keep coming.
    pub fn close_send(&self) {
        self.sender.close_send()
    }

    pub fn cancel(&self) {
        self.sender.cancel()
    }

    pub async fn next_event(&mut self) -> Option<CallEvent> {
        self.events.next().await
    }

    /// Sending and receiving in separate tasks.
    pub fn split(self) -> (CallSender, CallEvents) {
        (self.sender, self.events)
    }
}

/// Sends on a call; clones share the call.
#[derive(Clone)]
pub struct CallSender {
    raw: RawSender,
    method: MethodDescriptor,
    single: bool,
    sent: Arc<AtomicBool>,
}

impl CallSender {
    pub fn method(&self) -> &MethodDescriptor {
        &self.method
    }

    pub async fn send(&self, json: &str) -> Result<usize> {
        let message = message_from_json(self.method.input(), json)?;
        self.send_message(&message).await
    }

    /// Returns the size of the encoded message.
    pub async fn send_message(&self, message: &DynamicMessage) -> Result<usize> {
        if message.descriptor() != self.method.input() {
            bail!("消息类型应为 {}，而不是 {}", self.method.input().full_name(), message.descriptor().full_name());
        }
        if self.single && self.sent.swap(true, Ordering::SeqCst) {
            bail!("{}调用只能发送一条消息", if self.method.is_server_streaming() { "服务端流" } else { "一元" });
        }
        let bytes = message.encode_to_vec();
        let result = self.raw.send(&bytes).await;
        if self.single {
            self.raw.close();
        }
        result.map(|_| bytes.len())
    }

    pub fn close_send(&self) {
        self.raw.close()
    }

    pub fn cancel(&self) {
        self.raw.cancel()
    }
}

/// What happens on a call, in order.
pub struct CallEvents {
    rx: mpsc::Receiver<RawEvent>,
    output: MessageDescriptor,
    json: JsonOptions,
    cancel: Canceller,
    done: bool,
}

impl CallEvents {
    /// The next event; `None` after the final one.
    pub async fn next(&mut self) -> Option<CallEvent> {
        if self.done {
            return None;
        }
        let event = match self.rx.recv().await {
            Some(e) => e,
            None => {
                self.done = true;
                return None;
            }
        };
        Some(match event {
            RawEvent::Connected(info) => CallEvent::Connected(*info),
            RawEvent::Headers(metadata) => CallEvent::Headers { metadata },
            RawEvent::Message(bytes) => match DynamicMessage::decode(self.output.clone(), bytes.as_ref()) {
                Ok(m) => CallEvent::Message { json: message_to_json_lossy(&m, &self.json), size: bytes.len() },
                Err(e) => {
                    // Like grpc-js: a reply we cannot read ends the call.
                    self.cancel.cancel();
                    self.done = true;
                    CallEvent::Error { message: format!("无法解析服务器返回的 {} 消息：{e}", self.output.full_name()) }
                }
            },
            RawEvent::Trailers(st) => {
                self.done = true;
                CallEvent::Trailers(st.resolve(Some(self.output.parent_pool()), &self.json))
            }
            RawEvent::Error(message) => {
                self.done = true;
                CallEvent::Error { message }
            }
        })
    }

    pub fn cancel(&self) {
        self.cancel.cancel();
    }
}

/// Starts a call of `method` (`/pkg.Service/Method`, `pkg.Service/Method` or
/// `pkg.Service.Method`). Fails here only for local problems (unknown method, bad metadata);
/// network failures arrive as events.
pub async fn start_call(
    connector: Arc<dyn Connector>,
    target: &GrpcTarget,
    pool: &DescriptorPool,
    method: &str,
    metadata: Vec<(String, String)>,
    opts: CallOptions,
) -> Result<GrpcCall> {
    let method = find_method(pool, method)?;
    let md = metadata::build(&metadata)?;
    let path = target.method_path(method.parent_service().full_name(), method.name());
    let (raw, rx) = transport::start_raw(connector, target.clone(), path, md, opts.raw());
    let cancel = raw.canceller();
    let single = !method.is_client_streaming();
    Ok(GrpcCall {
        events: CallEvents { rx, output: method.output(), json: opts.json, cancel, done: false },
        sender: CallSender { raw, method, single, sent: Arc::new(AtomicBool::new(false)) },
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivedMessage {
    pub json: Value,
    pub size: usize,
}

/// A whole call, collected.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<ConnectInfo>,
    pub headers: Vec<(String, String)>,
    pub messages: Vec<ReceivedMessage>,
    /// Set unless the call failed without a status.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<GrpcStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Messages handed to the request stream (when the call failed early, not all of them may
    /// have reached the server).
    pub sent: usize,
    pub elapsed_ms: f64,
}

/// Runs a call to the end: sends `messages` (unary and server-streaming use the first, or `{}`
/// when there is none), half-closes, and collects everything the server sends. Sending and
/// receiving run side by side, so bidi servers that answer as they go do not stall.
pub async fn invoke(
    connector: Arc<dyn Connector>,
    target: &GrpcTarget,
    pool: &DescriptorPool,
    method: &str,
    metadata: Vec<(String, String)>,
    messages: &[String],
    opts: CallOptions,
) -> Result<CallResult> {
    let desc = find_method(pool, method)?;
    // Check every message before connecting.
    let mut parsed = Vec::new();
    if desc.is_client_streaming() {
        for m in messages {
            parsed.push(message_from_json(desc.input(), m)?);
        }
    } else {
        parsed.push(message_from_json(desc.input(), messages.first().map(String::as_str).unwrap_or("{}"))?);
    }

    let started = Instant::now();
    let call = start_call(connector, target, pool, method, metadata, opts).await?;
    let (sender, mut events) = call.split();
    let send = async move {
        let mut sent = 0;
        for m in &parsed {
            if sender.send_message(m).await.is_err() {
                break;
            }
            sent += 1;
        }
        sender.close_send();
        sent
    };
    let receive = async move {
        let mut out = CallResult { connection: None, headers: Vec::new(), messages: Vec::new(), status: None, error: None, sent: 0, elapsed_ms: 0.0 };
        while let Some(event) = events.next().await {
            match event {
                CallEvent::Connected(info) => out.connection = Some(info),
                CallEvent::Headers { metadata } => out.headers = metadata,
                CallEvent::Message { json, size } => out.messages.push(ReceivedMessage { json, size }),
                CallEvent::Trailers(st) => out.status = Some(st),
                CallEvent::Error { message } => out.error = Some(message),
            }
        }
        out
    };
    let (sent, mut out) = tokio::join!(send, receive);
    out.sent = sent;
    out.elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    Ok(out)
}

/// One request, collected; see [`invoke`].
pub async fn unary(
    connector: Arc<dyn Connector>,
    target: &GrpcTarget,
    pool: &DescriptorPool,
    method: &str,
    metadata: Vec<(String, String)>,
    message: &str,
    opts: CallOptions,
) -> Result<CallResult> {
    invoke(connector, target, pool, method, metadata, &[message.to_string()], opts).await
}

/// Parses JSON (empty means `{}`) into a message of type `desc`.
pub fn message_from_json(desc: MessageDescriptor, json: &str) -> Result<DynamicMessage> {
    let text = if json.trim().is_empty() { "{}" } else { json };
    let mut de = serde_json::Deserializer::from_str(text);
    let message = DynamicMessage::deserialize_with_options(desc.clone(), &mut de, &DeserializeOptions::new()).map_err(|e| {
        if e.is_syntax() || e.is_eof() {
            anyhow!("消息不是有效的 JSON：{e}")
        } else {
            anyhow!("消息不符合 {}：{e}", desc.full_name())
        }
    })?;
    de.end().map_err(|e| anyhow!("消息不是有效的 JSON：{e}"))?;
    Ok(message)
}

pub fn message_to_json(message: &DynamicMessage, opts: &JsonOptions) -> Result<Value> {
    let so = SerializeOptions::new()
        .use_proto_field_name(opts.proto_field_names)
        .skip_default_fields(!opts.emit_defaults)
        .stringify_64_bit_integers(true)
        .use_enum_numbers(false);
    message.serialize_with_options(serde_json::value::Serializer, &so).map_err(|e| anyhow!("无法转换为 JSON：{e}"))
}

/// JSON, or when that is impossible (an `Any` of an unknown type) the text format with the
/// reason.
fn message_to_json_lossy(message: &DynamicMessage, opts: &JsonOptions) -> Value {
    match message_to_json(message, opts) {
        Ok(v) => v,
        Err(e) => serde_json::json!({ "@error": e.to_string(), "@text": message.to_text_format() }),
    }
}

impl MethodKind {
    pub fn of(method: &MethodDescriptor) -> MethodKind {
        match (method.is_client_streaming(), method.is_server_streaming()) {
            (false, false) => MethodKind::Unary,
            (true, false) => MethodKind::ClientStreaming,
            (false, true) => MethodKind::ServerStreaming,
            (true, true) => MethodKind::BidiStreaming,
        }
    }
}
