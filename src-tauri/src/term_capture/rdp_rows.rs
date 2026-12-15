//! Validate a rendered range against the prompt where this command was typed.
//! This prevents matching a previous invocation of the same command.
#[derive(Debug)]
pub(crate) struct Prompt {
    pub(crate) row: u64,
    pub(crate) include_previous: bool,
    text: String,
    delivered: String,
}

fn is_prompt(s: &str) -> bool {
    s.strip_prefix("PS ")
        .and_then(|s| s.strip_suffix('>'))
        .is_some_and(|path| !path.is_empty() && !path.contains(['>', '\r', '\n']))
}

/// Consume only complete physical rows of a submitted command. Terminal
/// renderers can omit spaces at a wrap. Never trim the returned output.
pub(super) fn after_command<'a>(mut text: &'a str, command: &str) -> Option<&'a str> {
    let mut expected = command.trim();
    if expected.is_empty() || command.contains(['\r', '\n']) {
        return None;
    }
    loop {
        let (part, next) = text.split_once('\n').unwrap_or((text, ""));
        if part.is_empty() {
            return None;
        }
        expected = expected
            .strip_prefix(part)
            .or_else(|| expected.trim_start_matches(' ').strip_prefix(part))?;
        if expected.is_empty() {
            return Some(next);
        }
        text = next;
    }
}

impl Prompt {
    pub(crate) fn new(row: u64, text: &str) -> Option<Self> {
        let text = text.trim_end();
        is_prompt(text).then(|| Self {
            row,
            include_previous: false,
            text: text.to_owned(),
            delivered: String::new(),
        })
    }

    /// A command with no output leaves its echo immediately above the prompt.
    /// That row is still usable after scrolling unless it could already be
    /// the current command (including its first wrapped row).
    pub(crate) fn allow_previous(&self, previous: &str, command: &str) -> bool {
        match previous.strip_prefix(&self.text) {
            None => true,
            Some(rest) => !command.starts_with(rest.trim_start_matches(' ')),
        }
    }

    /// Keep just enough of earlier partial replies to verify an exact prefix on completion.
    pub(crate) fn remember(&mut self, text: &str) -> bool {
        if text.is_empty() {
            return true;
        }
        if self.delivered.len() + text.len() > 120_000 {
            return false;
        }
        if !self.delivered.is_empty() {
            self.delivered.push('\n');
        }
        self.delivered.push_str(text);
        true
    }

    /// ConPTY can repaint the command one row above the old cursor when
    /// scrolling. The caller excludes any pre-existing matching echo.
    /// Prefer the original position. Do not search the output.
    pub(crate) fn result<'a>(&self, row: u64, text: &'a str, command: &str) -> Option<&'a str> {
        match self.row.checked_sub(row)? {
            0 => self.between_prompts(text, command),
            1 => self
                .between_prompts(text.split_once('\n')?.1, command)
                .or_else(|| self.between_prompts(text, command)),
            _ => None,
        }
    }

    fn between_prompts<'a>(&self, text: &'a str, command: &str) -> Option<&'a str> {
        let (before, end) = text.rsplit_once('\n')?;
        if !is_prompt(end.trim_end()) {
            return None;
        }
        let input = before.strip_prefix(&self.text)?.strip_prefix(' ')?;
        let rest = after_command(input, command)?;
        if self.delivered.is_empty() {
            return Some(rest);
        }
        let suffix = rest.strip_prefix(&self.delivered)?;
        if suffix.is_empty() {
            Some("")
        } else {
            suffix.strip_prefix('\n')
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_both_prompts_and_preserves_real_content() {
        let p = Prompt::new(54, "PS C:\\> ").unwrap();
        let text = "PS C:\\> test\n  中文\n\nPS C:\\> test\nsame\nsame\nPS D:\\>";
        assert_eq!(
            p.result(54, text, "test"),
            Some("  中文\n\nPS C:\\> test\nsame\nsame")
        );
        assert_eq!(p.result(52, text, "test"), None);
        assert_eq!(p.result(55, text, "test"), None);
        assert_eq!(
            p.result(53, "PS C:\\> test\nresult\nPS C:\\>", "test"),
            Some("result")
        );
        assert_eq!(
            p.result(53, "older row\nPS C:\\> test\nresult\nPS C:\\>", "test"),
            Some("result")
        );
        assert_eq!(p.result(54, text, "tes"), None);
        assert_eq!(p.result(54, "PS C:\\> test\nunfinished", "test"), None);
        assert_eq!(p.result(54, "PS D:\\> test\nPS D:\\>", "test"), None);
        assert_eq!(p.result(54, "PS C:\\> test\nPS C:\\>", "test"), Some(""));
        assert_eq!(
            p.result(
                54,
                "PS C:\\> Write-Output\n'中\n文'\n中文\nPS C:\\>",
                "Write-Output '中文'"
            ),
            Some("中文")
        );
    }

    #[test]
    fn distinguish_a_different_silent_command_from_a_repeated_echo() {
        let p = Prompt::new(16, "PS C:\\>").unwrap();
        let cmd = "Write-Output 'first'; Write-Output 'second'";
        assert!(p.allow_previous("PS C:\\> $null = 7*19", cmd));
        assert!(p.allow_previous("PS C:\\> Write-Output 'other'", cmd));
        assert!(!p.allow_previous(&format!("PS C:\\> {cmd}"), cmd));
        assert!(!p.allow_previous("PS C:\\> Write-Output 'fi", cmd));
        assert!(!p.allow_previous("PS C:\\>", cmd));
    }

    #[test]
    fn require_a_complete_command_even_at_a_wrap() {
        let multiline = "Write-Output\n '中\n文'\n   same\n\nsame";
        assert_eq!(after_command(multiline, "Write-Output '中文'"), Some("   same\n\nsame"));
        assert_eq!(after_command("abc\ndef\nresult", "abcdef"), Some("result"));
        assert_eq!(after_command("abc\n\ndef\nresult", "abcdef"), None);
        assert_eq!(after_command("abc\nother\nresult", "abcdef"), None);
        assert_eq!(after_command("abc\nresult", ""), None);
    }

    #[test]
    fn continuation_requires_the_exact_delivered_prefix() {
        let mut p = Prompt::new(8, "PS C:\\>").unwrap();
        assert!(p.remember("first"));
        assert!(p.remember("same"));
        assert_eq!(
            p.result(
                8,
                "PS C:\\> slow\nfirst\nsame\nsame\n  last\nPS C:\\>",
                "slow"
            ),
            Some("same\n  last")
        );
        assert_eq!(
            p.result(8, "PS C:\\> slow\nfirst\nsameX\nPS C:\\>", "slow"),
            None
        );
        assert!(!p.remember(&"x".repeat(120_001)));
    }
}
