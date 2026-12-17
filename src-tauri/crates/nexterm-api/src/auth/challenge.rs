//! `WWW-Authenticate` values (RFC 7235 §4.1): several challenges per header, auth-params with
//! quoted strings (commas inside quotes, `\"` escapes), and token68 credentials (NTLM's base64
//! message).

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Challenge {
    pub scheme: String,
    pub token68: Option<String>,
    pub params: Vec<(String, String)>,
}

impl Challenge {
    pub fn is(&self, scheme: &str) -> bool {
        self.scheme.eq_ignore_ascii_case(scheme)
    }

    pub fn param(&self, name: &str) -> Option<&str> {
        self.params.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~".contains(c)
}

fn is_token68(s: &str) -> bool {
    let body = s.trim_end_matches('=');
    !body.is_empty() && body.chars().all(|c| c.is_ascii_alphanumeric() || "-._~+/".contains(c))
}

/// Splits at commas outside quoted strings.
fn split_items(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut in_quote = false;
    let mut escaped = false;
    for (i, c) in s.char_indices() {
        if in_quote {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_quote = false;
            }
            continue;
        }
        match c {
            '"' => in_quote = true,
            ',' => {
                out.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    out.push(&s[start..]);
    out
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    let Some(inner) = v.strip_prefix('"') else { return v.to_string() };
    let mut out = String::new();
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(n) = chars.next() {
                    out.push(n);
                }
            }
            '"' => break,
            _ => out.push(c),
        }
    }
    out
}

fn param(item: &str) -> Option<(String, String)> {
    let (name, value) = item.split_once('=')?;
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    Some((name.to_string(), unquote(value)))
}

/// All challenges in these header values, in order.
pub fn parse(values: &[String]) -> Vec<Challenge> {
    let mut out: Vec<Challenge> = Vec::new();
    for value in values {
        // Params before the first scheme of a header value belong to nothing.
        let mut current: Option<usize> = None;
        for item in split_items(value) {
            let item = item.trim();
            if item.is_empty() {
                continue;
            }
            let scheme_end = item.find(|c: char| !is_token_char(c)).unwrap_or(item.len());
            let rest = &item[scheme_end..];
            let starts_challenge = scheme_end > 0 && (rest.is_empty() || (rest.starts_with([' ', '\t']) && !rest.trim_start().starts_with('=')));
            if starts_challenge {
                let mut c = Challenge { scheme: item[..scheme_end].to_string(), ..Default::default() };
                let rest = rest.trim();
                if !rest.is_empty() {
                    if is_token68(rest) {
                        c.token68 = Some(rest.to_string());
                    } else if let Some(p) = param(rest) {
                        c.params.push(p);
                    }
                }
                out.push(c);
                current = Some(out.len() - 1);
            } else if let (Some(i), Some(p)) = (current, param(item)) {
                out[i].params.push(p);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(v: &[&str]) -> Vec<Challenge> {
        parse(&v.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn digest_with_quoted_commas() {
        let c = p(&[r#"Digest realm="a, b", qop="auth,auth-int", nonce="n\"1", algorithm=SHA-256, stale=FALSE"#]);
        assert_eq!(c.len(), 1);
        assert!(c[0].is("digest"));
        assert_eq!(c[0].param("realm"), Some("a, b"));
        assert_eq!(c[0].param("QOP"), Some("auth,auth-int"));
        assert_eq!(c[0].param("nonce"), Some("n\"1"));
        assert_eq!(c[0].param("algorithm"), Some("SHA-256"));
        assert_eq!(c[0].param("stale"), Some("FALSE"));
    }

    #[test]
    fn several_challenges_and_token68() {
        let c = p(&[r#"Basic realm="x", Digest realm="y", nonce="z""#, "NTLM", "NTLM TlRMTVNTUAACAAAA==", "Negotiate"]);
        let schemes: Vec<&str> = c.iter().map(|c| c.scheme.as_str()).collect();
        assert_eq!(schemes, ["Basic", "Digest", "NTLM", "NTLM", "Negotiate"]);
        assert_eq!(c[0].param("realm"), Some("x"));
        assert_eq!(c[1].param("realm"), Some("y"));
        assert_eq!(c[1].param("nonce"), Some("z"));
        assert_eq!(c[2].token68, None);
        assert_eq!(c[3].token68.as_deref(), Some("TlRMTVNTUAACAAAA=="));
    }

    #[test]
    fn spaces_around_equals() {
        let c = p(&["Digest realm = \"r\" , nonce= abc"]);
        assert_eq!(c[0].param("realm"), Some("r"));
        assert_eq!(c[0].param("nonce"), Some("abc"));
    }
}
