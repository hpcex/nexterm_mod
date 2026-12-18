//! Streaming `Content-Encoding` decoding (gzip, deflate, br, zstd, and chains of them).

use std::io::Write;

use anyhow::{bail, Result};

/// Collects decoded bytes.
#[derive(Default)]
pub struct Sink(pub Vec<u8>);

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

enum Stage {
    Gzip(flate2::write::MultiGzDecoder<Sink>),
    /// "deflate" is zlib-wrapped by the spec, raw in practice for some servers: decided from the
    /// first byte.
    Deflate(Option<flate2::write::ZlibDecoder<Sink>>, Option<flate2::write::DeflateDecoder<Sink>>, bool),
    Brotli(Box<brotli_decompressor::DecompressorWriter<Sink>>),
    Zstd(zstd::stream::write::Decoder<'static, Sink>),
}

impl Stage {
    fn new(encoding: &str) -> Result<Option<Stage>> {
        Ok(Some(match encoding {
            "gzip" | "x-gzip" => Stage::Gzip(flate2::write::MultiGzDecoder::new(Sink::default())),
            "deflate" => Stage::Deflate(None, None, false),
            "br" => Stage::Brotli(Box::new(brotli_decompressor::DecompressorWriter::new(Sink::default(), 64 * 1024))),
            "zstd" => Stage::Zstd(zstd::stream::write::Decoder::new(Sink::default())?),
            "identity" | "" => return Ok(None),
            other => bail!("不支持的内容编码：{other}"),
        }))
    }

    fn write(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        match self {
            Stage::Gzip(d) => {
                d.write_all(data)?;
                Ok(std::mem::take(&mut d.get_mut().0))
            }
            Stage::Deflate(zlib, raw, decided) => {
                if !*decided && !data.is_empty() {
                    // zlib header: CMF 0x?8 and (CMF * 256 + FLG) % 31 == 0
                    let looks_zlib = data[0] & 0x0f == 8 && (data.len() < 2 || (u16::from(data[0]) * 256 + u16::from(data[1])) % 31 == 0);
                    if looks_zlib {
                        *zlib = Some(flate2::write::ZlibDecoder::new(Sink::default()));
                    } else {
                        *raw = Some(flate2::write::DeflateDecoder::new(Sink::default()));
                    }
                    *decided = true;
                }
                if let Some(d) = zlib {
                    d.write_all(data)?;
                    return Ok(std::mem::take(&mut d.get_mut().0));
                }
                if let Some(d) = raw {
                    d.write_all(data)?;
                    return Ok(std::mem::take(&mut d.get_mut().0));
                }
                Ok(Vec::new())
            }
            Stage::Brotli(d) => {
                d.write_all(data)?;
                Ok(std::mem::take(&mut d.get_mut().0))
            }
            Stage::Zstd(d) => {
                d.write_all(data)?;
                d.flush()?;
                Ok(std::mem::take(&mut d.get_mut().0))
            }
        }
    }

    fn finish(&mut self) -> Result<Vec<u8>> {
        match self {
            Stage::Gzip(d) => {
                d.try_finish()?;
                Ok(std::mem::take(&mut d.get_mut().0))
            }
            Stage::Deflate(zlib, raw, _) => {
                if let Some(d) = zlib {
                    d.try_finish()?;
                    return Ok(std::mem::take(&mut d.get_mut().0));
                }
                if let Some(d) = raw {
                    d.try_finish()?;
                    return Ok(std::mem::take(&mut d.get_mut().0));
                }
                Ok(Vec::new())
            }
            Stage::Brotli(d) => {
                d.flush()?;
                Ok(std::mem::take(&mut d.get_mut().0))
            }
            Stage::Zstd(d) => {
                d.flush()?;
                Ok(std::mem::take(&mut d.get_mut().0))
            }
        }
    }
}

/// Decodes a body encoded with `Content-Encoding: a, b` (applied in that order, so undone in
/// reverse).
pub struct Decoder {
    stages: Vec<Stage>,
}

impl Decoder {
    pub fn new(content_encoding: Option<&str>) -> Result<Self> {
        let mut stages = Vec::new();
        if let Some(ce) = content_encoding {
            for enc in ce.split(',').map(|e| e.trim().to_ascii_lowercase()).rev() {
                if let Some(s) = Stage::new(&enc)? {
                    stages.push(s);
                }
            }
        }
        Ok(Self { stages })
    }

    pub fn is_identity(&self) -> bool {
        self.stages.is_empty()
    }

    pub fn push(&mut self, data: &[u8]) -> Result<Vec<u8>> {
        let mut buf = data.to_vec();
        for s in &mut self.stages {
            buf = s.write(&buf)?;
        }
        Ok(buf)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>> {
        let mut carry: Vec<u8> = Vec::new();
        for s in &mut self.stages {
            let mut out = if carry.is_empty() { Vec::new() } else { s.write(&carry)? };
            out.extend(s.finish()?);
            carry = out;
        }
        Ok(carry)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip(enc: &str, compressed: Vec<u8>, expect: &[u8]) {
        let mut d = Decoder::new(Some(enc)).unwrap();
        let mut out = Vec::new();
        for chunk in compressed.chunks(7) {
            out.extend(d.push(chunk).unwrap());
        }
        out.extend(d.finish().unwrap());
        assert_eq!(out, expect, "{enc}");
    }

    #[test]
    fn encodings() {
        let text = b"hello hello hello hello world".repeat(20);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(&text).unwrap();
        roundtrip("gzip", gz.finish().unwrap(), &text);
        let mut zl = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        zl.write_all(&text).unwrap();
        roundtrip("deflate", zl.finish().unwrap(), &text);
        let mut raw = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        raw.write_all(&text).unwrap();
        roundtrip("deflate", raw.finish().unwrap(), &text);
        roundtrip("zstd", zstd::encode_all(&text[..], 3).unwrap(), &text);
        assert!(Decoder::new(Some("identity")).unwrap().is_identity());
        assert!(Decoder::new(Some("lz4")).is_err());
    }
}
