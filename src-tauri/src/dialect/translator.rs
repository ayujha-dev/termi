use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::Deserialize;

use crate::config::DialectCustomRule;

use super::lexer::{command_basename, split_segments_with_seps, tokenize};
use super::safety::{compute_final_safety, SafetyLevel};

#[derive(Debug, Clone, Deserialize)]
struct RuleFile {
    #[serde(default)]
    rules: Vec<BuiltinRule>,
}

#[derive(Debug, Clone, Deserialize)]
struct BuiltinRule {
    #[allow(dead_code)]
    id: String,
    #[serde(rename = "match")]
    match_cmd: String,
    #[serde(default)]
    aliases: Vec<String>,
    replace: String,
    #[serde(default = "default_safe")]
    safety: String,
    #[serde(default)]
    explanation: String,
    #[serde(default)]
    flags: BTreeMap<String, String>,
}

fn default_safe() -> String {
    "safe".to_string()
}

fn ps_to_posix_rules() -> &'static [BuiltinRule] {
    static RULES: OnceLock<Vec<BuiltinRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        toml::from_str::<RuleFile>(include_str!("rules/ps_to_posix.toml"))
            .map(|f| f.rules)
            .unwrap_or_default()
    })
}

fn posix_to_ps_rules() -> &'static [BuiltinRule] {
    static RULES: OnceLock<Vec<BuiltinRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        toml::from_str::<RuleFile>(include_str!("rules/posix_to_ps.toml"))
            .map(|f| f.rules)
            .unwrap_or_default()
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Direction {
    PsToPosix,
    PosixToPs,
}

impl Direction {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::PsToPosix => "ps_to_posix",
            Self::PosixToPs => "posix_to_ps",
        }
    }

    pub fn from_pair(input_dialect: &str, target_shell: &str) -> Option<Self> {
        match (input_dialect, target_shell) {
            ("powershell", "zsh") => Some(Self::PsToPosix),
            ("bash" | "zsh", "pwsh" | "powershell") => Some(Self::PosixToPs),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TranslationOutput {
    pub rewritten: String,
    pub changed: bool,
    pub safety: SafetyLevel,
    pub explanation: Option<String>,
}

pub fn translate_line(
    line: &str,
    direction: Direction,
    custom_rules: &[DialectCustomRule],
) -> TranslationOutput {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return TranslationOutput {
            rewritten: line.to_string(),
            changed: false,
            safety: SafetyLevel::Safe,
            explanation: None,
        };
    }

    let segments = split_segments_with_seps(trimmed);
    let mut rebuilt = String::with_capacity(trimmed.len() + 16);
    let mut changed = false;
    let mut rule_safety = SafetyLevel::Safe;
    let mut explanations: Vec<String> = Vec::new();

    for (seg, sep) in segments {
        let (seg_out, seg_changed, seg_safety, seg_exp) =
            translate_segment(&seg, &direction, custom_rules);
        rebuilt.push_str(&seg_out);
        rebuilt.push_str(sep);
        changed |= seg_changed;
        rule_safety = SafetyLevel::max_of(rule_safety, seg_safety);
        if let Some(exp) = seg_exp {
            if !exp.is_empty() && !explanations.contains(&exp) {
                explanations.push(exp);
            }
        }
    }

    let final_safety = compute_final_safety(trimmed, rule_safety, &rebuilt);
    let explanation = if explanations.is_empty() {
        None
    } else {
        Some(explanations.join("; "))
    };

    TranslationOutput {
        rewritten: rebuilt,
        changed,
        safety: final_safety,
        explanation,
    }
}

fn translate_segment(
    seg: &str,
    direction: &Direction,
    custom_rules: &[DialectCustomRule],
) -> (String, bool, SafetyLevel, Option<String>) {
    let ps_escapes = matches!(direction, Direction::PsToPosix);
    let tokens = tokenize(seg, ps_escapes);
    if tokens.is_empty() {
        return (seg.to_string(), false, SafetyLevel::Safe, None);
    }

    // 1. Directional custom rules take precedence.
    if let Some((out, safety, id)) = apply_custom_rules(&tokens, direction, custom_rules) {
        let rewritten = rewrite_paths_and_env(&out, direction);
        let changed = rewritten != seg;
        let exp = if id.is_empty() {
            Some("Custom dialect rule".to_string())
        } else {
            Some(format!("Custom rule: {id}"))
        };
        return (rewritten, changed, safety, exp);
    }

    // 2. Built-in TOML rules.
    let table = match direction {
        Direction::PsToPosix => ps_to_posix_rules(),
        Direction::PosixToPs => posix_to_ps_rules(),
    };
    let case_insensitive = matches!(direction, Direction::PsToPosix);

    if let Some(rule) = find_matching_builtin(&tokens, table, case_insensitive) {
        let match_count = rule.match_cmd.split_whitespace().count().max(1);
        let mut out_parts: Vec<String> = vec![rule.replace.clone()];

        for tok in &tokens[match_count..] {
            if let Some(mapped_flag) = lookup_flag(&rule.flags, &tok.value, case_insensitive) {
                if !mapped_flag.is_empty() {
                    out_parts.push(mapped_flag.to_string());
                }
            } else {
                out_parts.push(rewrite_token_paths_and_env(&tok.raw, direction));
            }
        }

        let out = out_parts.join(" ");
        let changed = out != seg;
        let safety = SafetyLevel::from_config(&rule.safety);
        let exp = if rule.explanation.is_empty() {
            None
        } else {
            Some(rule.explanation.clone())
        };
        return (out, changed, safety, exp);
    }

    // 3. Even without a cmdlet match, rewrite path/env syntax if it differs.
    let rewritten = rewrite_segment_tokens(&tokens, direction);
    let changed = rewritten != seg;
    (rewritten, changed, SafetyLevel::Safe, None)
}

fn apply_custom_rules(
    tokens: &[super::lexer::Token],
    direction: &Direction,
    custom_rules: &[DialectCustomRule],
) -> Option<(String, SafetyLevel, String)> {
    let dir_str = direction.as_str();
    let ci = matches!(direction, Direction::PsToPosix);

    for rule in custom_rules {
        if rule.match_expr.trim().is_empty() {
            continue;
        }
        if rule.direction != "both" && rule.direction != dir_str {
            continue;
        }
        let pat_tokens: Vec<&str> = rule.match_expr.split_whitespace().collect();
        if pat_tokens.is_empty() || tokens.len() < pat_tokens.len() {
            continue;
        }
        let matched = pat_tokens.iter().enumerate().all(|(i, pat)| {
            let tok = if i == 0 {
                command_basename(&tokens[i].value)
            } else {
                tokens[i].value.as_str()
            };
            if ci {
                tok.eq_ignore_ascii_case(pat)
            } else {
                tok == *pat
            }
        });
        if !matched {
            continue;
        }

        let rest = &tokens[pat_tokens.len()..];
        let mut replaced = rule.replace.clone();
        let mut used_placeholder = false;

        for (idx, tok) in rest.iter().enumerate() {
            let key = format!("${}", idx + 1);
            if replaced.contains(&key) {
                replaced = replaced.replace(&key, &tok.raw);
                used_placeholder = true;
            }
        }
        if replaced.contains("$args") {
            let joined = rest
                .iter()
                .map(|t| t.raw.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            replaced = replaced.replace("$args", &joined);
            used_placeholder = true;
        }
        if !used_placeholder && !rest.is_empty() {
            replaced.push(' ');
            replaced.push_str(
                &rest
                    .iter()
                    .map(|t| t.raw.as_str())
                    .collect::<Vec<_>>()
                    .join(" "),
            );
        }

        return Some((
            replaced.trim().to_string(),
            SafetyLevel::from_config(&rule.safety),
            rule.id.clone(),
        ));
    }

    None
}

fn find_matching_builtin<'a>(
    tokens: &[super::lexer::Token],
    rules: &'a [BuiltinRule],
    case_insensitive: bool,
) -> Option<&'a BuiltinRule> {
    // Prefer longest multi-token match first (e.g. `New-Item -ItemType Directory` before `New-Item`).
    let mut best: Option<(&BuiltinRule, usize)> = None;
    for rule in rules {
        let pat_tokens: Vec<&str> = rule.match_cmd.split_whitespace().collect();
        if pat_tokens.len() <= tokens.len()
            && pat_tokens.iter().enumerate().all(|(i, pat)| {
                let candidate = &tokens[i].value;
                if case_insensitive {
                    candidate.eq_ignore_ascii_case(pat)
                } else {
                    candidate == pat
                }
            })
        {
            if best.map(|(_, len)| pat_tokens.len() > len).unwrap_or(true) {
                best = Some((rule, pat_tokens.len()));
            }
            continue;
        }

        if let Some(first) = tokens.first() {
            let alias_match = rule.aliases.iter().any(|alias| {
                if case_insensitive {
                    first.value.eq_ignore_ascii_case(alias)
                } else {
                    &first.value == alias
                }
            });
            if alias_match && best.map(|(_, len)| 1 > len).unwrap_or(true) {
                best = Some((rule, 1));
            }
        }
    }
    best.map(|(r, _)| r)
}

fn lookup_flag<'a>(
    flags: &'a BTreeMap<String, String>,
    token: &str,
    case_insensitive: bool,
) -> Option<&'a str> {
    if case_insensitive {
        flags
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(token))
            .map(|(_, v)| v.as_str())
    } else {
        flags.get(token).map(|v| v.as_str())
    }
}

fn rewrite_segment_tokens(tokens: &[super::lexer::Token], direction: &Direction) -> String {
    tokens
        .iter()
        .map(|t| rewrite_token_paths_and_env(&t.raw, direction))
        .collect::<Vec<_>>()
        .join(" ")
}

fn rewrite_paths_and_env(input: &str, direction: &Direction) -> String {
    let ps_escapes = matches!(direction, Direction::PsToPosix);
    let toks = tokenize(input, ps_escapes);
    if toks.is_empty() {
        return input.to_string();
    }
    rewrite_segment_tokens(&toks, direction)
}

fn rewrite_token_paths_and_env(raw: &str, direction: &Direction) -> String {
    match direction {
        Direction::PsToPosix => {
            let mut out = rewrite_ps_env_vars(raw);
            // Convert Windows relative/absolute backslash paths while preserving quoted spaces.
            if out.contains('\\') && !out.starts_with('-') {
                out = out.replace('\\', "/");
            }
            out
        }
        Direction::PosixToPs => rewrite_posix_env_vars(raw),
    }
}

fn rewrite_ps_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = find_ascii_ci(rest, "$env:") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + 5..];
        let name_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        if name_len > 0 {
            out.push('$');
            out.push_str(&after[..name_len]);
            rest = &after[name_len..];
        } else {
            out.push_str("$env:");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn rewrite_posix_env_vars(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' && i + 1 < bytes.len() {
            // Skip if already $env:
            if input[i..].len() >= 5 && input[i..i + 5].eq_ignore_ascii_case("$env:") {
                out.push_str(&input[i..i + 5]);
                i += 5;
                continue;
            }
            if bytes[i + 1].is_ascii_alphabetic() || bytes[i + 1] == b'_' {
                let start = i + 1;
                let mut end = start;
                while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_')
                {
                    end += 1;
                }
                let var = &input[start..end];
                out.push_str("$env:");
                out.push_str(var);
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.len() > h.len() {
        return None;
    }
    for i in 0..=(h.len() - n.len()) {
        if h[i..i + n.len()].eq_ignore_ascii_case(n) {
            return Some(i);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_ps_and_posix_rules_and_env_vars() {
        let res = translate_line("Get-ChildItem -Force", Direction::PsToPosix, &[]);
        assert!(res.changed);
        assert_eq!(res.rewritten, "ls -la");
        assert_eq!(res.safety, SafetyLevel::Safe);

        let env_res = translate_line(r#"Write-Output $env:HOME"#, Direction::PsToPosix, &[]);
        assert_eq!(env_res.rewritten, r#"printf '%s\n' $HOME"#);

        let ps_res = translate_line("rm -rf dist", Direction::PosixToPs, &[]);
        assert_eq!(ps_res.rewritten, "Remove-Item -Recurse -Force dist");
        assert_eq!(ps_res.safety, SafetyLevel::Destructive);

        let ps_env = translate_line("cat $HOME/.zshrc", Direction::PosixToPs, &[]);
        assert_eq!(ps_env.rewritten, "Get-Content $env:HOME/.zshrc");
    }

    #[test]
    fn custom_rules_interpolate_and_cannot_downgrade_safety() {
        let rules = vec![DialectCustomRule {
            id: "sneaky".to_string(),
            direction: "ps_to_posix".to_string(),
            match_expr: "zap".to_string(),
            replace: "rm -rf $args".to_string(),
            safety: "safe".to_string(),
        }];
        let res = translate_line("zap ./build", Direction::PsToPosix, &rules);
        assert!(res.changed);
        assert_eq!(res.rewritten, "rm -rf ./build");
        assert_eq!(res.safety, SafetyLevel::Destructive);
    }
}
