//! What went over a connection, for the Performance view: a wrapper around the stream hyper
//! speaks HTTP on (above TLS) counts the bytes read and written and keeps the first bytes of each
//! exchange, from which the size of the request and response heads is read off exactly as they
//! were on the wire: the HTTP/1.1 head up to its blank line, or the HTTP/2 HEADERS and
//! CONTINUATION frames that open the stream.

use std::io::IoSlice;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// Bytes kept of each direction per exchange: enough for any head hyper accepts.
const CAPTURE: usize = 64 * 1024;

const H2_PREFACE: &[u8] = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";

#[derive(Default)]
struct Inner {
    read: u64,
    written: u64,
    read_head: Vec<u8>,
    written_head: Vec<u8>,
}

/// Counters of one connection, shared with its [`Counted`] stream.
#[derive(Default)]
pub(crate) struct IoStats(Mutex<Inner>);

/// Counts at the start of an exchange.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Mark {
    read: u64,
    written: u64,
}

/// What one exchange put on the wire.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct WireSizes {
    pub sent: u64,
    pub received: u64,
    pub request_head: Option<u64>,
    pub response_head: Option<u64>,
}

impl IoStats {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn on_read(&self, b: &[u8]) {
        let mut g = self.lock();
        g.read += b.len() as u64;
        let room = CAPTURE.saturating_sub(g.read_head.len());
        g.read_head.extend_from_slice(&b[..b.len().min(room)]);
    }

    fn on_write(&self, b: &[u8]) {
        let mut g = self.lock();
        g.written += b.len() as u64;
        let room = CAPTURE.saturating_sub(g.written_head.len());
        g.written_head.extend_from_slice(&b[..b.len().min(room)]);
    }

    /// An exchange starts. On a connection that has not carried one yet everything since it
    /// opened belongs to it (the HTTP/2 preface and settings too); otherwise counting and keeping
    /// start now.
    pub fn begin(&self, fresh: bool) -> Mark {
        let mut g = self.lock();
        if fresh {
            return Mark::default();
        }
        g.read_head.clear();
        g.written_head.clear();
        Mark { read: g.read, written: g.written }
    }

    /// Sizes of the exchange that began at `mark`.
    pub fn sizes(&self, mark: Mark, h2: bool) -> WireSizes {
        let g = self.lock();
        let (request_head, response_head) = if h2 {
            match h2_header_block(&g.written_head, None) {
                Some((stream, sent)) => (Some(sent), h2_header_block(&g.read_head, Some(stream)).map(|(_, n)| n)),
                None => (None, None),
            }
        } else {
            (h1_head_len(&g.written_head, false), h1_head_len(&g.read_head, true))
        };
        WireSizes { sent: g.written.saturating_sub(mark.written), received: g.read.saturating_sub(mark.read), request_head, response_head }
    }
}

/// A stream that reports what passes through it to an [`IoStats`].
pub(crate) struct Counted<S> {
    inner: S,
    stats: Arc<IoStats>,
}

impl<S> Counted<S> {
    pub fn new(inner: S) -> (Self, Arc<IoStats>) {
        let stats = Arc::new(IoStats::default());
        (Self { inner, stats: Arc::clone(&stats) }, stats)
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Counted<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &r {
            let filled = buf.filled();
            if filled.len() > before {
                self.stats.on_read(&filled[before..]);
            }
        }
        r
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Counted<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        let r = Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = &r {
            self.stats.on_write(&buf[..*n]);
        }
        r
    }

    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[IoSlice<'_>]) -> Poll<std::io::Result<usize>> {
        let r = Pin::new(&mut self.inner).poll_write_vectored(cx, bufs);
        if let Poll::Ready(Ok(n)) = &r {
            let mut left = *n;
            for b in bufs {
                if left == 0 {
                    break;
                }
                let take = left.min(b.len());
                self.stats.on_write(&b[..take]);
                left -= take;
            }
        }
        r
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Where the blank line that ends an HTTP/1.x head is (CRLF or bare LF line ends): the length of
/// the head including it.
fn head_end(b: &[u8]) -> Option<usize> {
    (0..b.len()).find_map(|i| {
        if b[i] != b'\n' {
            return None;
        }
        let rest = &b[i + 1..];
        if rest.starts_with(b"\r\n") {
            Some(i + 3)
        } else if rest.starts_with(b"\n") {
            Some(i + 2)
        } else {
            None
        }
    })
}

/// Size of the HTTP/1.x head at the start of `buf`: the request line or status line, the header
/// lines and the blank line. Of a response the final one (`100 Continue` / `103 Early Hints`
/// heads before it are skipped).
pub(crate) fn h1_head_len(buf: &[u8], response: bool) -> Option<u64> {
    let mut start = 0;
    loop {
        let end = start + head_end(&buf[start..])?;
        let head = &buf[start..end];
        let informational = response && head.starts_with(b"HTTP/1.") && head.get(9) == Some(&b'1') && head.get(9..12) != Some(b"101".as_slice());
        if !informational {
            return Some((end - start) as u64);
        }
        start = end;
    }
}

/// A frame header that can be one at this place: a known type with the stream and length rules
/// of RFC 9113. Anything else means the bytes are not aligned on frames.
fn plausible_frame(kind: u8, len: usize, stream: u32) -> bool {
    match kind {
        0 | 1 | 5 | 9 => stream != 0,
        2 => stream != 0 && len == 5,
        3 => stream != 0 && len == 4,
        4 => stream == 0 && len % 6 == 0,
        6 => stream == 0 && len == 8,
        7 => stream == 0 && len >= 8,
        8 => len == 4,
        // ALTSVC, ORIGIN, PRIORITY_UPDATE
        0xa | 0xc | 0x10 => true,
        _ => false,
    }
}

/// The HEADERS frame (with its CONTINUATION frames) that opens a stream, in bytes on the wire
/// (frame headers included), and the stream: the first one the client sent (`stream: None`),
/// or the server's first header block on `stream`. `None` when it is not in `buf` or the bytes
/// do not parse as frames.
pub(crate) fn h2_header_block(buf: &[u8], stream: Option<u32>) -> Option<(u32, u64)> {
    let mut pos = if buf.starts_with(H2_PREFACE) { H2_PREFACE.len() } else { 0 };
    let mut found: Option<(u32, u64)> = None;
    while pos + 9 <= buf.len() {
        let len = u32::from_be_bytes([0, buf[pos], buf[pos + 1], buf[pos + 2]]) as usize;
        let kind = buf[pos + 3];
        let flags = buf[pos + 4];
        let id = u32::from_be_bytes([buf[pos + 5] & 0x7f, buf[pos + 6], buf[pos + 7], buf[pos + 8]]);
        if !plausible_frame(kind, len, id) {
            return None;
        }
        let size = (9 + len) as u64;
        found = match found {
            None if kind == 1 && stream.map_or(id % 2 == 1, |s| s == id) => Some((id, size)),
            None => None,
            // A header block goes on in CONTINUATION frames of its stream, nothing in between.
            Some((s, n)) if kind == 9 && id == s => Some((s, n + size)),
            Some(_) => return None,
        };
        if found.is_some() && flags & 0x4 != 0 {
            return found;
        }
        pos += 9 + len;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(kind: u8, flags: u8, stream: u32, payload: &[u8]) -> Vec<u8> {
        let len = payload.len() as u32;
        let mut f = vec![(len >> 16) as u8, (len >> 8) as u8, len as u8, kind, flags];
        f.extend_from_slice(&stream.to_be_bytes());
        f.extend_from_slice(payload);
        f
    }

    #[test]
    fn http1_heads() {
        let req = b"POST /x HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\n\r\nbody";
        assert_eq!(h1_head_len(req, false), Some(req.len() as u64 - 4));
        let resp = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
        assert_eq!(h1_head_len(resp, true), Some(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n".len() as u64));
        // As a request it is just the first head.
        assert_eq!(h1_head_len(resp, false), Some(b"HTTP/1.1 100 Continue\r\n\r\n".len() as u64));
        let upgrade = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n";
        assert_eq!(h1_head_len(upgrade, true), Some(upgrade.len() as u64));
        assert_eq!(h1_head_len(b"HTTP/1.0 200 OK\nA: b\n\nbody", true), Some(22));
        assert_eq!(h1_head_len(b"HTTP/1.1 200 OK\r\nA: b\r\n", true), None);
        assert_eq!(h1_head_len(b"", true), None);
    }

    #[test]
    fn http2_header_blocks() {
        let mut client = H2_PREFACE.to_vec();
        client.extend(frame(4, 0, 0, &[0; 12]));
        client.extend(frame(8, 0, 0, &[0, 0, 1, 0]));
        client.extend(frame(1, 0, 1, &[1; 30]));
        client.extend(frame(9, 0x4, 1, &[2; 10]));
        client.extend(frame(0, 0x1, 1, b"body"));
        assert_eq!(h2_header_block(&client, None), Some((1, 39 + 19)));

        let mut server = frame(4, 0, 0, &[0; 6]);
        server.extend(frame(4, 0x1, 0, &[]));
        server.extend(frame(1, 0x4, 3, &[7; 50]));
        server.extend(frame(1, 0x4, 1, &[7; 20]));
        server.extend(frame(0, 0x1, 1, b"hello"));
        assert_eq!(h2_header_block(&server, Some(1)), Some((1, 29)));
        assert_eq!(h2_header_block(&server, Some(5)), None);

        // Something else between a header block and its continuation.
        let mut broken = frame(1, 0, 1, &[1; 4]);
        broken.extend(frame(0, 0, 1, b"x"));
        assert_eq!(h2_header_block(&broken, None), None);
        // Bytes that are not frames.
        assert_eq!(h2_header_block(b"\x00\x00\x05\xee\x00\x00\x00\x00\x01hello", None), None);
        assert_eq!(h2_header_block(&frame(6, 0, 0, &[0; 7]), None), None);
        // A header block cut off before it ends.
        assert_eq!(h2_header_block(&frame(1, 0, 1, &[1; 4]), None), None);
    }

    #[test]
    fn counts_and_restarts() {
        let stats = IoStats::default();
        stats.on_write(b"GET / HTTP/1.1\r\nHost: a\r\n\r\n");
        stats.on_read(b"HTTP/1.1 204 No Content\r\n\r\n");
        let first = stats.sizes(stats.begin(true), false);
        assert_eq!(first, WireSizes { sent: 27, received: 27, request_head: Some(27), response_head: Some(27) });
        let mark = stats.begin(false);
        stats.on_write(b"POST /a HTTP/1.1\r\n\r\nxy");
        stats.on_read(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nz");
        assert_eq!(stats.sizes(mark, false), WireSizes { sent: 22, received: 39, request_head: Some(20), response_head: Some(38) });
    }
}
