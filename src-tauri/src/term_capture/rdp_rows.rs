//! Validate a rendered range against the prompt where this command was typed.
//! This prevents matching a previous invocation of the same command.

const MAX_DELIVERED: usize = 120_000;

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

/// `expected` after the start that `echo` shows. The console echoes a
/// character its code page cannot show (e.g. `✓` under GBK) as `?`; one
/// outside the BMP as one or two of them.
fn strip_echo<'a>(expected: &'a str, echo: &str) -> Option<&'a str> {
    expected
        .strip_prefix(echo)
        .or_else(|| strip_replaced(expected, echo, 1))
        .or_else(|| strip_replaced(expected, echo, 2))
}

fn strip_replaced<'a>(expected: &'a str, echo: &str, marks_per_pair: usize) -> Option<&'a str> {
    let mut rest = expected;
    let mut shown = echo.chars();
    while let Some(e) = shown.next() {
        let mut chars = rest.chars();
        let c = chars.next()?;
        if e != c {
            if e != '?' || c.is_ascii() {
                return None;
            }
            if c.len_utf16() == 2 && marks_per_pair == 2 && shown.next() != Some('?') {
                return None;
            }
        }
        rest = chars.as_str();
    }
    Some(rest)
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
        expected = strip_echo(expected, part)
            .or_else(|| strip_echo(expected.trim_start_matches(' '), part))?;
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
            Some(rest) => strip_echo(command, rest.trim_start_matches(' ')).is_none(),
        }
    }

    /// A fallback to the byte stream gives only the new fragment.
    pub(crate) fn remember(&mut self, text: &str) -> bool {
        if text.is_empty() {
            return true;
        }
        let separate = !self.delivered.is_empty();
        if self.delivered.len() + usize::from(separate) + text.len() > MAX_DELIVERED {
            return false;
        }
        if separate {
            self.delivered.push('\n');
        }
        self.delivered.push_str(text);
        true
    }

    /// Read-Host and progress displays can rewrite an already reported row.
    /// Resume at the first changed row, preserving any duplicates after it.
    fn new_lines<'a>(&self, mut body: &'a str) -> &'a str {
        if self.delivered.is_empty() {
            return body;
        }
        for old in self.delivered.split('\n') {
            let (line, rest) = body.split_once('\n').unwrap_or((body, ""));
            if line != old {
                break;
            }
            body = rest;
        }
        body
    }

    /// A rendered partial reply covers the entire command so far. Replace
    /// the previous snapshot, including any prompt the user just answered.
    pub(crate) fn partial(&mut self, row: u64, text: &str, command: &str) -> Option<String> {
        let body = self.body(row, text, command)?;
        if body.len() > MAX_DELIVERED {
            return None;
        }
        let out = self.new_lines(body).to_owned();
        self.delivered.clear();
        self.delivered.push_str(body);
        Some(out)
    }

    pub(crate) fn result<'a>(&self, row: u64, text: &'a str, command: &str) -> Option<&'a str> {
        let (before, end) = text.rsplit_once('\n')?;
        if !is_prompt(end.trim_end()) {
            return None;
        }
        Some(self.new_lines(self.body(row, before, command)?))
    }

    /// ConPTY can repaint the command one row above the old cursor when
    /// scrolling. The caller excludes any pre-existing matching echo.
    /// Prefer the original position. Do not search the output.
    fn body<'a>(&self, row: u64, text: &'a str, command: &str) -> Option<&'a str> {
        let after_echo = |s: &'a str| {
            let input = s.strip_prefix(&self.text)?.strip_prefix(' ')?;
            after_command(input, command)
        };
        match self.row.checked_sub(row)? {
            0 => after_echo(text),
            1 => text
                .split_once('\n')
                .and_then(|(_, rest)| after_echo(rest))
                .or_else(|| after_echo(text)),
            _ => None,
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
        assert_eq!(
            after_command(multiline, "Write-Output '中文'"),
            Some("   same\n\nsame")
        );
        assert_eq!(after_command("abc\ndef\nresult", "abcdef"), Some("result"));
        assert_eq!(after_command("abc\n\ndef\nresult", "abcdef"), None);
        assert_eq!(after_command("abc\nother\nresult", "abcdef"), None);
        assert_eq!(after_command("abc\nresult", ""), None);
    }

    #[test]
    fn an_echo_shows_characters_outside_the_code_page_as_question_marks() {
        let cmd = "Write-Output \"中文输出 ✓\"; 'x'";
        assert_eq!(
            after_command("Write-Output \"中文输出 ?\"; 'x'\nout", cmd),
            Some("out")
        );
        // Wrapped, with the replacement right at the wrap.
        assert_eq!(
            after_command("Write-Output \"中文输出 \n?\"; 'x'\nout", cmd),
            Some("out")
        );
        // A character outside the BMP may show as one or two marks.
        assert_eq!(after_command("echo ?\nout", "echo 😀"), Some("out"));
        assert_eq!(after_command("echo ??\nout", "echo 😀"), Some("out"));
        assert_eq!(after_command("echo ??\nout", "echo 😀😀"), Some("out"));
        assert_eq!(after_command("echo ????\nout", "echo 😀😀"), Some("out"));
        // Only for non-ASCII: an ASCII mismatch is still a different command.
        assert_eq!(after_command("echo ?\nout", "echo a"), None);
        assert_eq!(after_command("echo ??\nout", "echo ✓"), None);
        assert_eq!(after_command("echo ?\nout", "echo ?"), Some("out"));
        let p = Prompt::new(3, "PS C:\\>").unwrap();
        assert!(!p.allow_previous("PS C:\\> echo ?", "echo ✓"));
        assert!(p.allow_previous("PS C:\\> echo b", "echo ✓"));
        assert_eq!(
            p.result(3, "PS C:\\> echo ?\n✓l\nPS C:\\>", "echo ✓"),
            Some("✓l")
        );
    }

    #[test]
    fn continuation_skips_only_complete_unchanged_lines() {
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
            Some("sameX")
        );
        assert_eq!(
            p.result(8, "PS C:\\> slow\nfirst\nsame\nPS C:\\>", "slow"),
            Some("")
        );
        assert_eq!(
            p.result(8, "PS C:\\> slow\nfirst\nnew\nsame\nPS C:\\>", "slow"),
            Some("new\nsame")
        );
        assert_eq!(
            p.result(8, "PS C:\\> other\nfirst\nnew\nPS C:\\>", "slow"),
            None
        );
        assert!(!p.remember(&"x".repeat(120_001)));
    }

    #[test]
    fn successive_answers_replace_partial_rows_without_replaying_earlier_output() {
        let mut p = Prompt::new(8, "PS C:\\>").unwrap();
        let first = "old\nPS C:\\> ask\nstart\nq1:";
        assert_eq!(p.partial(7, first, "ask").as_deref(), Some("start\nq1:"));
        assert_eq!(p.partial(7, first, "ask").as_deref(), Some(""));
        assert_eq!(p.partial(7, first, "other"), None);
        let second = format!("{first} yes\n\nq2:");
        assert_eq!(
            p.partial(7, &second, "ask").as_deref(),
            Some("q1: yes\n\nq2:")
        );
        let end = format!("{second} 是\n  same\n  same\nPS D:\\>");
        assert_eq!(p.result(7, &end, "ask"), Some("q2: 是\n  same\n  same"));
    }

    #[test]
    fn running_output_preserves_prompt_like_rows_and_blank_lines() {
        let mut p = Prompt::new(8, "PS C:\\>").unwrap();
        let text = "PS C:\\> watch\n\nPS D:\\>";
        assert_eq!(p.partial(8, text, "watch").as_deref(), Some("\nPS D:\\>"));
        let end = format!("{text}\n\n  last\nPS C:\\>");
        assert_eq!(p.result(8, &end, "watch"), Some("\n  last"));
        assert_eq!(p.partial(8, "PS C:\\> wat", "watch"), None);
        assert_eq!(p.partial(6, text, "watch"), None);
    }

    #[test]
    fn noisy_stream_fragment_cannot_hide_the_final_rendered_result() {
        let mut p = Prompt::new(8, "PS C:\\>").unwrap();
        assert!(p.remember("ask\nq1: P"));
        let text = "PS C:\\> ask\nq1: yes\nanswer=[yes]\nline-2\nline-3\nPS C:\\>";
        assert_eq!(
            p.result(8, text, "ask"),
            Some("q1: yes\nanswer=[yes]\nline-2\nline-3")
        );
        assert_eq!(
            p.result(8, "PS C:\\> ask\nq1: yes\nstill running", "ask"),
            None
        );
    }
}
