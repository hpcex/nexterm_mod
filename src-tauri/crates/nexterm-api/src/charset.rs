//! The character set of a text response body, in this order: a byte order mark, the
//! `Content-Type` charset, what the document itself declares (HTML `<meta charset>` /
//! `http-equiv`, the XML declaration, CSS `@charset`), and a guess: UTF-8 when the bytes are
//! valid UTF-8, else the first of GBK / Big5 / Shift_JIS / EUC-KR they decode in without errors
//! (GBK first, like the app's `charset.rs` fallback for undeclared text), else windows-1252.
//!
//! Names are WHATWG encoding names (`UTF-8`, `GBK`, `Shift_JIS` ...), which the webview's
//! `TextDecoder` accepts as labels too.

use encoding_rs::{Encoding, UTF_8, WINDOWS_1252};
use serde::Serialize;

/// For callers that decode streams themselves (`Encoding::new_decoder`).
pub use encoding_rs;

/// Bytes looked at for a declaration in the document (the HTML prescan looks at 1024).
const PRESCAN: usize = 1024;
/// Bytes looked at for the guess.
const GUESS: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Bom,
    Header,
    Document,
    Guess,
}

#[derive(Debug, Clone, Copy)]
pub struct Detected {
    pub encoding: &'static Encoding,
    pub source: Source,
}

impl Detected {
    pub fn name(&self) -> &'static str {
        self.encoding.name()
    }
}

/// The `charset` parameter of a `Content-Type`, unquoted.
pub fn charset_param(content_type: &str) -> Option<&str> {
    content_type.split(';').skip(1).find_map(|p| {
        let (k, v) = p.split_once('=')?;
        k.trim().eq_ignore_ascii_case("charset").then(|| v.trim().trim_matches(|c| c == '"' || c == '\'')).filter(|v| !v.is_empty())
    })
}

/// The charset of a body from its `Content-Type` and its first bytes.
pub fn detect(content_type: Option<&str>, head: &[u8]) -> Detected {
    if let Some((encoding, _)) = Encoding::for_bom(head) {
        return Detected { encoding, source: Source::Bom };
    }
    if let Some(encoding) = content_type.and_then(charset_param).and_then(|l| Encoding::for_label(l.as_bytes())) {
        return Detected { encoding, source: Source::Header };
    }
    if let Some(encoding) = declared(&head[..head.len().min(PRESCAN)]) {
        return Detected { encoding, source: Source::Document };
    }
    Detected { encoding: guess(&head[..head.len().min(GUESS)]), source: Source::Guess }
}

/// A body as text, decoded in its detected charset (a BOM is removed).
pub fn decode(content_type: Option<&str>, bytes: &[u8]) -> String {
    let d = detect(content_type, bytes);
    d.encoding.decode_with_bom_removal(bytes).0.into_owned()
}

/// The encoding a markup / CSS document declares at its start.
fn declared(head: &[u8]) -> Option<&'static Encoding> {
    let start = head.iter().position(|b| !b.is_ascii_whitespace())?;
    let doc = &head[start..];
    let label = if doc.starts_with(b"@charset \"") {
        // CSS: exactly `@charset "name";`
        let rest = &doc[10..];
        let end = rest.iter().position(|&b| b == b'"')?;
        Some(&rest[..end])
    } else if doc.first() == Some(&b'<') {
        let lower = doc.to_ascii_lowercase();
        if lower.starts_with(b"<?xml") {
            let end = find(&lower, b"?>").unwrap_or(lower.len());
            attr_value(&doc[..end], &lower[..end], b"encoding")
        } else {
            meta_charset(doc, &lower)
        }
    } else {
        None
    }?;
    let label = std::str::from_utf8(label).ok()?.trim();
    // A declaration read as ASCII cannot be UTF-16 (HTML: such a meta means UTF-8).
    Encoding::for_label(label.as_bytes()).map(Encoding::output_encoding)
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// `charset` of the first `<meta>` that has one (`<meta charset=..>` or the `content` of
/// `<meta http-equiv="Content-Type">`).
fn meta_charset<'a>(doc: &'a [u8], lower: &[u8]) -> Option<&'a [u8]> {
    let mut at = 0;
    while let Some(i) = find(&lower[at..], b"<meta") {
        let open = at + i;
        let close = lower[open..].iter().position(|&b| b == b'>').map(|j| open + j).unwrap_or(lower.len());
        if let Some(v) = attr_value(&doc[open..close], &lower[open..close], b"charset") {
            return Some(v);
        }
        at = close;
    }
    None
}

/// The value after `name` `=` (quoted or not), searching the lower-cased copy; the value is taken
/// from the original. Also finds `charset=` inside a `content="text/html; charset=gbk"`.
fn attr_value<'a>(orig: &'a [u8], lower: &[u8], name: &[u8]) -> Option<&'a [u8]> {
    let mut at = 0;
    while let Some(i) = find(&lower[at..], name) {
        let mut p = at + i + name.len();
        while p < lower.len() && lower[p].is_ascii_whitespace() {
            p += 1;
        }
        if lower.get(p) != Some(&b'=') {
            at += i + name.len();
            continue;
        }
        p += 1;
        while p < lower.len() && lower[p].is_ascii_whitespace() {
            p += 1;
        }
        let quote = lower.get(p).copied().filter(|&q| q == b'"' || q == b'\'');
        if quote.is_some() {
            p += 1;
        }
        let end = lower[p..]
            .iter()
            .position(|&b| match quote {
                Some(q) => b == q || b == b';',
                None => b.is_ascii_whitespace() || b == b';' || b == b'>' || b == b'"' || b == b'\'' || b == b'/',
            })
            .map(|j| p + j)
            .unwrap_or(lower.len());
        if end > p {
            return Some(&orig[p..end]);
        }
        at = end.max(at + i + name.len());
    }
    None
}

/// Decodes without errors (a sequence cut off at the end of the sample does not count).
fn decodes_cleanly(encoding: &'static Encoding, bytes: &[u8]) -> bool {
    let mut decoder = encoding.new_decoder_without_bom_handling();
    let Some(cap) = decoder.max_utf8_buffer_length_without_replacement(bytes.len()) else { return false };
    let mut out = String::with_capacity(cap);
    let (result, _) = decoder.decode_to_string_without_replacement(bytes, &mut out, false);
    !matches!(result, encoding_rs::DecoderResult::Malformed(..))
}

fn guess(sample: &[u8]) -> &'static Encoding {
    if sample.is_ascii() || decodes_cleanly(UTF_8, sample) {
        return UTF_8;
    }
    [encoding_rs::GBK, encoding_rs::BIG5, encoding_rs::SHIFT_JIS, encoding_rs::EUC_KR]
        .into_iter()
        .find(|e| decodes_cleanly(*e, sample))
        .unwrap_or(WINDOWS_1252)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gbk(s: &str) -> Vec<u8> {
        encoding_rs::GBK.encode(s).0.into_owned()
    }

    #[test]
    fn header_bom_and_param() {
        assert_eq!(charset_param("text/html; charset=\"GB2312\""), Some("GB2312"));
        assert_eq!(charset_param("text/html;Charset=utf-8;q=1"), Some("utf-8"));
        assert_eq!(charset_param("text/html"), None);
        let d = detect(Some("text/plain; charset=gbk"), &gbk("你好"));
        assert_eq!((d.name(), d.source), ("GBK", Source::Header));
        // A BOM wins over the header.
        let d = detect(Some("text/plain; charset=gbk"), "\u{feff}你好".as_bytes());
        assert_eq!((d.name(), d.source), ("UTF-8", Source::Bom));
        assert_eq!(decode(Some("text/plain"), &[0xFF, 0xFE, b'h', 0, b'i', 0]), "hi");
    }

    #[test]
    fn document_declarations() {
        let mut page = b"<!DOCTYPE html>\n<html><head><META http-equiv=\"Content-Type\" content=\"text/html; charset=GBK\">".to_vec();
        page.extend(gbk("<title>中文</title>"));
        let d = detect(Some("text/html"), &page);
        assert_eq!((d.name(), d.source), ("GBK", Source::Document));
        assert!(decode(Some("text/html"), &page).contains("中文"));
        let d = detect(None, b"<html><meta charset='big5' /><body>");
        assert_eq!((d.name(), d.source), ("Big5", Source::Document));
        let d = detect(Some("application/xml"), b"<?xml version=\"1.0\" encoding=\"Shift_JIS\"?><a/>");
        assert_eq!(d.name(), "Shift_JIS");
        assert_eq!(detect(Some("text/css"), b"@charset \"windows-1251\"; body{}").name(), "windows-1251");
        // A meta claiming UTF-16 means UTF-8.
        assert_eq!(detect(None, b"<meta charset=utf-16le>").name(), "UTF-8");
        // Unknown labels fall through to the guess.
        assert_eq!(detect(None, b"<meta charset=nonsense>").source, Source::Guess);
    }

    #[test]
    fn guesses_gbk_without_a_declaration() {
        let body = gbk("{\"msg\":\"操作成功，数据已保存\"}");
        let d = detect(Some("application/json"), &body);
        assert_eq!((d.name(), d.source), ("GBK", Source::Guess));
        assert_eq!(decode(Some("application/json"), &body), "{\"msg\":\"操作成功，数据已保存\"}");
        // Valid UTF-8 (even cut in the middle of a character) stays UTF-8.
        let utf8 = "数据".as_bytes();
        assert_eq!(detect(None, &utf8[..utf8.len() - 1]).name(), "UTF-8");
        assert_eq!(detect(None, b"plain ascii").name(), "UTF-8");
        // Bytes no CJK encoding takes: windows-1252.
        assert_eq!(detect(None, &[b'a', 0x80, 0x20, 0xFF, 0x20]).name(), "windows-1252");
    }
}
