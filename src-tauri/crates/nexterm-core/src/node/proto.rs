//! Plaintext frames of the remote node stream protocol (design doc 6.1 / 6.2).
//!
//! Over the relay every decrypted `remote_crypto::Session` payload is one frame:
//!
//! ```text
//! [kind u8][stream u32 BE][payload]
//! ```
//!
//! Stream 0 is the control channel; logical streams use ids allocated by the side that
//! opens them (controller: odd ids from 1, node: even ids from 2). Which kinds belong to
//! which channel is fixed (see [`Kind::is_control`]) and checked by [`decode`].
//!
//! | kind | value | stream | payload |
//! |---|---|---|---|
//! | `HELLO` | 0x01 | 0 | JSON [`Hello`] |
//! | `RPC` | 0x04 | 0 | JSON [`RpcRequest`] |
//! | `RPC_RES` | 0x05 | 0 | JSON [`RpcResponse`] |
//! | `PING` | 0x06 | 0 | u64 BE timestamp |
//! | `PONG` | 0x07 | 0 | the PING payload echoed |
//! | `TRUST` | 0x08 | 0 | JSON [`Trust`] |
//! | `OPEN` | 0x10 | n | JSON [`OpenRequest`] |
//! | `OPEN_OK` | 0x11 | n | JSON [`OpenOk`] |
//! | `OPEN_ERR` | 0x12 | n | JSON [`OpenErr`] |
//! | `CTRL` | 0x13 | n | JSON [`Ctrl`] |
//! | `DATA` | 0x20 | n | bytes, at most [`MAX_DATA`] |
//! | `CREDIT` | 0x21 | n | u32 BE: bytes consumed since the last CREDIT |
//! | `EOF` | 0x22 | n | empty: half close |
//! | `CLOSE` | 0x23 | n | empty or JSON [`CloseInfo`]: immediate close |
//!
//! Everything here is pure; the multiplexer is in `mux.rs`.

use std::fmt;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::models::{EnvVar, ProxyConfig, SerialConfig};

/// Protocol version carried in [`Hello::proto`].
pub const PROTO_VERSION: u32 = 1;
/// Frame header size: kind + stream id.
pub const HEADER_LEN: usize = 5;
/// Largest DATA payload.
pub const MAX_DATA: usize = 64 * 1024;
/// The control channel's stream id.
pub const CONTROL_STREAM: u32 = 0;

/// Frame kinds; the numeric values are the wire format.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Kind {
    Hello = 0x01,
    Rpc = 0x04,
    RpcRes = 0x05,
    Ping = 0x06,
    Pong = 0x07,
    Trust = 0x08,
    Open = 0x10,
    OpenOk = 0x11,
    OpenErr = 0x12,
    Ctrl = 0x13,
    Data = 0x20,
    Credit = 0x21,
    Eof = 0x22,
    Close = 0x23,
}

impl Kind {
    pub fn from_u8(v: u8) -> Option<Kind> {
        Some(match v {
            0x01 => Kind::Hello,
            0x04 => Kind::Rpc,
            0x05 => Kind::RpcRes,
            0x06 => Kind::Ping,
            0x07 => Kind::Pong,
            0x08 => Kind::Trust,
            0x10 => Kind::Open,
            0x11 => Kind::OpenOk,
            0x12 => Kind::OpenErr,
            0x13 => Kind::Ctrl,
            0x20 => Kind::Data,
            0x21 => Kind::Credit,
            0x22 => Kind::Eof,
            0x23 => Kind::Close,
            _ => return None,
        })
    }

    /// True for kinds that travel on the control channel (stream 0); the others need a
    /// logical stream id.
    pub fn is_control(self) -> bool {
        (self as u8) < 0x10
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtoError {
    TooShort(usize),
    UnknownKind(u8),
    /// A control kind on a logical stream, or a stream kind on stream 0.
    WrongStream(Kind, u32),
    DataTooLarge(usize),
    BadPayload(Kind, String),
    BadOpen(String),
}

impl fmt::Display for ProtoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProtoError::TooShort(n) => write!(f, "帧太短（{} 字节）", n),
            ProtoError::UnknownKind(k) => write!(f, "未知的帧类型 0x{:02x}", k),
            ProtoError::WrongStream(k, s) => write!(f, "帧类型 {:?} 不能用于流 {}", k, s),
            ProtoError::DataTooLarge(n) => write!(f, "数据帧过大（{} 字节）", n),
            ProtoError::BadPayload(k, e) => write!(f, "{:?} 帧内容无效：{}", k, e),
            ProtoError::BadOpen(e) => write!(f, "打开请求无效：{}", e),
        }
    }
}

impl std::error::Error for ProtoError {}

/// A decoded frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: Kind,
    pub stream: u32,
    pub payload: Vec<u8>,
}

/// Encode one frame.
pub fn encode(kind: Kind, stream: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER_LEN + payload.len());
    out.push(kind as u8);
    out.extend_from_slice(&stream.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// Encode a frame with a JSON payload.
pub fn encode_json<T: Serialize>(kind: Kind, stream: u32, value: &T) -> Vec<u8> {
    // Serializing our own plain structs cannot fail.
    let body = serde_json::to_vec(value).unwrap_or_default();
    encode(kind, stream, &body)
}

/// Decode one frame, taking ownership to avoid copying the payload.
pub fn decode(mut buf: Vec<u8>) -> Result<Frame, ProtoError> {
    if buf.len() < HEADER_LEN {
        return Err(ProtoError::TooShort(buf.len()));
    }
    let kind = Kind::from_u8(buf[0]).ok_or(ProtoError::UnknownKind(buf[0]))?;
    let stream = u32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]);
    if kind.is_control() != (stream == CONTROL_STREAM) {
        return Err(ProtoError::WrongStream(kind, stream));
    }
    let payload = buf.split_off(HEADER_LEN);
    match kind {
        Kind::Data if payload.len() > MAX_DATA => return Err(ProtoError::DataTooLarge(payload.len())),
        Kind::Data if payload.is_empty() => return Err(ProtoError::BadPayload(kind, "空数据帧".into())),
        Kind::Ping | Kind::Pong if payload.len() != 8 => {
            return Err(ProtoError::BadPayload(kind, format!("长度应为 8，实际 {}", payload.len())))
        }
        Kind::Credit if payload.len() != 4 => {
            return Err(ProtoError::BadPayload(kind, format!("长度应为 4，实际 {}", payload.len())))
        }
        Kind::Eof if !payload.is_empty() => return Err(ProtoError::BadPayload(kind, "应为空".into())),
        _ => {}
    }
    Ok(Frame { kind, stream, payload })
}

/// Parse a JSON payload of `kind`.
pub fn parse_json<T: DeserializeOwned>(kind: Kind, payload: &[u8]) -> Result<T, ProtoError> {
    serde_json::from_slice(payload).map_err(|e| ProtoError::BadPayload(kind, e.to_string()))
}

pub fn encode_u64(v: u64) -> [u8; 8] {
    v.to_be_bytes()
}

pub fn decode_u64(kind: Kind, payload: &[u8]) -> Result<u64, ProtoError> {
    let b: [u8; 8] = payload
        .try_into()
        .map_err(|_| ProtoError::BadPayload(kind, format!("长度应为 8，实际 {}", payload.len())))?;
    Ok(u64::from_be_bytes(b))
}

pub fn encode_credit(n: u32) -> [u8; 4] {
    n.to_be_bytes()
}

pub fn decode_credit(payload: &[u8]) -> Result<u32, ProtoError> {
    let b: [u8; 4] = payload
        .try_into()
        .map_err(|_| ProtoError::BadPayload(Kind::Credit, format!("长度应为 4，实际 {}", payload.len())))?;
    Ok(u32::from_be_bytes(b))
}

// ---- JSON payloads ----

/// HELLO: what the node is and what this controller may do there.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub proto: u32,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub arch: String,
    #[serde(default)]
    pub hostname: String,
    /// "tcp" / "serial" / "adb" / "pty" / "files".
    #[serde(default)]
    pub caps: Vec<String>,
    /// Summary of the policy for this device (shape owned by the policy module).
    #[serde(default)]
    pub policy: serde_json::Value,
}

/// TRUST: device credentials handed out after a password login (base64 strings).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Trust {
    pub device_id: String,
    pub device_key: String,
}

/// OPEN: what the node should connect the new stream to.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum OpenRequest {
    #[serde(rename_all = "camelCase")]
    Tcp {
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proxy: Option<ProxyConfig>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Serial {
        port: String,
        #[serde(default)]
        serial: SerialConfig,
    },
    /// The node's own adb server (127.0.0.1:5037).
    Adb,
    Files { request: super::files::FileStream },
    #[serde(rename_all = "camelCase")]
    Pty {
        /// "default" (the node's usual shell) | "powershell" | "cmd" | "wsl" | "gitbash" | "bash" | "custom"
        shell: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        startup_command: Option<String>,
        #[serde(default)]
        env: Vec<EnvVar>,
        #[serde(default = "default_cols")]
        cols: u16,
        #[serde(default = "default_rows")]
        rows: u16,
        #[serde(default)]
        shell_integration: bool,
    },
}

fn default_cols() -> u16 {
    80
}

fn default_rows() -> u16 {
    24
}

/// Shells a `pty` OPEN may name.
pub const PTY_SHELLS: &[&str] = &["default", "powershell", "cmd", "wsl", "gitbash", "bash", "custom"];

impl OpenRequest {
    /// Short name of the request type ("tcp", "serial", "adb", "pty", "files"), as in `Hello::caps`.
    pub fn type_name(&self) -> &'static str {
        match self {
            OpenRequest::Tcp { .. } => "tcp",
            OpenRequest::Serial { .. } => "serial",
            OpenRequest::Adb => "adb",
            OpenRequest::Files { .. } => "files",
            OpenRequest::Pty { .. } => "pty",
        }
    }

    /// Structural checks every node applies before looking at its policy.
    pub fn validate(&self) -> Result<(), ProtoError> {
        let bad = |m: &str| Err(ProtoError::BadOpen(m.to_string()));
        match self {
            OpenRequest::Tcp { host, port, proxy, .. } => {
                if host.trim().is_empty() {
                    return bad("主机为空");
                }
                if *port == 0 {
                    return bad("端口不能为 0");
                }
                if let Some(p) = proxy {
                    if p.kind.eq_ignore_ascii_case("command") {
                        return bad("经节点连接时不能使用 ProxyCommand");
                    }
                }
                Ok(())
            }
            OpenRequest::Serial { port, .. } => {
                if port.trim().is_empty() {
                    return bad("串口为空");
                }
                Ok(())
            }
            OpenRequest::Adb | OpenRequest::Files { .. } => Ok(()),
            OpenRequest::Pty { shell, command, cols, rows, .. } => {
                if !PTY_SHELLS.contains(&shell.as_str()) {
                    return Err(ProtoError::BadOpen(format!("不支持的 Shell：{}", shell)));
                }
                if shell == "custom" && command.as_deref().map_or(true, |c| c.trim().is_empty()) {
                    return bad("自定义 Shell 没有命令");
                }
                if *cols == 0 || *rows == 0 {
                    return bad("终端尺寸无效");
                }
                Ok(())
            }
        }
    }
}

/// Parse and validate an OPEN payload.
pub fn decode_open(payload: &[u8]) -> Result<OpenRequest, ProtoError> {
    let req: OpenRequest =
        serde_json::from_slice(payload).map_err(|e| ProtoError::BadOpen(e.to_string()))?;
    req.validate()?;
    Ok(req)
}

/// OPEN_OK.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct OpenOk {
    #[serde(default)]
    pub info: serde_json::Value,
}

/// OPEN_ERR. Codes in use: see the associated constants.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OpenErr {
    pub code: String,
    #[serde(default)]
    pub message: String,
}

impl OpenErr {
    pub const BAD_REQUEST: &'static str = "bad_request";
    pub const UNSUPPORTED: &'static str = "unsupported";
    pub const DENIED: &'static str = "denied";
    pub const CONNECT_FAILED: &'static str = "connect_failed";
    pub const TIMEOUT: &'static str = "timeout";
    pub const NO_ADB: &'static str = "no_adb";
    pub const PROTOCOL: &'static str = "protocol";

    pub fn new(code: &str, message: impl Into<String>) -> Self {
        OpenErr { code: code.to_string(), message: message.into() }
    }
}

impl fmt::Display for OpenErr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.message.is_empty() {
            write!(f, "{}", self.code)
        } else {
            write!(f, "{}", self.message)
        }
    }
}

impl std::error::Error for OpenErr {}

/// CTRL: per-stream out-of-band messages. Unknown `t` values decode as `Other` so newer
/// peers can add messages without breaking older ones.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Ctrl {
    Resize { cols: u16, rows: u16 },
    Exit { code: i32 },
    #[serde(other)]
    Other,
}

/// RPC on the control channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RpcRequest {
    pub rid: u64,
    pub op: String,
    #[serde(default)]
    pub args: serde_json::Value,
}

/// RPC_RES: `data` when `ok`, otherwise `error`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RpcResponse {
    pub rid: u64,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RpcResponse {
    pub fn from_result(rid: u64, r: Result<serde_json::Value, String>) -> Self {
        match r {
            Ok(v) => RpcResponse { rid, ok: true, data: Some(v), error: None },
            Err(e) => RpcResponse { rid, ok: false, data: None, error: Some(e) },
        }
    }
}

/// CLOSE payload (optional).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CloseInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// CLOSE payload bytes: empty without a message.
pub fn encode_close(message: Option<&str>) -> Vec<u8> {
    match message {
        None => Vec::new(),
        Some(m) => serde_json::to_vec(&CloseInfo { message: Some(m.to_string()) }).unwrap_or_default(),
    }
}

/// The message of a CLOSE payload (empty payload: none).
pub fn decode_close(payload: &[u8]) -> Result<Option<String>, ProtoError> {
    if payload.is_empty() {
        return Ok(None);
    }
    Ok(parse_json::<CloseInfo>(Kind::Close, payload)?.message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ALL: &[Kind] = &[
        Kind::Hello,
        Kind::Rpc,
        Kind::RpcRes,
        Kind::Ping,
        Kind::Pong,
        Kind::Trust,
        Kind::Open,
        Kind::OpenOk,
        Kind::OpenErr,
        Kind::Ctrl,
        Kind::Data,
        Kind::Credit,
        Kind::Eof,
        Kind::Close,
    ];

    #[test]
    fn kind_values_round_trip_and_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for k in ALL {
            assert!(seen.insert(*k as u8));
            assert_eq!(Kind::from_u8(*k as u8), Some(*k));
        }
        assert_eq!(Kind::from_u8(0), None);
        // 0x02 / 0x03 are retired and stay unused.
        assert_eq!(Kind::from_u8(0x02), None);
        assert_eq!(Kind::from_u8(0x03), None);
        assert_eq!(Kind::from_u8(0xff), None);
        assert!(Kind::Ping.is_control() && !Kind::Open.is_control() && !Kind::Data.is_control());
    }

    #[test]
    fn frame_round_trip() {
        let f = encode(Kind::Data, 0x01020304, b"hello");
        assert_eq!(&f[..5], &[0x20, 1, 2, 3, 4]);
        let d = decode(f).unwrap();
        assert_eq!(d, Frame { kind: Kind::Data, stream: 0x01020304, payload: b"hello".to_vec() });

        let d = decode(encode(Kind::Ping, 0, &encode_u64(42))).unwrap();
        assert_eq!(decode_u64(Kind::Ping, &d.payload).unwrap(), 42);
        let d = decode(encode(Kind::Credit, 7, &encode_credit(65536))).unwrap();
        assert_eq!(decode_credit(&d.payload).unwrap(), 65536);
        let d = decode(encode(Kind::Eof, 7, &[])).unwrap();
        assert!(d.payload.is_empty());
        let max = vec![9u8; MAX_DATA];
        assert_eq!(decode(encode(Kind::Data, 3, &max)).unwrap().payload.len(), MAX_DATA);
    }

    #[test]
    fn malformed_frames_are_rejected() {
        assert_eq!(decode(vec![]), Err(ProtoError::TooShort(0)));
        assert_eq!(decode(vec![0x20, 0, 0, 1]), Err(ProtoError::TooShort(4)));
        assert_eq!(decode(vec![0x7f, 0, 0, 0, 1]), Err(ProtoError::UnknownKind(0x7f)));
        assert!(matches!(decode(encode(Kind::Data, 0, b"x")), Err(ProtoError::WrongStream(..))));
        assert!(matches!(decode(encode(Kind::Ping, 5, &encode_u64(1))), Err(ProtoError::WrongStream(..))));
        assert!(matches!(decode(encode(Kind::Data, 1, &vec![0; MAX_DATA + 1])), Err(ProtoError::DataTooLarge(_))));
        assert!(matches!(decode(encode(Kind::Data, 1, &[])), Err(ProtoError::BadPayload(..))));
        assert!(matches!(decode(encode(Kind::Ping, 0, &[1, 2])), Err(ProtoError::BadPayload(..))));
        assert!(matches!(decode(encode(Kind::Credit, 1, &[1, 2, 3])), Err(ProtoError::BadPayload(..))));
        assert!(matches!(decode(encode(Kind::Eof, 1, b"x")), Err(ProtoError::BadPayload(..))));
        assert!(decode_u64(Kind::Pong, &[0; 7]).is_err());
        assert!(decode_credit(&[0; 5]).is_err());
        assert!(parse_json::<Hello>(Kind::Hello, b"{not json").is_err());
        assert!(decode_close(b"[1]").is_err());
    }

    #[test]
    fn open_requests_round_trip() {
        let reqs = vec![
            OpenRequest::Tcp {
                host: "10.0.0.5".into(),
                port: 22,
                proxy: Some(ProxyConfig { kind: "socks5".into(), host: "p".into(), port: 1080, ..Default::default() }),
                timeout_ms: Some(15000),
            },
            OpenRequest::Serial { port: "/dev/ttyUSB0".into(), serial: SerialConfig::default() },
            OpenRequest::Adb,
            OpenRequest::Pty {
                shell: "bash".into(),
                command: None,
                cwd: Some("/home".into()),
                startup_command: Some("ls".into()),
                env: vec![EnvVar { name: "A".into(), value: "1".into() }],
                cols: 120,
                rows: 30,
                shell_integration: true,
            },
        ];
        for r in reqs {
            let f = decode(encode_json(Kind::Open, 1, &r)).unwrap();
            assert_eq!(decode_open(&f.payload).unwrap(), r);
        }
    }

    #[test]
    fn open_request_wire_format_matches_design() {
        let r = decode_open(br#"{"type":"tcp","host":"h","port":22,"timeoutMs":15000}"#).unwrap();
        assert_eq!(r, OpenRequest::Tcp { host: "h".into(), port: 22, proxy: None, timeout_ms: Some(15000) });
        let r = decode_open(br#"{"type":"adb"}"#).unwrap();
        assert_eq!(r.type_name(), "adb");
        let r = decode_open(
            br#"{"type":"pty","shell":"powershell","env":[{"name":"X","value":"y"}],"shellIntegration":true}"#,
        )
        .unwrap();
        match r {
            OpenRequest::Pty { cols, rows, shell_integration, env, .. } => {
                assert_eq!((cols, rows), (80, 24));
                assert!(shell_integration);
                assert_eq!(env[0].name, "X");
            }
            _ => panic!(),
        }
        let v = serde_json::to_value(OpenRequest::Serial { port: "COM3".into(), serial: SerialConfig::default() }).unwrap();
        assert_eq!(v["type"], "serial");
        assert_eq!(v["serial"]["baudRate"], 115200);
    }

    #[test]
    fn invalid_open_requests_are_rejected() {
        let bad: &[&[u8]] = &[
            br#"{"type":"tcp","host":"h","port":22,"proxy":{"kind":"command","command":"nc %h %p"}}"#,
            br#"{"type":"tcp","host":"h","port":22,"proxy":{"kind":"Command"}}"#,
            br#"{"type":"tcp","host":"","port":22}"#,
            br#"{"type":"tcp","host":"h","port":0}"#,
            br#"{"type":"tcp","host":"h","port":70000}"#,
            br#"{"type":"tcp","host":"h"}"#,
            br#"{"type":"serial","port":" "}"#,
            br#"{"type":"pty","shell":"zsh"}"#,
            br#"{"type":"pty","shell":"custom"}"#,
            br#"{"type":"pty","shell":"cmd","cols":0}"#,
            br#"{"type":"ftp"}"#,
            br#"{"host":"h","port":1}"#,
            b"null",
            b"",
        ];
        for b in bad {
            assert!(matches!(decode_open(b), Err(ProtoError::BadOpen(_))), "{}", String::from_utf8_lossy(b));
        }
        let e = decode_open(br#"{"type":"tcp","host":"h","port":22,"proxy":{"kind":"command"}}"#).unwrap_err();
        assert!(e.to_string().contains("ProxyCommand"));
        // A socks proxy is fine.
        assert!(decode_open(br#"{"type":"tcp","host":"h","port":22,"proxy":{"kind":"socks5","host":"p","port":1}}"#).is_ok());
    }

    #[test]
    fn control_payloads_round_trip() {
        let c = Ctrl::Resize { cols: 100, rows: 40 };
        assert_eq!(serde_json::to_value(&c).unwrap(), json!({"t":"resize","cols":100,"rows":40}));
        assert_eq!(parse_json::<Ctrl>(Kind::Ctrl, br#"{"t":"exit","code":-1}"#).unwrap(), Ctrl::Exit { code: -1 });
        assert_eq!(parse_json::<Ctrl>(Kind::Ctrl, br#"{"t":"agent","state":"busy"}"#).unwrap(), Ctrl::Other);
        assert!(parse_json::<Ctrl>(Kind::Ctrl, br#"{"t":"resize","cols":"x"}"#).is_err());

        let e = OpenErr::new(OpenErr::NO_ADB, "节点上没有 adb");
        assert_eq!(parse_json::<OpenErr>(Kind::OpenErr, &serde_json::to_vec(&e).unwrap()).unwrap(), e);
        assert_eq!(e.to_string(), "节点上没有 adb");

        let rq = RpcRequest { rid: 7, op: "serial.list".into(), args: json!({}) };
        assert_eq!(parse_json::<RpcRequest>(Kind::Rpc, &serde_json::to_vec(&rq).unwrap()).unwrap(), rq);
        assert_eq!(parse_json::<RpcRequest>(Kind::Rpc, br#"{"rid":1,"op":"node.info"}"#).unwrap().args, json!(null));
        let rs = RpcResponse::from_result(7, Err("x".into()));
        assert_eq!(serde_json::to_value(&rs).unwrap(), json!({"rid":7,"ok":false,"error":"x"}));
        let rs = RpcResponse::from_result(8, Ok(json!([1])));
        assert_eq!(parse_json::<RpcResponse>(Kind::RpcRes, &serde_json::to_vec(&rs).unwrap()).unwrap(), rs);

        let h = Hello { proto: PROTO_VERSION, hostname: "box".into(), caps: vec!["tcp".into()], ..Default::default() };
        assert_eq!(parse_json::<Hello>(Kind::Hello, &serde_json::to_vec(&h).unwrap()).unwrap(), h);
        let t = Trust { device_id: "aa".into(), device_key: "bb".into() };
        assert_eq!(serde_json::to_value(&t).unwrap(), json!({"deviceId":"aa","deviceKey":"bb"}));

        assert_eq!(decode_close(&encode_close(None)).unwrap(), None);
        assert_eq!(decode_close(&encode_close(Some("坏了"))).unwrap().as_deref(), Some("坏了"));
        assert_eq!(decode_close(b"{}").unwrap(), None);
    }
}
