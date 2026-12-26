pub struct RedactionResult {
    pub text: String,
    pub count: usize,
}

const REDACTED: &str = "[REDACTED]";
const REDACTED_PEM: &str = "[REDACTED:PEM]";

pub fn redact_secrets(input: &str) -> RedactionResult {
    let mut count = 0usize;
    let text = redact_pem_blocks(input, &mut count);
    let text = redact_cli_flags(&text, &mut count);
    let text = redact_auth_headers(&text, &mut count);
    let text = redact_env_assignments(&text, &mut count);
    let text = redact_prefixed_tokens(&text, &mut count);
    let text = redact_jwts(&text, &mut count);
    RedactionResult { text, count }
}

fn is_tok_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
}

fn is_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !(bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_')
}

fn redact_pem_blocks(input: &str, count: &mut usize) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("-----BEGIN ") {
        let after_begin = &rest[start..];
        let Some(begin_end_rel) = after_begin.find("-----") else {
            out.push_str(rest);
            return out;
        };
        let label_end = start + 11 + after_begin[11..].find("-----").unwrap_or(begin_end_rel);
        let label = &rest[start + 11..label_end];
        if !label.contains("PRIVATE KEY") {
            let advance = label_end + 5;
            out.push_str(&rest[..advance]);
            rest = &rest[advance..];
            continue;
        }
        let search_from = label_end + 5;
        let end_marker = format!("-----END {label}-----");
        if let Some(end_rel) = rest[search_from..].find(&end_marker) {
            out.push_str(&rest[..start]);
            out.push_str(REDACTED_PEM);
            *count += 1;
            rest = &rest[search_from + end_rel + end_marker.len()..];
        } else {
            out.push_str(&rest[..start]);
            out.push_str(REDACTED_PEM);
            *count += 1;
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn redact_cli_flags(input: &str, count: &mut usize) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let matched = ["--password", "--token"]
            .iter()
            .find(|flag| bytes[i..].starts_with(flag.as_bytes()));
        if let Some(flag) = matched {
            if is_boundary_before(bytes, i) {
                let after = i + flag.len();
                if after < bytes.len() && (bytes[after] == b'=' || bytes[after] == b' ') {
                    out.push_str(flag);
                    out.push(bytes[after] as char);
                    let mut vstart = after + 1;
                    while bytes[after] == b' ' && vstart < bytes.len() && bytes[vstart] == b' ' {
                        out.push(' ');
                        vstart += 1;
                    }
                    let vend = scan_value_end(bytes, vstart);
                    let val = &input[vstart..vend];
                    if !val.is_empty() && !val.starts_with("[REDACTED") {
                        out.push_str(REDACTED);
                        *count += 1;
                    } else {
                        out.push_str(val);
                    }
                    i = vend;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn scan_value_end(bytes: &[u8], start: usize) -> usize {
    if start >= bytes.len() {
        return start;
    }
    if bytes[start] == b'"' || bytes[start] == b'\'' {
        let quote = bytes[start];
        let mut j = start + 1;
        while j < bytes.len() && bytes[j] != quote && bytes[j] != b'\n' {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == quote {
            return j + 1;
        }
        return j;
    }
    let mut j = start;
    while j < bytes.len() && !bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    j
}

fn redact_auth_headers(input: &str, count: &mut usize) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let matched = ["Bearer ", "Basic "].iter().find(|prefix| {
            bytes[i..].len() >= prefix.len()
                && bytes[i..i + prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
        });
        if let Some(prefix) = matched {
            if is_boundary_before(bytes, i) {
                let vstart = i + prefix.len();
                let mut vend = vstart;
                while vend < bytes.len() && is_tok_char(bytes[vend]) {
                    vend += 1;
                }
                let val = &input[vstart..vend];
                if !val.is_empty() && !val.starts_with("[REDACTED") {
                    out.push_str(&input[i..vstart]);
                    out.push_str(REDACTED);
                    *count += 1;
                    i = vend;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_env_assignments(input: &str, count: &mut usize) -> String {
    let mut out = String::with_capacity(input.len());
    for (idx, line) in input.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let trimmed = line.trim_start();
        let after_export = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        if let Some(eq_pos) = after_export.find('=') {
            let key = after_export[..eq_pos].trim();
            let key_upper = key.to_ascii_uppercase();
            let is_valid_key = !key.is_empty()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_');
            let is_secret_key = key_upper.ends_with("_KEY")
                || key_upper.ends_with("_TOKEN")
                || key_upper.ends_with("_SECRET");
            if is_valid_key && is_secret_key {
                let prefix_len = line.len() - after_export.len() + eq_pos + 1;
                let value = after_export[eq_pos + 1..].trim();
                if !value.is_empty() && !value.starts_with("[REDACTED") {
                    out.push_str(&line[..prefix_len]);
                    out.push_str(REDACTED);
                    *count += 1;
                    continue;
                }
            }
        }
        out.push_str(line);
    }
    out
}

fn redact_prefixed_tokens(input: &str, count: &mut usize) -> String {
    const RULES: &[(&str, usize, bool)] = &[
        ("AKIA", 16, true),
        ("ASIA", 16, true),
        ("github_pat_", 16, false),
        ("ghp_", 16, false),
        ("gho_", 16, false),
        ("ghu_", 16, false),
        ("ghs_", 16, false),
        ("ghr_", 16, false),
        ("glpat-", 12, false),
        ("sk-ant-", 12, false),
        ("sk-proj-", 16, false),
        ("sk-", 16, false),
        ("xoxb-", 12, false),
        ("xoxa-", 12, false),
        ("xoxp-", 12, false),
        ("xoxr-", 12, false),
        ("xoxs-", 12, false),
        ("sk_live_", 12, false),
        ("pk_live_", 12, false),
        ("rk_live_", 12, false),
        ("sk_test_", 12, false),
        ("pk_test_", 12, false),
        ("rk_test_", 12, false),
    ];

    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let mut replaced = false;
        if is_boundary_before(bytes, i) {
            for &(prefix, min_tail, upper_alnum_only) in RULES {
                if bytes[i..].starts_with(prefix.as_bytes()) {
                    let start = i + prefix.len();
                    let mut end = start;
                    while end < bytes.len() {
                        let b = bytes[end];
                        let ok = if upper_alnum_only {
                            b.is_ascii_uppercase() || b.is_ascii_digit()
                        } else {
                            b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
                        };
                        if !ok {
                            break;
                        }
                        end += 1;
                    }
                    if end - start >= min_tail {
                        out.push_str(REDACTED);
                        *count += 1;
                        i = end;
                        replaced = true;
                        break;
                    }
                }
            }
        }
        if !replaced {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn redact_jwts(input: &str, count: &mut usize) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if is_boundary_before(bytes, i) && bytes[i..].starts_with(b"eyJ") {
            let mut end = i;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric()
                    || matches!(bytes[end], b'_' | b'-' | b'.'))
            {
                end += 1;
            }
            let cand = &input[i..end];
            let mut parts = cand.split('.');
            if let (Some(h), Some(p), Some(s), None) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            {
                if h.len() >= 8 && p.starts_with("eyJ") && p.len() >= 8 && s.len() >= 4 {
                    out.push_str(REDACTED);
                    *count += 1;
                    i = end;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_aws_github_gitlab_openai_anthropic_slack_stripe_tokens() {
        let sample = [
            "aws=AKIAIOSFODNN7EXAMPLE",
            "aws_temp=ASIAIOSFODNN7EXAMPLE",
            "gh=ghp_1234567890abcdefghij1234567890",
            "gh_pat=github_pat_11ABCDEF0123456789_abcdefghijklmnop",
            "gl=glpat-abcdef0123456789xyz",
            "oai=sk-proj-1234567890abcdefghijklmnop",
            "ant=sk-ant-api03-1234567890abcdefghijklmnop",
            "slack=xoxb-1234567890-1234567890-abcdefghijklmnop",
            "stripe=sk_live_1234567890abcdefghijklmnop",
        ]
        .join("\n");

        let res = redact_secrets(&sample);
        assert_eq!(res.count, 9, "expected 9 secrets redacted, got: {}", res.text);
        for leaked in [
            "AKIAIOSFODNN7EXAMPLE",
            "ASIAIOSFODNN7EXAMPLE",
            "ghp_1234567890",
            "github_pat_11ABCDEF",
            "glpat-abcdef012345",
            "sk-proj-1234567890",
            "sk-ant-api03-123456",
            "xoxb-1234567890",
            "sk_live_1234567890",
        ] {
            assert!(!res.text.contains(leaked), "leaked token prefix: {leaked}");
        }
    }

    #[test]
    fn redacts_jwt_and_bearer_and_basic_headers() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-xyz";
        let sample = format!(
            "Authorization: Bearer {jwt}\nAuthorization: Basic dXNlcjpwYXNz\ntok={jwt}"
        );

        let res = redact_secrets(&sample);
        assert!(res.count >= 3, "expected >=3 redactions, got {}", res.count);
        assert!(!res.text.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!res.text.contains("dXNlcjpwYXNz"));
        assert!(res.text.contains("Bearer [REDACTED]"));
        assert!(res.text.contains("Basic [REDACTED]"));
    }

    #[test]
    fn redacts_pem_blocks_env_assignments_and_cli_flags() {
        let sample = "\
-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=
-----END OPENSSH PRIVATE KEY-----
export OPENAI_API_KEY=\"my-super-secret-value\"
DB_TOKEN=abc123def456
APP_SECRET='topsecret'
curl --token mytok123 --password=hunter2 https://example.com";

        let res = redact_secrets(sample);
        assert_eq!(res.count, 6, "redacted text:\n{}", res.text);
        for leaked in [
            "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=",
            "my-super-secret-value",
            "abc123def456",
            "topsecret",
            "mytok123",
            "hunter2",
        ] {
            assert!(!res.text.contains(leaked), "leaked secret: {leaked}");
        }
        assert!(res.text.contains("OPENAI_API_KEY=[REDACTED]"));
        assert!(res.text.contains("--token [REDACTED]"));
        assert!(res.text.contains("--password=[REDACTED]"));
    }

    #[test]
    fn preserves_normal_terminal_output_without_false_positives() {
        let sample = "cargo test\nrunning 21 tests\ntest result: ok. 21 passed; 0 failed\n";
        let res = redact_secrets(sample);
        assert_eq!(res.count, 0);
        assert_eq!(res.text, sample);
    }
}
