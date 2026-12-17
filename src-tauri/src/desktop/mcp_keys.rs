//! Keys and text an MCP agent sends to a remote desktop, as pane input events.
//!
//! Key combinations use xdotool-style names ("ctrl+shift+Escape", "super+r", "Return"),
//! the way computer-use models write them. Each key becomes a `KeyboardEvent.code` (RDP
//! sends its scan code) plus its unshifted US character (VNC sends that keysym).
//!
//! Typed text goes as Unicode characters, except line breaks and tabs: those become real
//! Enter / Tab key presses (a Unicode "\n" is not Enter to a Windows dialog, and VNC has no
//! keysym for it).

use super::keymap;
use super::InputEvent;

/// One physical key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Key {
    pub code: &'static str,
    /// The unshifted US layout character, "" for non-printing keys.
    pub ch: &'static str,
}

/// One combination of a `key` action: keys pressed together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Combo {
    Keys(Vec<Key>),
    /// Ctrl+Alt+Del: the protocols send it their own way (secure attention sequence).
    CtrlAltDel,
}

const fn key(code: &'static str, ch: &'static str) -> Key {
    Key { code, ch }
}

const MODIFIERS: &[&str] = &["ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight"];

/// Named keys (lowercase, `_` and `-` removed).
fn named(name: &str) -> Option<Key> {
    Some(match name {
        "ctrl" | "control" | "ctrll" | "controll" => key("ControlLeft", ""),
        "ctrlr" | "controlr" => key("ControlRight", ""),
        "shift" | "shiftl" => key("ShiftLeft", ""),
        "shiftr" => key("ShiftRight", ""),
        "alt" | "altl" | "option" => key("AltLeft", ""),
        "altr" | "altgr" => key("AltRight", ""),
        "super" | "superl" | "win" | "windows" | "meta" | "metal" | "cmd" | "command" => key("MetaLeft", ""),
        "superr" | "metar" => key("MetaRight", ""),
        "return" | "enter" => key("Enter", ""),
        "kpenter" => key("NumpadEnter", ""),
        "tab" => key("Tab", ""),
        "escape" | "esc" => key("Escape", ""),
        "backspace" => key("Backspace", ""),
        "delete" | "del" => key("Delete", ""),
        "insert" | "ins" => key("Insert", ""),
        "home" => key("Home", ""),
        "end" => key("End", ""),
        "pageup" | "prior" | "pgup" => key("PageUp", ""),
        "pagedown" | "next" | "pgdn" => key("PageDown", ""),
        "up" => key("ArrowUp", ""),
        "down" => key("ArrowDown", ""),
        "left" => key("ArrowLeft", ""),
        "right" => key("ArrowRight", ""),
        "space" => key("Space", " "),
        "menu" | "apps" | "contextmenu" => key("ContextMenu", ""),
        "print" | "printscreen" | "prtsc" | "sysreq" => key("PrintScreen", ""),
        "capslock" => key("CapsLock", ""),
        "numlock" => key("NumLock", ""),
        "scrolllock" => key("ScrollLock", ""),
        "minus" | "-" => key("Minus", "-"),
        "equal" | "=" => key("Equal", "="),
        "comma" | "," => key("Comma", ","),
        "period" | "." => key("Period", "."),
        "slash" | "/" => key("Slash", "/"),
        "backslash" | "\\" => key("Backslash", "\\"),
        "semicolon" | ";" => key("Semicolon", ";"),
        "apostrophe" | "quote" | "'" => key("Quote", "'"),
        "grave" | "backquote" | "`" => key("Backquote", "`"),
        "bracketleft" | "[" => key("BracketLeft", "["),
        "bracketright" | "]" => key("BracketRight", "]"),
        _ => return None,
    })
}

const LETTERS: [&str; 26] = [
    "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
];
const LETTER_CODES: [&str; 26] = [
    "KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF", "KeyG", "KeyH", "KeyI", "KeyJ", "KeyK", "KeyL", "KeyM", "KeyN", "KeyO", "KeyP", "KeyQ",
    "KeyR", "KeyS", "KeyT", "KeyU", "KeyV", "KeyW", "KeyX", "KeyY", "KeyZ",
];
const DIGITS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
const DIGIT_CODES: [&str; 10] = ["Digit0", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9"];
const F_CODES: [&str; 24] = [
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20",
    "F21", "F22", "F23", "F24",
];

fn parse_key(raw: &str) -> Result<Key, String> {
    let name: String = raw.trim().to_lowercase().chars().filter(|c| *c != '_' && (*c != '-' || raw.trim() == "-")).collect();
    if let Some(k) = named(&name) {
        return Ok(k);
    }
    let mut chars = name.chars();
    if let (Some(c), None) = (chars.next(), chars.next()) {
        if c.is_ascii_lowercase() {
            let i = (c as u8 - b'a') as usize;
            return Ok(key(LETTER_CODES[i], LETTERS[i]));
        }
        if c.is_ascii_digit() {
            let i = (c as u8 - b'0') as usize;
            return Ok(key(DIGIT_CODES[i], DIGITS[i]));
        }
    }
    if let Some(n) = name.strip_prefix('f').and_then(|n| n.parse::<usize>().ok()).filter(|n| (1..=24).contains(n)) {
        return Ok(key(F_CODES[n - 1], ""));
    }
    // A `KeyboardEvent.code` as is ("ArrowUp", "NumpadAdd", "KeyA").
    let code = raw.trim();
    if keymap::scancode(code).is_some() {
        if let Some(k) = LETTER_CODES.iter().position(|c| *c == code).map(|i| key(LETTER_CODES[i], LETTERS[i])) {
            return Ok(k);
        }
        if let Some(k) = DIGIT_CODES.iter().position(|c| *c == code).map(|i| key(DIGIT_CODES[i], DIGITS[i])) {
            return Ok(k);
        }
        if let Some(c) = keymap_code(code) {
            return Ok(key(c, ""));
        }
    }
    Err(format!(
        "不认识的按键「{}」。示例：Return、Tab、Escape、BackSpace、Delete、Up、Page_Down、F5、a、1、ctrl+c、super+r、alt+F4、ctrl+shift+Escape",
        raw.trim()
    ))
}

/// A known `KeyboardEvent.code` as a `'static` string.
fn keymap_code(code: &str) -> Option<&'static str> {
    let (ext, sc) = keymap::scancode(code)?;
    keymap::code_for_scancode(ext, sc)
}

/// One combination: "ctrl+shift+Escape". A key appearing twice counts once.
pub fn parse_combo(combo: &str) -> Result<Combo, String> {
    let combo = combo.trim();
    if combo.is_empty() {
        return Err("按键为空".into());
    }
    // "ctrl++" / "+": the plus key itself is Shift+Equal; not offered.
    let parts: Vec<&str> = combo.split('+').collect();
    if parts.iter().any(|p| p.trim().is_empty()) {
        return Err(format!("按键组合「{combo}」格式不对，用 + 连接按键名，例如 ctrl+shift+t"));
    }
    let mut keys: Vec<Key> = Vec::new();
    for p in parts {
        let k = parse_key(p)?;
        if !keys.contains(&k) {
            keys.push(k);
        }
    }
    let has = |codes: &[&str]| keys.iter().any(|k| codes.contains(&k.code));
    if keys.len() == 3 && has(&["ControlLeft", "ControlRight"]) && has(&["AltLeft", "AltRight"]) && has(&["Delete"]) {
        return Ok(Combo::CtrlAltDel);
    }
    Ok(Combo::Keys(keys))
}

/// A `key` action: combinations separated by spaces ("ctrl+a ctrl+c").
pub fn parse_keys(text: &str) -> Result<Vec<Combo>, String> {
    let combos = text.split_whitespace().map(parse_combo).collect::<Result<Vec<_>, _>>()?;
    if combos.is_empty() {
        return Err("text 为空：key 动作需要按键，例如 Return 或 ctrl+c".into());
    }
    if combos.len() > 50 {
        return Err("一次最多 50 个按键组合".into());
    }
    Ok(combos)
}

/// Modifier keys held during a click or scroll ("ctrl", "shift+alt"); empty = none.
pub fn parse_modifiers(text: &str) -> Result<Vec<Key>, String> {
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    match parse_combo(text)? {
        Combo::Keys(keys) if keys.iter().all(|k| MODIFIERS.contains(&k.code)) => Ok(keys),
        _ => Err(format!("鼠标动作的 text 只能是修饰键（ctrl、shift、alt、super），收到「{}」", text.trim())),
    }
}

pub fn key_event(k: &Key, down: bool) -> InputEvent {
    InputEvent::Key { code: k.code.to_string(), key: k.ch.to_string(), down }
}

pub fn press(keys: &[Key]) -> Vec<InputEvent> {
    keys.iter().map(|k| key_event(k, true)).collect()
}

/// Released in reverse order.
pub fn release(keys: &[Key]) -> Vec<InputEvent> {
    keys.iter().rev().map(|k| key_event(k, false)).collect()
}

/// A whole combination: pressed, then released.
pub fn combo_events(combo: &Combo) -> Vec<InputEvent> {
    match combo {
        Combo::CtrlAltDel => vec![InputEvent::CtrlAltDel],
        Combo::Keys(keys) => {
            let mut out = press(keys);
            out.extend(release(keys));
            out
        }
    }
}

/// Typed text in sending order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Typed {
    Text(String),
    /// "Enter" / "Tab".
    Key(&'static str),
}

impl Typed {
    /// The pane input that types this piece.
    pub fn events(&self) -> Vec<InputEvent> {
        match self {
            Self::Text(text) => vec![InputEvent::Text { text: text.clone() }],
            Self::Key(code) => {
                let key = |down| InputEvent::Key { code: (*code).to_string(), key: String::new(), down };
                vec![key(true), key(false)]
            }
        }
    }
}

/// Characters per text piece (sent with a short pause in between).
pub const TEXT_CHUNK: usize = 50;

/// Text as Unicode pieces and Enter / Tab presses; other control characters are dropped
/// (their number is returned).
pub fn split_typed_text(text: &str) -> (Vec<Typed>, usize) {
    let mut out = Vec::new();
    let mut dropped = 0;
    let mut piece = String::new();
    let mut piece_len = 0;
    let mut chars = text.chars().peekable();
    let flush = |piece: &mut String, len: &mut usize, out: &mut Vec<Typed>| {
        if !piece.is_empty() {
            out.push(Typed::Text(std::mem::take(piece)));
            *len = 0;
        }
    };
    while let Some(c) = chars.next() {
        match c {
            '\r' | '\n' | '\t' => {
                flush(&mut piece, &mut piece_len, &mut out);
                if c == '\r' && chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push(Typed::Key(if c == '\t' { "Tab" } else { "Enter" }));
            }
            c if c.is_control() => dropped += 1,
            c => {
                piece.push(c);
                piece_len += 1;
                if piece_len >= TEXT_CHUNK {
                    flush(&mut piece, &mut piece_len, &mut out);
                }
            }
        }
    }
    flush(&mut piece, &mut piece_len, &mut out);
    (out, dropped)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codes(c: &Combo) -> Vec<&'static str> {
        match c {
            Combo::Keys(k) => k.iter().map(|k| k.code).collect(),
            Combo::CtrlAltDel => vec!["SAS"],
        }
    }

    #[test]
    fn combos_parse_xdotool_names() {
        assert_eq!(codes(&parse_combo("ctrl+shift+Escape").unwrap()), ["ControlLeft", "ShiftLeft", "Escape"]);
        assert_eq!(codes(&parse_combo("super+r").unwrap()), ["MetaLeft", "KeyR"]);
        assert_eq!(codes(&parse_combo("Return").unwrap()), ["Enter"]);
        assert_eq!(codes(&parse_combo("alt+F4").unwrap()), ["AltLeft", "F4"]);
        assert_eq!(codes(&parse_combo("Page_Down").unwrap()), ["PageDown"]);
        assert_eq!(codes(&parse_combo("KP_Enter").unwrap()), ["NumpadEnter"]);
        assert_eq!(codes(&parse_combo("ctrl+minus").unwrap()), ["ControlLeft", "Minus"]);
        assert_eq!(codes(&parse_combo("ctrl+A").unwrap()), ["ControlLeft", "KeyA"]);
        assert_eq!(codes(&parse_combo("ArrowUp").unwrap()), ["ArrowUp"]);
        assert_eq!(codes(&parse_combo("F24").unwrap()), ["F24"]);
        assert_eq!(parse_combo("ctrl+alt+del").unwrap(), Combo::CtrlAltDel);
        assert_eq!(parse_combo("Control+Alt+Delete").unwrap(), Combo::CtrlAltDel);
        assert!(parse_combo("ctrl+").is_err());
        assert!(parse_combo("hyper").is_err());
        assert!(parse_combo("F25").is_err());
        // VNC gets the character of printing keys.
        match parse_combo("ctrl+c").unwrap() {
            Combo::Keys(k) => assert_eq!(k[1], Key { code: "KeyC", ch: "c" }),
            _ => panic!(),
        }
    }

    #[test]
    fn combo_presses_in_order_and_releases_in_reverse() {
        let ev = combo_events(&parse_combo("ctrl+shift+Escape").unwrap());
        let seq: Vec<(String, bool)> = ev
            .into_iter()
            .map(|e| match e {
                InputEvent::Key { code, down, .. } => (code, down),
                _ => panic!(),
            })
            .collect();
        let want = [("ControlLeft", true), ("ShiftLeft", true), ("Escape", true), ("Escape", false), ("ShiftLeft", false), ("ControlLeft", false)];
        assert_eq!(seq, want.map(|(c, d)| (c.to_string(), d)));
        assert!(matches!(combo_events(&Combo::CtrlAltDel)[..], [InputEvent::CtrlAltDel]));
    }

    #[test]
    fn key_lists_and_modifiers() {
        assert_eq!(parse_keys("ctrl+a  ctrl+c").unwrap().len(), 2);
        assert!(parse_keys("  ").is_err());
        assert_eq!(parse_modifiers("").unwrap(), vec![]);
        assert_eq!(parse_modifiers("ctrl+shift").unwrap().len(), 2);
        assert!(parse_modifiers("ctrl+a").is_err());
    }

    #[test]
    fn typed_text_turns_line_breaks_and_tabs_into_keys() {
        let (parts, dropped) = split_typed_text("a\r\nb\tc\x07\nd\re");
        assert_eq!(
            parts,
            vec![
                Typed::Text("a".into()),
                Typed::Key("Enter"),
                Typed::Text("b".into()),
                Typed::Key("Tab"),
                Typed::Text("c".into()),
                Typed::Key("Enter"),
                Typed::Text("d".into()),
                Typed::Key("Enter"),
                Typed::Text("e".into()),
            ]
        );
        assert_eq!(dropped, 1);
        let (parts, _) = split_typed_text(&"中".repeat(TEXT_CHUNK * 2 + 1));
        assert_eq!(parts.len(), 3);
        assert_eq!(split_typed_text("notepad\n").0, vec![Typed::Text("notepad".into()), Typed::Key("Enter")]);
    }
}
