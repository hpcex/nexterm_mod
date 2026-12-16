//! Length-prefixed messages (`[compressed u8][length u32 BE][message]`), message compression and
//! the `grpc-timeout` header.

use std::io::{Read, Write};
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use bytes::{Buf, BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};

/// Compression of the messages we send. Received messages may use any encoding we announce in
/// `grpc-accept-encoding` (gzip, deflate).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Compression {
    #[default]
    Identity,
    Gzip,
}

impl Compression {
    pub fn header(self) -> Option<&'static str> {
        match self {
            Compression::Identity => None,
            Compression::Gzip => Some("gzip"),
        }
    }
}

/// What we can decode, for `grpc-accept-encoding`.
pub const ACCEPT_ENCODING: &str = "gzip,deflate";

/// One framed message, compressed when asked.
pub fn encode_frame(message: &[u8], compression: Compression) -> Result<Bytes> {
    let (flag, payload): (u8, std::borrow::Cow<[u8]>) = match compression {
        Compression::Identity => (0, message.into()),
        Compression::Gzip => {
            let mut enc = flate2::write::GzEncoder::new(Vec::with_capacity(message.len() / 2 + 16), flate2::Compression::default());
            enc.write_all(message)?;
            (1, enc.finish()?.into())
        }
    };
    let len = u32::try_from(payload.len()).map_err(|_| anyhow!("消息过大（{} 字节）", payload.len()))?;
    let mut out = BytesMut::with_capacity(5 + payload.len());
    out.put_u8(flag);
    out.put_u32(len);
    out.put_slice(&payload);
    Ok(out.freeze())
}

/// Splits the response body into messages; frames may arrive in any number of pieces.
pub struct FrameDecoder {
    buf: BytesMut,
    max: usize,
}

impl FrameDecoder {
    pub fn new(max_message_size: usize) -> Self {
        Self { buf: BytesMut::new(), max: max_message_size }
    }

    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    /// The next complete message: whether it is compressed, and its bytes.
    pub fn next_frame(&mut self) -> Result<Option<(bool, Bytes)>> {
        if self.buf.len() < 5 {
            return Ok(None);
        }
        let flag = self.buf[0];
        if flag > 1 {
            bail!("无效的 gRPC 消息帧（压缩标志为 {flag}）");
        }
        let len = u32::from_be_bytes([self.buf[1], self.buf[2], self.buf[3], self.buf[4]]) as usize;
        if len > self.max {
            bail!("消息过大：{len} 字节，超过上限 {} 字节", self.max);
        }
        if self.buf.len() < 5 + len {
            self.buf.reserve(5 + len - self.buf.len());
            return Ok(None);
        }
        self.buf.advance(5);
        Ok(Some((flag == 1, self.buf.split_to(len).freeze())))
    }

    /// Bytes of an unfinished frame.
    pub fn pending(&self) -> usize {
        self.buf.len()
    }
}

/// Decompresses a message flagged as compressed, with the encoding from `grpc-encoding`.
pub fn decompress(encoding: Option<&str>, data: &[u8], max: usize) -> Result<Bytes> {
    let mut out = Vec::new();
    let limit = max as u64 + 1;
    match encoding.map(|e| e.trim().to_ascii_lowercase()).as_deref() {
        Some("gzip") => {
            flate2::read::GzDecoder::new(data).take(limit).read_to_end(&mut out).map_err(|e| anyhow!("解压 gzip 消息失败：{e}"))?;
        }
        Some("deflate") => {
            flate2::read::ZlibDecoder::new(data).take(limit).read_to_end(&mut out).map_err(|e| anyhow!("解压 deflate 消息失败：{e}"))?;
        }
        Some("identity") | None => bail!("服务器发送了压缩的消息，但没有说明压缩方式（grpc-encoding）"),
        Some(other) => bail!("不支持的消息压缩方式：{other}"),
    }
    if out.len() > max {
        bail!("消息解压后超过上限 {max} 字节");
    }
    Ok(Bytes::from(out))
}

/// `grpc-timeout`: at most 8 digits and a unit, the finest unit that fits (rounded up).
pub fn encode_timeout(d: Duration) -> String {
    const MAX: u128 = 99_999_999;
    let nanos = d.as_nanos().max(1);
    let units: [(u128, char); 6] = [(1, 'n'), (1_000, 'u'), (1_000_000, 'm'), (1_000_000_000, 'S'), (60_000_000_000, 'M'), (3_600_000_000_000, 'H')];
    for (div, unit) in units {
        let v = nanos.div_ceil(div);
        if v <= MAX {
            return format!("{v}{unit}");
        }
    }
    format!("{MAX}H")
}

/// Reads a `grpc-timeout` value.
#[cfg(test)]
pub fn parse_timeout(s: &str) -> Option<Duration> {
    let s = s.trim();
    if s.len() < 2 || s.len() > 9 {
        return None;
    }
    let (digits, unit) = s.split_at(s.len() - 1);
    let v: u64 = digits.parse().ok()?;
    Some(match unit {
        "n" => Duration::from_nanos(v),
        "u" => Duration::from_micros(v),
        "m" => Duration::from_millis(v),
        "S" => Duration::from_secs(v),
        "M" => Duration::from_secs(v * 60),
        "H" => Duration::from_secs(v * 3600),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_in_pieces() {
        let a = encode_frame(b"hello", Compression::Identity).unwrap();
        assert_eq!(&a[..], &[0, 0, 0, 0, 5, b'h', b'e', b'l', b'l', b'o']);
        let empty = encode_frame(b"", Compression::Identity).unwrap();
        assert_eq!(&empty[..], &[0, 0, 0, 0, 0]);

        let mut all = Vec::new();
        all.extend_from_slice(&a);
        all.extend_from_slice(&empty);
        all.extend_from_slice(&a);
        // Feed one byte at a time.
        let mut dec = FrameDecoder::new(1024);
        let mut got = Vec::new();
        for b in &all {
            dec.push(&[*b]);
            while let Some((compressed, msg)) = dec.next_frame().unwrap() {
                assert!(!compressed);
                got.push(msg);
            }
        }
        assert_eq!(got, vec![Bytes::from_static(b"hello"), Bytes::new(), Bytes::from_static(b"hello")]);
        assert_eq!(dec.pending(), 0);

        // Two frames in one chunk.
        let mut dec = FrameDecoder::new(1024);
        dec.push(&all);
        assert_eq!(dec.next_frame().unwrap().unwrap().1, Bytes::from_static(b"hello"));
        assert_eq!(dec.next_frame().unwrap().unwrap().1, Bytes::new());
        assert_eq!(dec.next_frame().unwrap().unwrap().1, Bytes::from_static(b"hello"));
        assert!(dec.next_frame().unwrap().is_none());
    }

    #[test]
    fn gzip_frames() {
        let msg = vec![b'x'; 4096];
        let f = encode_frame(&msg, Compression::Gzip).unwrap();
        assert_eq!(f[0], 1);
        assert!(f.len() < 200);
        let mut dec = FrameDecoder::new(1 << 20);
        dec.push(&f);
        let (compressed, body) = dec.next_frame().unwrap().unwrap();
        assert!(compressed);
        assert_eq!(decompress(Some("gzip"), &body, 1 << 20).unwrap(), Bytes::from(msg.clone()));
        // Over the limit after inflating.
        assert!(decompress(Some("gzip"), &body, 1000).is_err());
        // Compressed flag without an encoding.
        assert!(decompress(None, &body, 1 << 20).is_err());
        assert!(decompress(Some("snappy"), &body, 1 << 20).is_err());

        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        z.write_all(b"deflated").unwrap();
        assert_eq!(decompress(Some("deflate"), &z.finish().unwrap(), 100).unwrap(), Bytes::from_static(b"deflated"));
    }

    #[test]
    fn bad_frames() {
        let mut dec = FrameDecoder::new(10);
        dec.push(&[0, 0, 0, 0, 11]);
        assert!(dec.next_frame().is_err(), "over the size limit");
        let mut dec = FrameDecoder::new(10);
        dec.push(&[2, 0, 0, 0, 1, 0]);
        assert!(dec.next_frame().is_err(), "reserved flag bits");
        let mut dec = FrameDecoder::new(10);
        dec.push(&[0, 0, 0, 0, 3, 1]);
        assert!(dec.next_frame().unwrap().is_none());
        assert_eq!(dec.pending(), 6);
    }

    #[test]
    fn timeouts() {
        assert_eq!(encode_timeout(Duration::from_nanos(500)), "500n");
        assert_eq!(encode_timeout(Duration::from_millis(50)), "50000000n");
        assert_eq!(encode_timeout(Duration::from_millis(300)), "300000u");
        assert_eq!(encode_timeout(Duration::from_secs(30)), "30000000u");
        assert_eq!(encode_timeout(Duration::from_secs(1000)), "1000000m");
        assert_eq!(encode_timeout(Duration::from_secs(200_000)), "200000S");
        assert_eq!(encode_timeout(Duration::ZERO), "1n");
        assert_eq!(encode_timeout(Duration::from_secs(u64::MAX / 4)), "99999999H");
        for d in [Duration::from_millis(1), Duration::from_millis(300), Duration::from_secs(7), Duration::from_secs(5000)] {
            let enc = encode_timeout(d);
            assert!(enc.len() <= 9, "{enc}");
            assert_eq!(parse_timeout(&enc), Some(d), "{enc}");
        }
        assert_eq!(parse_timeout("100m"), Some(Duration::from_millis(100)));
        assert_eq!(parse_timeout("2H"), Some(Duration::from_secs(7200)));
        assert_eq!(parse_timeout("123456789m"), None);
        assert_eq!(parse_timeout("10x"), None);
    }
}
