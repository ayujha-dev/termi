/// Quote-aware shell lexer for dialect translation and safety classification.
/// Preserves original token slices alongside quote-stripped normalized values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub raw: String,
    pub value: String,
}

/// Splits a command line into top-level pipeline/chain segments separated by
/// unquoted `|`, `&&`, `||`, or `;`.
pub fn split_segments(input: &str) -> Vec<String> {
    split_segments_ext(input, false)
}

/// Like `split_segments`, with opt-in splitting on unquoted `\n` and single `&`.
pub fn split_segments_ext(input: &str, split_newlines_and_bg: bool) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut chars = input.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;

    while let Some(c) = chars.next() {
        if in_single {
            current.push(c);
            if c == '\'' {
                in_single = false;
            }
            continue;
        }
        if in_double {
            current.push(c);
            if c == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            } else if c == '"' {
                in_double = false;
            }
            continue;
        }

        match c {
            '\\' => {
                current.push(c);
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            '\'' => {
                in_single = true;
                current.push(c);
            }
            '"' => {
                in_double = true;
                current.push(c);
            }
            ';' => {
                push_trimmed(&mut segments, &mut current);
            }
            '\n' if split_newlines_and_bg => {
                push_trimmed(&mut segments, &mut current);
            }
            '|' => {
                if chars.peek() == Some(&'|') {
                    chars.next();
                }
                push_trimmed(&mut segments, &mut current);
            }
            '&' => {
                if chars.peek() == Some(&'&') {
                    chars.next();
                    push_trimmed(&mut segments, &mut current);
                } else if split_newlines_and_bg {
                    push_trimmed(&mut segments, &mut current);
                } else {
                    current.push(c);
                }
            }
            _ => current.push(c),
        }
    }

    push_trimmed(&mut segments, &mut current);
    segments
}

/// Returns `true` if `input` ends with an unclosed single or double quote.
pub fn has_unbalanced_quotes(input: &str) -> bool {
    let mut chars = input.chars();
    let mut in_single = false;
    let mut in_double = false;

    while let Some(c) = chars.next() {
        if in_single {
            if c == '\'' {
                in_single = false;
            }
            continue;
        }
        if in_double {
            if c == '\\' {
                let _ = chars.next();
            } else if c == '"' {
                in_double = false;
            }
            continue;
        }
        match c {
            '\\' => {
                let _ = chars.next();
            }
            '\'' => in_single = true,
            '"' => in_double = true,
            _ => {}
        }
    }

    in_single || in_double
}

/// Splits a command line into segments while preserving the separators so
/// translated segments can be reconstructed faithfully.
pub fn split_segments_with_seps(input: &str) -> Vec<(String, &'static str)> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut chars = input.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;

    while let Some(c) = chars.next() {
        if in_single {
            current.push(c);
            if c == '\'' {
                in_single = false;
            }
            continue;
        }
        if in_double {
            current.push(c);
            if c == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            } else if c == '"' {
                in_double = false;
            }
            continue;
        }

        match c {
            '\\' => {
                current.push(c);
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            '\'' => {
                in_single = true;
                current.push(c);
            }
            '"' => {
                in_double = true;
                current.push(c);
            }
            ';' => {
                out.push((current.trim().to_string(), "; "));
                current.clear();
            }
            '|' => {
                if chars.peek() == Some(&'|') {
                    chars.next();
                    out.push((current.trim().to_string(), " || "));
                } else {
                    out.push((current.trim().to_string(), " | "));
                }
                current.clear();
            }
            '&' => {
                if chars.peek() == Some(&'&') {
                    chars.next();
                    out.push((current.trim().to_string(), " && "));
                    current.clear();
                } else {
                    current.push(c);
                }
            }
            _ => current.push(c),
        }
    }

    let trimmed = current.trim().to_string();
    if !trimmed.is_empty() {
        out.push((trimmed, ""));
    }
    out
}

fn push_trimmed(segments: &mut Vec<String>, current: &mut String) {
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        segments.push(trimmed.to_string());
    }
    current.clear();
}

/// Tokenizes a single command segment, keeping adjacent quoted fragments joined
/// into one word and unescaping unquoted backslashes / PowerShell backticks.
pub fn tokenize(input: &str, powershell_escapes: bool) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut chars = input.chars().peekable();

    while let Some(&ch) = chars.peek() {
        if ch.is_whitespace() {
            chars.next();
            continue;
        }

        let mut raw = String::new();
        let mut value = String::new();
        let mut in_single = false;
        let mut in_double = false;

        while let Some(c) = chars.next() {
            if in_single {
                raw.push(c);
                if c == '\'' {
                    if powershell_escapes && chars.peek() == Some(&'\'') {
                        raw.push(chars.next().unwrap());
                        value.push('\'');
                    } else {
                        in_single = false;
                    }
                } else {
                    value.push(c);
                }
                continue;
            }
            if in_double {
                raw.push(c);
                if c == '"' {
                    in_double = false;
                } else if (powershell_escapes && c == '`') || (!powershell_escapes && c == '\\') {
                    if let Some(next) = chars.next() {
                        raw.push(next);
                        value.push(next);
                    }
                } else {
                    value.push(c);
                }
                continue;
            }

            if c.is_whitespace() {
                break;
            }

            match c {
                '\'' => {
                    in_single = true;
                    raw.push(c);
                }
                '"' => {
                    in_double = true;
                    raw.push(c);
                }
                '\\' if !powershell_escapes => {
                    raw.push(c);
                    if let Some(next) = chars.next() {
                        raw.push(next);
                        value.push(next);
                    }
                }
                '`' if powershell_escapes => {
                    raw.push(c);
                    if let Some(next) = chars.next() {
                        raw.push(next);
                        value.push(next);
                    }
                }
                _ => {
                    raw.push(c);
                    value.push(c);
                }
            }
        }

        if !raw.is_empty() {
            tokens.push(Token { raw, value });
        }
    }

    tokens
}

/// Returns the normalized basename of a command path (e.g. `/bin/rm` -> `rm`,
/// `C:\Windows\System32\taskkill.exe` -> `taskkill.exe`).
pub fn command_basename(cmd: &str) -> &str {
    let idx = cmd.rfind(['/', '\\']);
    match idx {
        Some(pos) => &cmd[pos + 1..],
        None => cmd,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_adjacent_quoted_fragments_and_strips_escapes() {
        let toks = tokenize(r#"r"m" \r\m -rf "/tmp/my dir""#, false);
        assert_eq!(toks[0].value, "rm");
        assert_eq!(toks[1].value, "rm");
        assert_eq!(toks[2].value, "-rf");
        assert_eq!(toks[3].value, "/tmp/my dir");
    }

    #[test]
    fn splits_pipelines_without_breaking_quotes() {
        let segs = split_segments(r#"echo "a | b" | sh -c 'rm -rf /' && ls"#);
        assert_eq!(segs.len(), 3);
        assert_eq!(segs[0], r#"echo "a | b""#);
        assert_eq!(segs[1], "sh -c 'rm -rf /'");
        assert_eq!(segs[2], "ls");
    }

    #[test]
    fn detects_unbalanced_quotes_and_opt_in_newline_or_bg_splitting() {
        assert!(!has_unbalanced_quotes(r#"echo "hello world" 'ok'"#));
        assert!(has_unbalanced_quotes(r#"echo "unterminated"#));
        assert!(has_unbalanced_quotes("echo 'unterminated"));
        assert!(!has_unbalanced_quotes(r#"echo \"escaped"#));

        // Default split_segments keeps newline and single `&` intact.
        let default_segs = split_segments("echo a\necho b & ls");
        assert_eq!(default_segs.len(), 1);

        // Opt-in split_segments_ext splits on unquoted `\n` and single `&`.
        let ext_segs = split_segments_ext("echo a\necho b & ls", true);
        assert_eq!(ext_segs, vec!["echo a", "echo b", "ls"]);

        // Quoted newline/ampersand stays intact.
        let quoted_ext = split_segments_ext("echo \"a\nb & c\" & pwd", true);
        assert_eq!(quoted_ext, vec!["echo \"a\nb & c\"", "pwd"]);
    }
}
