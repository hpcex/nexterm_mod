//! Messages carried on the console channel, one JSON object per line.
//! Terminal bytes are base64 so they may straddle UTF-8 characters.
//!
//! Host -> client: `o` output, `x` exited, `e` error, `p` heartbeat, `pty` runtime.
//! Client -> host: `i` start, `d` input, `z` resize, `s` stop.
//! Keep in sync with `resources/rdp/nexterm-rdp-console.ps1`.
use serde::{Deserialize, Serialize};

pub(super) const MAX_MESSAGE: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t")]
pub(super) enum Wire {
    /// Start PowerShell at `c` x `r` cells with this `-EncodedCommand`.
    #[serde(rename = "i")]
    Start { c: u16, r: u16, d: String },
    #[serde(rename = "d")]
    Data { d: String },
    #[serde(rename = "z")]
    Resize { c: u16, r: u16 },
    #[serde(rename = "o")]
    Output { d: String },
    /// Which ConPTY the shell runs in, e.g. `bundled 1.25.2611.09001` or
    /// `system (load)`. Sent once, after PowerShell started.
    #[serde(rename = "pty")]
    Runtime { pty: String },
    /// `c` is the exit code, -1 when unknown.
    #[serde(rename = "x")]
    Exit { c: i32 },
    #[serde(rename = "e")]
    Error { m: String },
    #[serde(rename = "p")]
    Ping,
    #[serde(rename = "s")]
    Stop,
}

impl Wire {
    pub(super) fn decode(text: &str) -> Option<Self> {
        if text.len() > MAX_MESSAGE {
            return None;
        }
        serde_json::from_str(text).ok()
    }

    /// The host reads whole lines, so the newline is part of the message.
    pub(super) fn encode(&self) -> Vec<u8> {
        let mut line = serde_json::to_vec(self).unwrap_or_default();
        line.push(b'\n');
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_message_is_a_single_json_line() {
        let messages = [
            Wire::Start { c: 120, r: 30, d: "AAAA".into() },
            Wire::Data { d: "AAEC".into() },
            Wire::Resize { c: 80, r: 24 },
            Wire::Output { d: "/w==".into() },
            Wire::Runtime { pty: "system (create)".into() },
            Wire::Exit { c: 7 },
            Wire::Error { m: "denied".into() },
            Wire::Ping,
            Wire::Stop,
        ];
        for message in messages {
            let line = message.encode();
            let (body, end) = line.split_at(line.len() - 1);
            assert_eq!(end, b"\n");
            assert!(!body.contains(&b'\n'));
            assert_eq!(Wire::decode(std::str::from_utf8(body).unwrap()), Some(message));
        }
        // The host script parses these exact shapes.
        assert_eq!(Wire::Resize { c: 80, r: 24 }.encode(), b"{\"t\":\"z\",\"c\":80,\"r\":24}\n");
        assert_eq!(Wire::decode("{\"t\":\"p\"}"), Some(Wire::Ping));
        assert_eq!(Wire::decode("{\"t\":\"unknown\"}"), None);
        assert_eq!(Wire::decode(&"x".repeat(MAX_MESSAGE + 1)), None);
    }
}
