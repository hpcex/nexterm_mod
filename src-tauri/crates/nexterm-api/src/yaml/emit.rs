//! Writes a [`Node`] exactly like npm `yaml` 2.9 `YAML.stringify(value, { lineWidth: 0,
//! indent: 2, minContentWidth: 0, defaultStringType: 'PLAIN' })` does for plain JS values
//! (no comments, anchors or tags), the options Bruno uses. The structure follows the library's
//! `stringifyPair`, `stringifyCollection` and `stringifyString`; with `lineWidth: 0` nothing is
//! folded. Checked against output of the real library (`tests.rs`, fixtures from
//! `scripts/gen-api-yaml-fixtures.mjs`).

use super::Node;

const INDENT_STEP: &str = "  ";
/// `doubleQuotedMinMultiLineLength` default.
const DOUBLE_QUOTED_MIN_MULTILINE: usize = 40;

/// Top-level keys Bruno puts a blank line before.
const BLOCK_KEYS: &[&str] =
    &["info", "http", "graphql", "grpc", "websocket", "routes", "runtime", "settings", "examples", "docs", "items", "request"];

/// The document, ending with a newline.
pub fn to_string(node: &Node) -> String {
    let ctx = Ctx { indent: String::new(), implicit_key: false, force_block_indent: false };
    let mut out = stringify(node, &ctx);
    out.push('\n');
    out
}

/// [`to_string`] plus Bruno's blank line before each top-level block (`stringifyYml`).
pub fn to_bruno_string(node: &Node) -> String {
    let text = to_string(node);
    let mut result: Vec<&str> = Vec::new();
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 && !line.starts_with(' ') && !line.starts_with('\t') {
            let key = line.split(':').next().unwrap_or("");
            if BLOCK_KEYS.contains(&key) && result.last().is_some_and(|l| !l.trim().is_empty()) {
                result.push("");
            }
        }
        result.push(line);
    }
    result.join("\n")
}

#[derive(Clone)]
struct Ctx {
    indent: String,
    implicit_key: bool,
    force_block_indent: bool,
}

fn stringify(node: &Node, ctx: &Ctx) -> String {
    match node {
        Node::Null => "null".into(),
        Node::Bool(b) => if *b { "true" } else { "false" }.into(),
        Node::Int(i) => i.to_string(),
        Node::Float(f) => js_number(*f),
        Node::Str(s) => stringify_string(s, ctx),
        Node::Seq(items) => block_collection(items.iter().map(Item::Value), ctx, "- ", "[]", &format!("{}{}", ctx.indent, INDENT_STEP)),
        Node::Map(map) => block_collection(map.0.iter().map(|(k, v)| Item::Pair(k, v)), ctx, "", "{}", &ctx.indent.clone()),
    }
}

enum Item<'a> {
    Value(&'a Node),
    Pair(&'a str, &'a Node),
}

fn block_collection<'a>(items: impl Iterator<Item = Item<'a>>, ctx: &Ctx, prefix: &str, empty: &str, item_indent: &str) -> String {
    let item_ctx = Ctx { indent: item_indent.to_string(), implicit_key: false, force_block_indent: ctx.force_block_indent };
    let lines: Vec<String> = items
        .map(|item| {
            let s = match item {
                Item::Value(v) => stringify(v, &item_ctx),
                Item::Pair(k, v) => stringify_pair(k, v, &item_ctx),
            };
            format!("{prefix}{s}")
        })
        .collect();
    if lines.is_empty() {
        return empty.to_string();
    }
    let mut out = lines[0].clone();
    for line in &lines[1..] {
        if line.is_empty() {
            out.push('\n');
        } else {
            out.push('\n');
            out.push_str(&ctx.indent);
            out.push_str(line);
        }
    }
    out
}

fn stringify_pair(key: &str, value: &Node, ctx: &Ctx) -> String {
    let inner = Ctx { indent: format!("{}{}", ctx.indent, INDENT_STEP), implicit_key: true, force_block_indent: ctx.force_block_indent };
    let mut out = stringify_string(key, &inner);
    out.push(':');
    let value_ctx = Ctx { implicit_key: false, ..inner };
    let value_str = stringify(value, &value_ctx);
    let is_collection = matches!(value, Node::Seq(_) | Node::Map(_));
    let ws = if is_collection {
        let empty = match value {
            Node::Seq(s) => s.is_empty(),
            Node::Map(m) => m.is_empty(),
            _ => false,
        };
        if value_str.contains('\n') || !empty {
            format!("\n{}", value_ctx.indent)
        } else {
            " ".into()
        }
    } else if value_str.is_empty() || value_str.starts_with('\n') {
        String::new()
    } else {
        " ".into()
    };
    out.push_str(&ws);
    out.push_str(&value_str);
    out
}

/// JavaScript's `String(number)`.
fn js_number(f: f64) -> String {
    if f.is_nan() {
        return ".nan".into();
    }
    if f.is_infinite() {
        return if f < 0.0 { "-.inf".into() } else { ".inf".into() };
    }
    if f == 0.0 {
        return if f.is_sign_negative() { "-0".into() } else { "0".into() };
    }
    let abs = f.abs();
    if (1e-6..1e21).contains(&abs) {
        // Shortest round-trip digits, as JS prints them.
        let s = format!("{f}");
        return s;
    }
    // Exponent form: 1e+21, 1.5e-7.
    let s = format!("{f:e}");
    let (mantissa, exp) = s.split_once('e').unwrap_or((&s, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    format!("{mantissa}e{}{}", if exp >= 0 { "+" } else { "-" }, exp.abs())
}

// ---- strings (`stringifyString.js`) ----

fn stringify_string(value: &str, ctx: &Ctx) -> String {
    // Control characters and the C1 range force double quotes.
    if value.chars().any(|c| matches!(c as u32, 0x00..=0x08 | 0x0b..=0x1f | 0x7f..=0x9f)) {
        return double_quoted(value, ctx);
    }
    plain(value, ctx)
}

fn contains_document_marker(s: &str) -> bool {
    s.split('\n').any(|line| line.starts_with('%') || line.starts_with("---") || line.starts_with("..."))
}

fn plain(value: &str, ctx: &Ctx) -> String {
    let implicit_key = ctx.implicit_key;
    if implicit_key && value.contains('\n') {
        return quoted(value, ctx);
    }
    if not_plain(value) {
        return if implicit_key || !value.contains('\n') { quoted(value, ctx) } else { block(value, ctx) };
    }
    if !implicit_key && value.contains('\n') {
        return block(value, ctx);
    }
    if contains_document_marker(value) {
        if ctx.indent.is_empty() {
            let c = Ctx { force_block_indent: true, ..ctx.clone() };
            return block(value, &c);
        } else if implicit_key && ctx.indent == INDENT_STEP {
            return quoted(value, ctx);
        }
    }
    if resolves_as_other_type(value) {
        return quoted(value, ctx);
    }
    value.to_string()
}

/// `/^[\n\t ,[\]{}#&*!|>'"%@`]|^[?-]$|^[?-][ \t]|[\n:][ \t]|[ \t]\n|[\n\t ]#|[\n\t :]$/`
fn not_plain(v: &str) -> bool {
    let chars: Vec<char> = v.chars().collect();
    let Some(&first) = chars.first() else { return false };
    if "\n\t ,[]{}#&*!|>'\"%@`".contains(first) {
        return true;
    }
    if (first == '?' || first == '-') && (chars.len() == 1 || chars[1] == ' ' || chars[1] == '\t') {
        return true;
    }
    for w in chars.windows(2) {
        let (a, b) = (w[0], w[1]);
        if (a == '\n' || a == ':') && (b == ' ' || b == '\t') {
            return true;
        }
        if (a == ' ' || a == '\t') && b == '\n' {
            return true;
        }
        if (a == '\n' || a == '\t' || a == ' ') && b == '#' {
            return true;
        }
    }
    let last = *chars.last().unwrap();
    matches!(last, '\n' | '\t' | ' ' | ':')
}

/// Whether a plain scalar would be read back as null, a boolean or a number (YAML 1.2 core).
fn resolves_as_other_type(s: &str) -> bool {
    // null: /^(?:~|[Nn]ull|NULL)?$/
    if matches!(s, "" | "~" | "null" | "Null" | "NULL") {
        return true;
    }
    // bool: /^(?:[Tt]rue|TRUE|[Ff]alse|FALSE)$/
    if matches!(s, "true" | "True" | "TRUE" | "false" | "False" | "FALSE") {
        return true;
    }
    // int oct /^0o[0-7]+$/, hex /^0x[0-9a-fA-F]+$/
    if let Some(r) = s.strip_prefix("0o") {
        if !r.is_empty() && r.chars().all(|c| ('0'..='7').contains(&c)) {
            return true;
        }
    }
    if let Some(r) = s.strip_prefix("0x") {
        if !r.is_empty() && r.chars().all(|c| c.is_ascii_hexdigit()) {
            return true;
        }
    }
    // nan / inf: /^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$/
    let unsigned = s.strip_prefix(['-', '+']).unwrap_or(s);
    if matches!(unsigned, ".inf" | ".Inf" | ".INF") || matches!(s, ".nan" | ".NaN" | ".NAN") {
        return true;
    }
    // int /^[-+]?[0-9]+$/, float /^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)$/,
    // exp /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+$/
    let (mantissa, exponent) = match unsigned.find(['e', 'E']) {
        Some(i) => (&unsigned[..i], Some(&unsigned[i + 1..])),
        None => (unsigned, None),
    };
    let digits = |t: &str| !t.is_empty() && t.chars().all(|c| c.is_ascii_digit());
    let mantissa_ok = match mantissa.split_once('.') {
        None => digits(mantissa),
        Some((int, frac)) => {
            if int.is_empty() {
                digits(frac)
            } else {
                digits(int) && (frac.is_empty() || digits(frac))
            }
        }
    };
    if !mantissa_ok {
        return false;
    }
    match exponent {
        None => true,
        Some(e) => digits(e.strip_prefix(['-', '+']).unwrap_or(e)),
    }
}

fn quoted(value: &str, ctx: &Ctx) -> String {
    // `singleQuote` is null: single quotes only when the text has double quotes but no single.
    let has_double = value.contains('"');
    let has_single = value.contains('\'');
    if has_double && !has_single {
        single_quoted(value, ctx)
    } else {
        double_quoted(value, ctx)
    }
}

fn single_quoted(value: &str, ctx: &Ctx) -> String {
    let ws_around_nl = value.contains(" \n") || value.contains("\t\n") || value.contains("\n ") || value.contains("\n\t");
    if (ctx.implicit_key && value.contains('\n')) || ws_around_nl {
        return double_quoted(value, ctx);
    }
    let indent = if !ctx.indent.is_empty() {
        ctx.indent.clone()
    } else if contains_document_marker(value) {
        "  ".into()
    } else {
        String::new()
    };
    let escaped = value.replace('\'', "''");
    // `.replace(/\n+/g, `$&\n${indent}`)`
    let mut out = String::from("'");
    let mut chars = escaped.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c == '\n' && chars.peek() != Some(&'\n') {
            out.push('\n');
            out.push_str(&indent);
        }
    }
    out.push('\'');
    out
}

/// JavaScript's `JSON.stringify` for a string.
fn js_json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn double_quoted(value: &str, ctx: &Ctx) -> String {
    let json: Vec<char> = js_json_string(value).chars().collect();
    let indent = if !ctx.indent.is_empty() {
        ctx.indent.clone()
    } else if contains_document_marker(value) {
        "  ".into()
    } else {
        String::new()
    };
    let at = |i: usize| json.get(i).copied();
    let slice = |a: usize, b: usize| json[a..b.min(json.len())].iter().collect::<String>();
    let mut out = String::new();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < json.len() {
        let mut ch = json[i];
        if ch == ' ' && at(i + 1) == Some('\\') && at(i + 2) == Some('n') {
            // A space before a line break is escaped so it is not folded away.
            out.push_str(&slice(start, i));
            out.push_str("\\ ");
            i += 1;
            start = i;
            ch = '\\';
        }
        if ch == '\\' {
            match at(i + 1) {
                Some('u') => {
                    out.push_str(&slice(start, i));
                    let code = slice(i + 2, i + 6);
                    match code.as_str() {
                        "0000" => out.push_str("\\0"),
                        "0007" => out.push_str("\\a"),
                        "000b" => out.push_str("\\v"),
                        "001b" => out.push_str("\\e"),
                        "0085" => out.push_str("\\N"),
                        "00a0" => out.push_str("\\_"),
                        "2028" => out.push_str("\\L"),
                        "2029" => out.push_str("\\P"),
                        c if c.starts_with("00") => {
                            out.push_str("\\x");
                            out.push_str(&c[2..]);
                        }
                        _ => out.push_str(&slice(i, i + 6)),
                    }
                    i += 5;
                    start = i + 1;
                }
                Some('n') => {
                    if ctx.implicit_key || at(i + 2) == Some('"') || json.len() < DOUBLE_QUOTED_MIN_MULTILINE {
                        i += 1;
                    } else {
                        // Folding eats the first line break: write it twice.
                        out.push_str(&slice(start, i));
                        out.push_str("\n\n");
                        while at(i + 2) == Some('\\') && at(i + 3) == Some('n') && at(i + 4) != Some('"') {
                            out.push('\n');
                            i += 2;
                        }
                        out.push_str(&indent);
                        if at(i + 2) == Some(' ') {
                            out.push('\\');
                        }
                        i += 1;
                        start = i + 1;
                    }
                }
                _ => i += 1,
            }
        }
        i += 1;
    }
    if start == 0 {
        json.iter().collect()
    } else {
        out.push_str(&slice(start, json.len()));
        out
    }
}

/// A literal block scalar (`|`, `|-`, `|+`). With `lineWidth: 0` the folded style is never chosen.
fn block(value: &str, ctx: &Ctx) -> String {
    // Blocks cannot end in whitespace after the last line break.
    let trailing_ws_line = value.rfind('\n').is_some_and(|i| {
        let tail = &value[i + 1..];
        !tail.is_empty() && tail.chars().all(|c| c == ' ' || c == '\t')
    });
    if trailing_ws_line {
        return quoted(value, ctx);
    }
    let indent = if !ctx.indent.is_empty() {
        ctx.indent.clone()
    } else if ctx.force_block_indent || contains_document_marker(value) {
        "  ".into()
    } else {
        String::new()
    };
    if value.is_empty() {
        return "|\n".into();
    }
    // Chomping from the whitespace at the end.
    let end_start = value.trim_end_matches(['\n', '\t', ' ']).len();
    let mut end = value[end_start..].to_string();
    let chomp = match end.find('\n') {
        None => "-",
        Some(pos) if value.len() == end.len() || pos != end.len() - 1 => "+",
        Some(_) => "",
    };
    let mut body = value.to_string();
    if !end.is_empty() {
        body.truncate(body.len() - end.len());
        if end.ends_with('\n') {
            end.pop();
        }
        end = indent_newline_runs_not_at_end(&end, &indent);
    }
    // Leading line breaks go into `start`; spaces before the first text set the indentation
    // indicator.
    let mut start_with_space = false;
    let mut start_nl: Option<usize> = None;
    for (i, c) in body.char_indices() {
        match c {
            ' ' => start_with_space = true,
            '\n' => start_nl = Some(i),
            _ => break,
        }
    }
    let start_len = start_nl.map_or(0, |p| p + 1);
    let mut start = body[..start_len].to_string();
    let rest = body[start_len..].to_string();
    if !start.is_empty() {
        start = indent_newline_runs(&start, &indent);
    }
    let indent_size = if indent.is_empty() { "1" } else { "2" };
    let header = format!("{}{}", if start_with_space { indent_size } else { "" }, chomp);
    let rest = indent_newline_runs(&rest, &indent);
    format!("|{header}\n{indent}{start}{rest}{end}")
}

/// `.replace(/\n+/g, `$&${indent}`)`
fn indent_newline_runs(s: &str, indent: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c == '\n' && chars.peek() != Some(&'\n') {
            out.push_str(indent);
        }
    }
    out
}

/// `.replace(/(^|(?<!\n))\n+(?!\n|$)/g, `$&${indent}`)`: runs of line breaks that are not at the
/// very end get the indent.
fn indent_newline_runs_not_at_end(s: &str, indent: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    for (i, &c) in chars.iter().enumerate() {
        out.push(c);
        if c == '\n' && chars.get(i + 1) != Some(&'\n') && i + 1 < chars.len() {
            out.push_str(indent);
        }
    }
    out
}

