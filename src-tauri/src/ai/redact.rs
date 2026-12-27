use serde::Serialize;

pub struct RedactionResult {
    pub text: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretMatch {
    pub secret_type: String,
    pub masked: String,
}

#[derive(Debug, Clone)]
pub(crate) struct SecretSpan {
    pub start: usize,
    pub end: usize,
    pub secret_type: &'static str,
    pub replacement: &'static str,
}

const REDACTED: &str = "[REDACTED]";
const REDACTED_PEM: &str = "[REDACTED:PEM]";

pub fn redact_secrets(input: &str) -> RedactionResult {
    let spans = find_secret_spans(input, false);
    if spans.is_empty() {
        return RedactionResult {
            text: input.to_string(),
            count: 0,
        };
    }
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    for span in &spans {
        out.push_str(&input[cursor..span.start]);
        out.push_str(span.replacement);
        cursor = span.end;
    }
    out.push_str(&input[cursor..]);
    RedactionResult {
        text: out,
        count: spans.len(),
    }
}

pub fn detect_secrets(input: &str) -> Vec<SecretMatch> {
    find_secret_spans(input, true)
        .into_iter()
        .map(|span| SecretMatch {
            secret_type: span.secret_type.to_string(),
            masked: obscure_secret(&input[span.start..span.end]),
        })
        .collect()
}

pub fn obscure_secret(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= 8 {
        return "***".to_string();
    }
    let prefix: String = chars.iter().take(6).collect();
    let suffix: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{prefix}...***...{suffix}")
}

fn spans_overlap(existing: &[SecretSpan], start: usize, end: usize) -> bool {
    existing.iter().any(|s| start < s.end && end > s.start)
}

fn push_if_free(spans: &mut Vec<SecretSpan>, span: SecretSpan) {
    if span.start < span.end && !spans_overlap(spans, span.start, span.end) {
        spans.push(span);
    }
}

pub(crate) fn find_secret_spans(input: &str, include_entropy: bool) -> Vec<SecretSpan> {
    let mut spans = Vec::new();
    scan_pem_blocks(input, &mut spans);
    scan_cli_flags(input, &mut spans);
    scan_auth_headers(input, &mut spans);
    scan_env_assignments(input, &mut spans);
    scan_prefixed_tokens(input, &mut spans);
    scan_gemini_keys(input, &mut spans);
    scan_discord_tokens(input, &mut spans);
    scan_jwts(input, &mut spans);
    if include_entropy {
        scan_high_entropy_tokens(input, &mut spans);
    }
    spans.sort_by_key(|s| s.start);
    spans
}

fn is_tok_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
}

fn is_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !(bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_')
}

fn scan_pem_blocks(input: &str, spans: &mut Vec<SecretSpan>) {
    let mut offset = 0usize;
    while let Some(rel) = input[offset..].find("-----BEGIN ") {
        let start = offset + rel;
        let after_begin = &input[start..];
        let Some(label_end_rel) = after_begin.get(11..).and_then(|s| s.find("-----")) else {
            break;
        };
        let label_end = start + 11 + label_end_rel;
        let label = &input[start + 11..label_end];
        let search_from = label_end + 5;
        if !label.contains("PRIVATE KEY") {
            offset = search_from;
            continue;
        }
        let end_marker = format!("-----END {label}-----");
        let end = if let Some(end_rel) = input[search_from..].find(&end_marker) {
            search_from + end_rel + end_marker.len()
        } else {
            input.len()
        };
        push_if_free(
            spans,
            SecretSpan {
                start,
                end,
                secret_type: "pem_private_key",
                replacement: REDACTED_PEM,
            },
        );
        offset = end;
    }
}

fn scan_cli_flags(input: &str, spans: &mut Vec<SecretSpan>) {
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
                    let mut vstart = after + 1;
                    while bytes[after] == b' ' && vstart < bytes.len() && bytes[vstart] == b' ' {
                        vstart += 1;
                    }
                    let vend = scan_value_end(bytes, vstart);
                    let val = &input[vstart..vend];
                    if !val.is_empty() && !val.starts_with("[REDACTED") {
                        push_if_free(
                            spans,
                            SecretSpan {
                                start: vstart,
                                end: vend,
                                secret_type: "cli_secret_flag",
                                replacement: REDACTED,
                            },
                        );
                    }
                    i = vend;
                    continue;
                }
            }
        }
        i += input[i..].chars().next().map(char::len_utf8).unwrap_or(1);
    }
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

fn scan_auth_headers(input: &str, spans: &mut Vec<SecretSpan>) {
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
                    push_if_free(
                        spans,
                        SecretSpan {
                            start: vstart,
                            end: vend,
                            secret_type: "auth_header",
                            replacement: REDACTED,
                        },
                    );
                    i = vend;
                    continue;
                }
            }
        }
        i += input[i..].chars().next().map(char::len_utf8).unwrap_or(1);
    }
}

fn scan_env_assignments(input: &str, spans: &mut Vec<SecretSpan>) {
    let mut line_start = 0usize;
    for line in input.split('\n') {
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
                let raw_val = &after_export[eq_pos + 1..];
                let val = raw_val.trim();
                if !val.is_empty() && !val.starts_with("[REDACTED") {
                    let vstart = line_start + (line.len() - raw_val.len());
                    let vend = line_start + line.len();
                    push_if_free(
                        spans,
                        SecretSpan {
                            start: vstart,
                            end: vend,
                            secret_type: "env_secret",
                            replacement: REDACTED,
                        },
                    );
                }
            }
        }
        line_start += line.len() + 1;
    }
}

fn scan_prefixed_tokens(input: &str, spans: &mut Vec<SecretSpan>) {
    const RULES: &[(&str, usize, bool, &str)] = &[
        ("AKIA", 16, true, "aws_access_key"),
        ("ASIA", 16, true, "aws_temp_key"),
        ("github_pat_", 16, false, "github_token"),
        ("ghp_", 16, false, "github_token"),
        ("gho_", 16, false, "github_token"),
        ("ghu_", 16, false, "github_token"),
        ("ghs_", 16, false, "github_token"),
        ("ghr_", 16, false, "github_token"),
        ("glpat-", 12, false, "gitlab_token"),
        ("sk-ant-", 12, false, "anthropic_api_key"),
        ("sk-proj-", 16, false, "openai_api_key"),
        ("sk-", 16, false, "api_key"),
        ("xoxb-", 12, false, "slack_token"),
        ("xoxa-", 12, false, "slack_token"),
        ("xoxp-", 12, false, "slack_token"),
        ("xoxr-", 12, false, "slack_token"),
        ("xoxs-", 12, false, "slack_token"),
        ("sk_live_", 12, false, "stripe_key"),
        ("pk_live_", 12, false, "stripe_key"),
        ("rk_live_", 12, false, "stripe_key"),
        ("sk_test_", 12, false, "stripe_key"),
        ("pk_test_", 12, false, "stripe_key"),
        ("rk_test_", 12, false, "stripe_key"),
    ];

    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let mut matched = false;
        if is_boundary_before(bytes, i) {
            for &(prefix, min_tail, upper_alnum_only, secret_type) in RULES {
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
                        push_if_free(
                            spans,
                            SecretSpan {
                                start: i,
                                end,
                                secret_type,
                                replacement: REDACTED,
                            },
                        );
                        i = end;
                        matched = true;
                        break;
                    }
                }
            }
        }
        if !matched {
            i += input[i..].chars().next().map(char::len_utf8).unwrap_or(1);
        }
    }
}

fn scan_gemini_keys(input: &str, spans: &mut Vec<SecretSpan>) {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i + 39 <= bytes.len() {
        if is_boundary_before(bytes, i) && bytes[i..].starts_with(b"AIza") {
            let mut end = i + 4;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'_' | b'-'))
            {
                end += 1;
            }
            if end - (i + 4) == 35 {
                push_if_free(
                    spans,
                    SecretSpan {
                        start: i,
                        end,
                        secret_type: "gemini_api_key",
                        replacement: REDACTED,
                    },
                );
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_discord_tokens(input: &str, spans: &mut Vec<SecretSpan>) {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if is_boundary_before(bytes, i) && matches!(bytes[i], b'M' | b'N' | b'O') {
            let mut end = i;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric()
                    || matches!(bytes[end], b'_' | b'-' | b'.'))
            {
                end += 1;
            }
            let cand = &input[i..end];
            let mut parts = cand.split('.');
            if let (Some(p1), Some(p2), Some(p3), None) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            {
                if (24..=26).contains(&p1.len())
                    && p2.len() == 6
                    && (27..=38).contains(&p3.len())
                {
                    push_if_free(
                        spans,
                        SecretSpan {
                            start: i,
                            end,
                            secret_type: "discord_bot_token",
                            replacement: REDACTED,
                        },
                    );
                    i = end;
                    continue;
                }
            }
            i = end.max(i + 1);
            continue;
        }
        i += 1;
    }
}

fn scan_jwts(input: &str, spans: &mut Vec<SecretSpan>) {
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
                    push_if_free(
                        spans,
                        SecretSpan {
                            start: i,
                            end,
                            secret_type: "jwt",
                            replacement: REDACTED,
                        },
                    );
                    i = end;
                    continue;
                }
            }
        }
        i += input[i..].chars().next().map(char::len_utf8).unwrap_or(1);
    }
}

fn shannon_entropy(s: &str) -> f64 {
    let mut counts = [0u32; 256];
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return 0.0;
    }
    for &b in bytes {
        counts[b as usize] += 1;
    }
    let len = bytes.len() as f64;
    let mut entropy = 0.0;
    for &c in &counts {
        if c > 0 {
            let p = c as f64 / len;
            entropy -= p * p.log2();
        }
    }
    entropy
}

fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (idx, &ch) in b.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if ch != b'-' {
                return false;
            }
        } else if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_pure_hex_digest(s: &str) -> bool {
    (32..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn scan_high_entropy_tokens(input: &str, spans: &mut Vec<SecretSpan>) {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let raw_chunk = &input[start..i];
        let trimmed = raw_chunk.trim_matches(|c: char| matches!(c, '\'' | '"' | ',' | ';' | ')' | '('));
        if trimmed.is_empty() {
            continue;
        }
        // Exclude paths, URLs, CLI flags, sha256: digests, and UUIDs.
        if trimmed.contains('/')
            || trimmed.starts_with("http")
            || trimmed.starts_with("--")
            || trimmed.starts_with("sha256:")
            || is_uuid(trimmed)
        {
            continue;
        }
        let rel_offset = raw_chunk.find(trimmed).unwrap_or(0);
        let chunk_start = start + rel_offset;
        let tbytes = trimmed.as_bytes();
        let mut j = 0;
        while j < tbytes.len() {
            let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
            if !is_word(tbytes[j]) {
                j += 1;
                continue;
            }
            let ws = j;
            while j < tbytes.len() && is_word(tbytes[j]) {
                j += 1;
            }
            let token = &trimmed[ws..j];
            if token.len() < 24 {
                continue;
            }
            if is_pure_hex_digest(token) || is_uuid(token) {
                continue;
            }
            let has_upper = token.bytes().any(|b| b.is_ascii_uppercase());
            let has_lower = token.bytes().any(|b| b.is_ascii_lowercase());
            let has_digit = token.bytes().any(|b| b.is_ascii_digit());
            if !((has_upper && has_lower) || has_digit) {
                continue;
            }
            if shannon_entropy(token) >= 3.8 {
                push_if_free(
                    spans,
                    SecretSpan {
                        start: chunk_start + ws,
                        end: chunk_start + j,
                        secret_type: "high_entropy_secret",
                        replacement: REDACTED,
                    },
                );
            }
        }
    }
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

    #[test]
    fn detects_gemini_and_discord_tokens_in_redact_and_detect() {
        let gemini = format!("AIza{}", "SyD-1234567890abcdefghijklmnop12345"); // 39 chars (AIza + 35)
        let discord = format!(
            "{}.{}.{}",
            "MTEwMTIzNDU2Nzg5MDEyMzQ1", "GxAbCd", "1234567890abcdefghijklmnop1234"
        );
        let sample = format!("curl '{gemini}' && echo {discord}");

        let red = redact_secrets(&sample);
        assert_eq!(red.count, 2, "got: {}", red.text);
        assert!(!red.text.contains(&gemini));
        assert!(!red.text.contains(&discord));

        let det = detect_secrets(&sample);
        assert_eq!(det.len(), 2);
        assert!(det.iter().any(|m| m.secret_type == "gemini_api_key"));
        assert!(det.iter().any(|m| m.secret_type == "discord_bot_token"));
        for m in &det {
            assert!(m.masked.contains("***"));
        }
    }

    #[test]
    fn entropy_is_gated_off_for_redact_and_excludes_hex_sha256_uuid_paths_flags() {
        let high_ent = "Xk9mP2qR7vL4nW8jB5cT1yZ6hF3gD0aS";
        let sha1 = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
        let sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let sha256_prefixed = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let uuid = "550e8400-e29b-41d4-a716-446655440000";
        let path = "/Users/dev/project/some-very-long-directory-name-12345/file.rs";
        let url = "https://example.com/very-long-path-with-MixedCase1234567890";
        let flag = "--some-very-long-flag-name-MixedCase1234567890";

        // redact_secrets has include_entropy = false.
        let red = redact_secrets(high_ent);
        assert_eq!(red.count, 0);
        assert_eq!(red.text, high_ent);

        // detect_secrets has include_entropy = true.
        let det_pos = detect_secrets(&format!("echo {high_ent}"));
        assert_eq!(det_pos.len(), 1);
        assert_eq!(det_pos[0].secret_type, "high_entropy_secret");

        for benign in [sha1, sha256, sha256_prefixed, uuid, path, url, flag] {
            let det = detect_secrets(&format!("echo {benign}"));
            assert!(
                det.is_empty(),
                "false positive for {benign}: {:?}",
                det
            );
        }
    }

    #[test]
    fn obscure_secret_formats_short_and_long_values() {
        assert_eq!(obscure_secret("short"), "***");
        assert_eq!(obscure_secret("12345678"), "***");
        assert_eq!(obscure_secret("sk-ant-api03-1234567890abcdef"), "sk-ant...***...cdef");
    }

    #[test]
    fn overlapping_spans_prefer_pattern_match_over_entropy() {
        let tok = "ghp_1234567890abcdefghij1234567890";
        let det = detect_secrets(&format!("echo {tok}"));
        assert_eq!(det.len(), 1);
        assert_eq!(det[0].secret_type, "github_token");
    }
}
