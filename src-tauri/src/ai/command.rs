use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::AiConfig;
use crate::error::{AppError, AppResult};

use super::client::complete_chat;
use super::guardrail::{self, RiskReport};
use super::prompts::{
    build_explain_prompt, build_fix_prompt, build_suggest_prompt, gather_context,
    COMMAND_MAX_TOKENS, COMMAND_TEMPERATURE,
};
use super::redact::{detect_secrets, SecretMatch};
use super::{AiManager, AiRequestKind};

const MAX_EXPLAIN_RESPONSE_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestCommandRequest {
    pub request_id: String,
    pub trigger: String,
    #[serde(default)]
    pub intent: Option<String>,
    pub shell: String,
    pub cwd: String,
    #[serde(default)]
    pub failed_command: Option<String>,
    #[serde(default)]
    pub error_output: Option<String>,
    #[serde(default)]
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagExplanation {
    pub flag: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandSuggestion {
    pub request_id: String,
    pub command: String,
    pub summary: String,
    pub flags_breakdown: Vec<FlagExplanation>,
    pub notes: String,
    pub risk: RiskReport,
    pub secrets: Vec<SecretMatch>,
    pub can_insert: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainBlockRequest {
    pub request_id: String,
    pub command: String,
    pub output: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    pub shell: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainResult {
    pub request_id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSuggestion {
    pub command: String,
    pub summary: String,
    pub flags_breakdown: Vec<FlagExplanation>,
    pub notes: String,
}

pub fn strip_reasoning_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let lower = input.to_ascii_lowercase();
    let open = "<think>";
    let close = "</think>";
    let mut i = 0usize;
    while let Some(rel_open) = lower[i..].find(open) {
        let start = i + rel_open;
        out.push_str(&input[i..start]);
        let after_open = start + open.len();
        if let Some(rel_close) = lower[after_open..].find(close) {
            i = after_open + rel_close + close.len();
        } else {
            return out.trim().to_string();
        }
    }
    out.push_str(&input[i..]);
    out.trim().to_string()
}

fn strip_markdown_fence(s: &str) -> &str {
    let trimmed = s.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest
            .split_once('\n')
            .map(|(_, body)| body)
            .unwrap_or(rest);
        after_lang
            .trim_end()
            .strip_suffix("```")
            .unwrap_or(after_lang)
            .trim()
    } else {
        trimmed
    }
}

pub fn parse_suggestion_response(raw: &str) -> AppResult<ParsedSuggestion> {
    let stripped = strip_reasoning_blocks(raw);
    let body = strip_markdown_fence(&stripped);

    if let (Some(start), Some(end)) = (body.find('{'), body.rfind('}')) {
        if start < end {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&body[start..=end]) {
                if let Some(cmd) = map
                    .get("command")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let summary = map
                        .get("summary")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let notes = map
                        .get("notes")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let flags_breakdown = map
                        .get("flags_breakdown")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|item| match item {
                                    Value::Object(obj) => {
                                        let flag = obj.get("flag").and_then(Value::as_str)?;
                                        let desc = obj
                                            .get("description")
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        Some(FlagExplanation {
                                            flag: flag.to_string(),
                                            description: desc.to_string(),
                                        })
                                    }
                                    Value::String(s) => Some(FlagExplanation {
                                        flag: s.clone(),
                                        description: String::new(),
                                    }),
                                    _ => None,
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    return Ok(ParsedSuggestion {
                        command: cmd.to_string(),
                        summary,
                        flags_breakdown,
                        notes,
                    });
                }
            }
        }
    }

    // Single-line fallback rejecting prose responses.
    let non_empty: Vec<&str> = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if non_empty.len() == 1 {
        let line = non_empty[0].trim_matches('`').trim();
        let lower = line.to_ascii_lowercase();
        const PROSE_PREFIXES: &[&str] = &[
            "i am",
            "i cannot",
            "i can't",
            "sorry",
            "here is",
            "as an ai",
            "sure",
            "certainly",
        ];
        if !line.is_empty()
            && !line.starts_with('{')
            && !line.starts_with('[')
            && !PROSE_PREFIXES.iter().any(|p| lower.starts_with(p))
        {
            return Ok(ParsedSuggestion {
                command: line.to_string(),
                summary: "Synthesized shell command".to_string(),
                flags_breakdown: Vec::new(),
                notes: String::new(),
            });
        }
    }

    Err(AppError::new(
        "ai_parse_error",
        "Model returned an unparseable response",
    ))
}

pub fn build_suggestion(request_id: String, parsed: ParsedSuggestion) -> CommandSuggestion {
    let risk = guardrail::evaluate(&parsed.command);
    let secrets = detect_secrets(&parsed.command);
    let has_control = parsed.command.chars().any(|c| c.is_control());
    let can_insert = !risk.is_blocked && secrets.is_empty() && !has_control;

    CommandSuggestion {
        request_id,
        command: parsed.command,
        summary: parsed.summary,
        flags_breakdown: parsed.flags_breakdown,
        notes: parsed.notes,
        risk,
        secrets,
        can_insert,
    }
}

fn cap_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

async fn run_cancellable_chat(
    ai: &AiManager,
    key: String,
    config: AiConfig,
    api_key: Option<String>,
    system: String,
    user: String,
) -> AppResult<String> {
    let timeout = Duration::from_secs(config.timeout_secs.clamp(5, 120));
    let client = ai.client.clone();
    let active_map = Arc::clone(&ai.active);
    let key_cleanup = key.clone();

    ai.cancel(&key);

    let handle = tokio::spawn(async move {
        let res = complete_chat(
            &client,
            &config,
            api_key.as_deref(),
            &system,
            &user,
            COMMAND_MAX_TOKENS,
            COMMAND_TEMPERATURE,
            timeout,
        )
        .await;
        if let Ok(mut guard) = active_map.lock() {
            guard.remove(&key_cleanup);
        }
        res
    });

    if let Ok(mut guard) = ai.active.lock() {
        guard.insert(key.clone(), handle.abort_handle());
    }

    match handle.await {
        Ok(res) => res,
        Err(join_err) => {
            if let Ok(mut guard) = ai.active.lock() {
                guard.remove(&key);
            }
            if join_err.is_cancelled() {
                Err(AppError::new("ai_cancelled", "AI request cancelled"))
            } else {
                Err(AppError::new("task_join_error", join_err.to_string()))
            }
        }
    }
}

pub async fn suggest_command(
    ai: &AiManager,
    config: AiConfig,
    api_key: Option<String>,
    req: SuggestCommandRequest,
) -> AppResult<CommandSuggestion> {
    let ctx = gather_context(&req.shell, &req.cwd);
    let (system, user) = match req.trigger.as_str() {
        "suggest" => {
            let intent = req
                .intent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::new("invalid_request", "Intent is required for suggest trigger")
                })?;
            build_suggest_prompt(intent, &ctx)
        }
        "fix" => {
            let failed = req
                .failed_command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::new("invalid_request", "failedCommand is required for fix trigger")
                })?;
            build_fix_prompt(
                failed,
                req.error_output.as_deref().unwrap_or(""),
                req.exit_code,
                &ctx,
            )
        }
        other => {
            return Err(AppError::new(
                "invalid_request",
                format!("Unsupported suggest trigger: {other}"),
            ));
        }
    };

    let key = AiRequestKind::Cmd.key(&req.request_id);
    let raw = run_cancellable_chat(ai, key, config, api_key, system, user).await?;
    let parsed = parse_suggestion_response(&raw)?;
    Ok(build_suggestion(req.request_id, parsed))
}

pub async fn explain_block(
    ai: &AiManager,
    config: AiConfig,
    api_key: Option<String>,
    req: ExplainBlockRequest,
) -> AppResult<ExplainResult> {
    let (system, user) = build_explain_prompt(&req.command, &req.output, req.exit_code);
    let key = AiRequestKind::Explain.key(&req.request_id);
    let raw = run_cancellable_chat(ai, key, config, api_key, system, user).await?;
    let cleaned = cap_utf8_bytes(&strip_reasoning_blocks(&raw), MAX_EXPLAIN_RESPONSE_BYTES);
    Ok(ExplainResult {
        request_id: req.request_id,
        text: cleaned,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_think_blocks_and_parses_fenced_json() {
        let raw = "<think>let me reason about ls</think>\n```json\n{\"command\":\"ls -la\",\"summary\":\"List files\",\"flags_breakdown\":[{\"flag\":\"-la\",\"description\":\"all + long\"}, \"-h\"],\"notes\":null}\n```";
        let parsed = parse_suggestion_response(raw).unwrap();
        assert_eq!(parsed.command, "ls -la");
        assert_eq!(parsed.summary, "List files");
        assert_eq!(parsed.flags_breakdown.len(), 2);
        assert_eq!(parsed.flags_breakdown[1].flag, "-h");
        assert_eq!(parsed.flags_breakdown[1].description, "");
        assert_eq!(parsed.notes, "");
    }

    #[test]
    fn single_line_fallback_accepts_command_and_rejects_prose() {
        let ok = parse_suggestion_response("`du -sh *`").unwrap();
        assert_eq!(ok.command, "du -sh *");
        assert_eq!(ok.summary, "Synthesized shell command");

        for prose in [
            "I cannot help with that.",
            "Here is the command you requested",
            "Sorry, something went wrong.",
            "Sure! Try running ls.",
            "{\"command\": ",
            "line 1\nline 2",
        ] {
            assert_eq!(
                parse_suggestion_response(prose).unwrap_err().code,
                "ai_parse_error",
                "expected parse error for: {prose}"
            );
        }
    }

    #[test]
    fn can_insert_rejects_critical_secrets_and_control_chars() {
        let safe = build_suggestion(
            "1".into(),
            ParsedSuggestion {
                command: "ls -la".into(),
                summary: "list".into(),
                flags_breakdown: vec![],
                notes: String::new(),
            },
        );
        assert!(safe.can_insert);

        let critical = build_suggestion(
            "2".into(),
            ParsedSuggestion {
                command: "rm -rf /".into(),
                summary: "wipe".into(),
                flags_breakdown: vec![],
                notes: String::new(),
            },
        );
        assert!(critical.risk.is_blocked);
        assert!(!critical.can_insert);

        let secret = build_suggestion(
            "3".into(),
            ParsedSuggestion {
                command: "echo ghp_1234567890abcdefghij1234567890".into(),
                summary: "print".into(),
                flags_breakdown: vec![],
                notes: String::new(),
            },
        );
        assert!(!secret.secrets.is_empty());
        assert!(!secret.can_insert);

        let ctrl = build_suggestion(
            "4".into(),
            ParsedSuggestion {
                command: "echo hi\nwhoami".into(),
                summary: "multi".into(),
                flags_breakdown: vec![],
                notes: String::new(),
            },
        );
        assert!(!ctrl.can_insert);
    }
}
