pub mod watcher;

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::config::GitConfig;
use crate::error::{AppError, AppResult};
use crate::pty::process_tree::ProcessTreeGuard;
use crate::shells::augmented_path;

const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const STDERR_TAIL_CHARS: usize = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GitOperation {
    None,
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub repo_root: String,
    pub git_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub detached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_sha: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: u32,
    pub unstaged: u32,
    pub untracked: u32,
    pub conflicted: u32,
    pub conflicted_files: Vec<String>,
    pub operation: GitOperation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GitDriftState {
    InSync,
    UpstreamMoved,
    Ahead,
    NoUpstream,
    SkippedCooldown,
    AuthRequired,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDriftResult {
    pub state: GitDriftState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub checked_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitActionResult {
    pub ok: bool,
    pub action: String,
    pub drift_detected: bool,
    pub auth_required: bool,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr_tail: Option<String>,
    pub conflicted_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoIdentity {
    pub repo_root: PathBuf,
    pub git_dir: PathBuf,
    pub git_common_dir: PathBuf,
}

struct GitOutput {
    status_code: Option<i32>,
    stdout: String,
    stderr: String,
}

pub struct GitManager {
    last_drift_check: Mutex<HashMap<PathBuf, Instant>>,
}

impl Default for GitManager {
    fn default() -> Self {
        Self::new()
    }
}

impl GitManager {
    pub fn new() -> Self {
        Self {
            last_drift_check: Mutex::new(HashMap::new()),
        }
    }

    pub fn check_remote_drift(
        &self,
        cwd: &Path,
        cfg: &GitConfig,
        force: bool,
    ) -> AppResult<GitDriftResult> {
        let now_ms = unix_now_ms();
        let Some(repo) = resolve_repo_dirs(cwd, cfg.status_timeout_secs)? else {
            return Ok(GitDriftResult {
                state: GitDriftState::NoUpstream,
                local_sha: None,
                remote_sha: None,
                remote: None,
                branch: None,
                checked_at_ms: now_ms,
                error: Some("Not a git repository".to_string()),
            });
        };

        let cooldown = Duration::from_secs(cfg.remote_drift_cooldown_secs);
        if !force && cooldown > Duration::ZERO {
            let guard = self.last_drift_check.lock().expect("git mutex poisoned");
            if let Some(prev) = guard.get(&repo.git_dir) {
                if prev.elapsed() < cooldown {
                    return Ok(GitDriftResult {
                        state: GitDriftState::SkippedCooldown,
                        local_sha: None,
                        remote_sha: None,
                        remote: None,
                        branch: None,
                        checked_at_ms: now_ms,
                        error: None,
                    });
                }
            }
        }

        let Some((remote, remote_ref, branch)) =
            resolve_upstream_target(&repo.repo_root, cfg.status_timeout_secs)?
        else {
            return Ok(GitDriftResult {
                state: GitDriftState::NoUpstream,
                local_sha: None,
                remote_sha: None,
                remote: None,
                branch: None,
                checked_at_ms: now_ms,
                error: None,
            });
        };

        let local_upstream_sha = run_git(
            &repo.repo_root,
            &["rev-parse", "--verify", "@{upstream}"],
            cfg.status_timeout_secs,
            true,
        )
        .ok()
        .filter(|o| o.status_code == Some(0))
        .map(|o| o.stdout.trim().to_string())
        .filter(|s| !s.is_empty());

        let ls_out = match run_git(
            &repo.repo_root,
            &["ls-remote", "--", &remote, &remote_ref],
            cfg.remote_timeout_secs,
            true,
        ) {
            Ok(out) => out,
            Err(err) => {
                return Ok(GitDriftResult {
                    state: GitDriftState::Error,
                    local_sha: local_upstream_sha,
                    remote_sha: None,
                    remote: Some(remote),
                    branch: Some(branch),
                    checked_at_ms: unix_now_ms(),
                    error: Some(err.message),
                });
            }
        };

        {
            let mut guard = self.last_drift_check.lock().expect("git mutex poisoned");
            guard.insert(repo.git_dir.clone(), Instant::now());
        }

        if ls_out.status_code != Some(0) {
            let state = if is_auth_error(&ls_out.stderr) {
                GitDriftState::AuthRequired
            } else {
                GitDriftState::Error
            };
            return Ok(GitDriftResult {
                state,
                local_sha: local_upstream_sha,
                remote_sha: None,
                remote: Some(remote),
                branch: Some(branch),
                checked_at_ms: unix_now_ms(),
                error: stderr_tail(&ls_out.stderr),
            });
        }

        let remote_sha = parse_ls_remote_sha(&ls_out.stdout);
        let Some(remote_sha) = remote_sha else {
            return Ok(GitDriftResult {
                state: GitDriftState::NoUpstream,
                local_sha: local_upstream_sha,
                remote_sha: None,
                remote: Some(remote),
                branch: Some(branch),
                checked_at_ms: unix_now_ms(),
                error: Some("Upstream ref not found on remote".to_string()),
            });
        };

        let state = if local_upstream_sha.as_deref() == Some(remote_sha.as_str()) {
            GitDriftState::InSync
        } else if is_commit_ancestor_of_head(&repo.repo_root, &remote_sha, cfg.status_timeout_secs)
        {
            GitDriftState::InSync
        } else {
            GitDriftState::UpstreamMoved
        };

        Ok(GitDriftResult {
            state,
            local_sha: local_upstream_sha,
            remote_sha: Some(remote_sha),
            remote: Some(remote),
            branch: Some(branch),
            checked_at_ms: unix_now_ms(),
            error: None,
        })
    }

    pub fn git_push(&self, cwd: &Path, cfg: &GitConfig) -> AppResult<GitActionResult> {
        let Some(repo) = resolve_repo_dirs(cwd, cfg.status_timeout_secs)? else {
            return Ok(GitActionResult {
                ok: false,
                action: "push".to_string(),
                drift_detected: false,
                auth_required: false,
                message: "Not a git repository".to_string(),
                stderr_tail: None,
                conflicted_files: Vec::new(),
            });
        };

        let drift = self.check_remote_drift(&repo.repo_root, cfg, true)?;
        if drift.state == GitDriftState::AuthRequired {
            return Ok(GitActionResult {
                ok: false,
                action: "push".to_string(),
                drift_detected: false,
                auth_required: true,
                message: "Authentication required for remote push".to_string(),
                stderr_tail: drift.error,
                conflicted_files: Vec::new(),
            });
        }
        if drift.state == GitDriftState::UpstreamMoved {
            return Ok(GitActionResult {
                ok: false,
                action: "push".to_string(),
                drift_detected: true,
                auth_required: false,
                message: "Upstream moved since last fetch; pull or fetch before pushing"
                    .to_string(),
                stderr_tail: None,
                conflicted_files: Vec::new(),
            });
        }

        let out = match run_git(&repo.repo_root, &["push"], cfg.remote_timeout_secs, false) {
            Ok(out) => out,
            Err(err) => {
                return Ok(GitActionResult {
                    ok: false,
                    action: "push".to_string(),
                    drift_detected: false,
                    auth_required: false,
                    message: err.message,
                    stderr_tail: None,
                    conflicted_files: Vec::new(),
                });
            }
        };

        if out.status_code == Some(0) {
            Ok(GitActionResult {
                ok: true,
                action: "push".to_string(),
                drift_detected: false,
                auth_required: false,
                message: "Pushed successfully".to_string(),
                stderr_tail: stderr_tail(&out.stderr),
                conflicted_files: Vec::new(),
            })
        } else {
            let auth = is_auth_error(&out.stderr);
            let rejected_drift = !auth
                && (out.stderr.contains("non-fast-forward")
                    || out.stderr.contains("fetch first")
                    || out.stderr.contains("[rejected]"));
            Ok(GitActionResult {
                ok: false,
                action: "push".to_string(),
                drift_detected: rejected_drift,
                auth_required: auth,
                message: if auth {
                    "Authentication required; run git push in terminal".to_string()
                } else if rejected_drift {
                    "Push rejected: upstream has new commits".to_string()
                } else {
                    "git push failed".to_string()
                },
                stderr_tail: stderr_tail(&out.stderr),
                conflicted_files: Vec::new(),
            })
        }
    }
}

pub fn git_fetch(cwd: &Path, cfg: &GitConfig) -> AppResult<GitActionResult> {
    let Some(repo) = resolve_repo_dirs(cwd, cfg.status_timeout_secs)? else {
        return Ok(GitActionResult {
            ok: false,
            action: "fetch".to_string(),
            drift_detected: false,
            auth_required: false,
            message: "Not a git repository".to_string(),
            stderr_tail: None,
            conflicted_files: Vec::new(),
        });
    };

    let mut args = vec!["fetch".to_string()];
    if let Some((remote, remote_ref, _)) =
        resolve_upstream_target(&repo.repo_root, cfg.status_timeout_secs)?
    {
        args.push("--".to_string());
        args.push(remote);
        args.push(remote_ref);
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = match run_git(&repo.repo_root, &arg_refs, cfg.remote_timeout_secs, false) {
        Ok(out) => out,
        Err(err) => {
            return Ok(GitActionResult {
                ok: false,
                action: "fetch".to_string(),
                drift_detected: false,
                auth_required: false,
                message: err.message,
                stderr_tail: None,
                conflicted_files: Vec::new(),
            });
        }
    };

    let auth = out.status_code != Some(0) && is_auth_error(&out.stderr);
    Ok(GitActionResult {
        ok: out.status_code == Some(0),
        action: "fetch".to_string(),
        drift_detected: false,
        auth_required: auth,
        message: if out.status_code == Some(0) {
            "Fetched upstream".to_string()
        } else if auth {
            "Authentication required; run git fetch in terminal".to_string()
        } else {
            "git fetch failed".to_string()
        },
        stderr_tail: stderr_tail(&out.stderr),
        conflicted_files: Vec::new(),
    })
}

pub fn git_pull(cwd: &Path, cfg: &GitConfig, strategy: Option<&str>) -> AppResult<GitActionResult> {
    let Some(repo) = resolve_repo_dirs(cwd, cfg.status_timeout_secs)? else {
        return Ok(GitActionResult {
            ok: false,
            action: "pull".to_string(),
            drift_detected: false,
            auth_required: false,
            message: "Not a git repository".to_string(),
            stderr_tail: None,
            conflicted_files: Vec::new(),
        });
    };

    let strat = strategy.unwrap_or(cfg.pull_strategy.as_str()).trim();
    let flag = match strat {
        "ff-only" => "--ff-only",
        "rebase" => "--rebase",
        "merge" => "--no-rebase",
        other => {
            return Err(AppError::new(
                "invalid_pull_strategy",
                format!(
                    "Unsupported pull strategy '{other}' (expected 'ff-only', 'rebase', or 'merge')"
                ),
            ));
        }
    };

    let out = match run_git(
        &repo.repo_root,
        &["pull", flag],
        cfg.remote_timeout_secs,
        false,
    ) {
        Ok(out) => out,
        Err(err) => {
            return Ok(GitActionResult {
                ok: false,
                action: "pull".to_string(),
                drift_detected: false,
                auth_required: false,
                message: err.message,
                stderr_tail: None,
                conflicted_files: Vec::new(),
            });
        }
    };

    if out.status_code == Some(0) {
        return Ok(GitActionResult {
            ok: true,
            action: "pull".to_string(),
            drift_detected: false,
            auth_required: false,
            message: format!("Pulled ({strat})"),
            stderr_tail: stderr_tail(&out.stderr),
            conflicted_files: Vec::new(),
        });
    }

    let auth = is_auth_error(&out.stderr);
    let conflicted = get_status(&repo.repo_root, cfg.status_timeout_secs)
        .ok()
        .flatten()
        .map(|s| s.conflicted_files)
        .unwrap_or_default();
    let drift = !auth
        && (out.stderr.contains("Not possible to fast-forward")
            || out.stderr.contains("divergent branches"));

    Ok(GitActionResult {
        ok: false,
        action: "pull".to_string(),
        drift_detected: drift,
        auth_required: auth,
        message: if auth {
            "Authentication required; run git pull in terminal".to_string()
        } else if !conflicted.is_empty() {
            format!("Pull stopped with {} conflicted file(s)", conflicted.len())
        } else if drift {
            "Branches have diverged; fast-forward pull refused".to_string()
        } else {
            "git pull failed".to_string()
        },
        stderr_tail: stderr_tail(&out.stderr),
        conflicted_files: conflicted,
    })
}

pub fn resolve_repo_dirs(cwd: &Path, timeout_secs: u64) -> AppResult<Option<RepoIdentity>> {
    if !cwd.exists() {
        return Ok(None);
    }
    let out = run_git(
        cwd,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
        ],
        timeout_secs,
        true,
    )?;
    if out.status_code != Some(0) {
        return Ok(None);
    }
    let mut lines = out.stdout.lines().map(str::trim).filter(|l| !l.is_empty());
    let (Some(root), Some(git_dir), Some(common_dir)) = (lines.next(), lines.next(), lines.next())
    else {
        return Ok(None);
    };

    Ok(Some(RepoIdentity {
        repo_root: canonical_or_raw(PathBuf::from(root)),
        git_dir: canonical_or_raw(PathBuf::from(git_dir)),
        git_common_dir: canonical_or_raw(PathBuf::from(common_dir)),
    }))
}

pub fn get_status(cwd: &Path, timeout_secs: u64) -> AppResult<Option<GitStatus>> {
    let Some(repo) = resolve_repo_dirs(cwd, timeout_secs)? else {
        return Ok(None);
    };
    let out = run_git(
        &repo.repo_root,
        &["status", "--porcelain=v2", "--branch"],
        timeout_secs,
        true,
    )?;
    if out.status_code != Some(0) {
        return Err(AppError::new(
            "git_status_error",
            stderr_tail(&out.stderr).unwrap_or_else(|| "git status failed".to_string()),
        ));
    }
    Ok(Some(parse_porcelain_v2_branch(
        &out.stdout,
        &repo.repo_root,
        &repo.git_dir,
    )))
}

pub fn parse_porcelain_v2_branch(output: &str, repo_root: &Path, git_dir: &Path) -> GitStatus {
    let mut branch: Option<String> = None;
    let mut detached = false;
    let mut upstream: Option<String> = None;
    let mut remote: Option<String> = None;
    let mut head_sha: Option<String> = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut staged = 0u32;
    let mut unstaged = 0u32;
    let mut untracked = 0u32;
    let mut conflicted = 0u32;
    let mut conflicted_files = Vec::new();

    for line in output.lines() {
        if let Some(rest) = line.strip_prefix("# branch.oid ") {
            if rest != "(initial)" {
                head_sha = Some(rest.trim().to_string());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.head ") {
            let trimmed = rest.trim();
            if trimmed == "(detached)" {
                detached = true;
            } else {
                branch = Some(trimmed.to_string());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                upstream = Some(trimmed.to_string());
                remote = trimmed.split('/').next().map(ToString::to_string);
            }
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for token in rest.split_whitespace() {
                if let Some(num) = token.strip_prefix('+') {
                    ahead = num.parse().unwrap_or(0);
                } else if let Some(num) = token.strip_prefix('-') {
                    behind = num.parse().unwrap_or(0);
                }
            }
        } else if let Some(rest) = line.strip_prefix("1 ") {
            if let Some(xy) = rest.split_whitespace().next() {
                let mut chars = xy.chars();
                if chars.next().is_some_and(|c| c != '.') {
                    staged += 1;
                }
                if chars.next().is_some_and(|c| c != '.') {
                    unstaged += 1;
                }
            }
        } else if let Some(rest) = line.strip_prefix("2 ") {
            if let Some(xy) = rest.split_whitespace().next() {
                let mut chars = xy.chars();
                if chars.next().is_some_and(|c| c != '.') {
                    staged += 1;
                }
                if chars.next().is_some_and(|c| c != '.') {
                    unstaged += 1;
                }
            }
        } else if line.starts_with("u ") {
            conflicted += 1;
            let mut parts = line.splitn(11, ' ');
            if let Some(path) = parts.nth(10) {
                conflicted_files.push(path.to_string());
            }
        } else if line.starts_with("? ") {
            untracked += 1;
        }
    }

    GitStatus {
        repo_root: repo_root.to_string_lossy().to_string(),
        git_dir: git_dir.to_string_lossy().to_string(),
        branch,
        detached,
        remote,
        upstream,
        head_sha,
        upstream_sha: None,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        conflicted,
        conflicted_files,
        operation: detect_operation(git_dir),
    }
}

pub fn resolve_editor_command(
    editor_id: Option<&str>,
    preferred: &str,
) -> AppResult<(PathBuf, Vec<String>)> {
    let aug_path = augmented_path();
    let explicit = editor_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "auto");
    let pref = Some(preferred.trim()).filter(|s| !s.is_empty() && *s != "auto");
    let env_editor = std::env::var("EDITOR").ok();

    let mut candidates: Vec<String> = Vec::new();
    if let Some(id) = explicit {
        candidates.push(id.to_string());
    }
    if let Some(p) = pref {
        if p == "$EDITOR" {
            if let Some(ref e) = env_editor {
                candidates.push(e.clone());
            }
        } else {
            candidates.push(p.to_string());
        }
    }
    candidates.push("code".to_string());
    candidates.push("zed".to_string());
    if let Some(e) = env_editor {
        candidates.push(e);
    }

    for cand in candidates {
        let mut parts = cand.split_whitespace();
        let Some(bin) = parts.next() else {
            continue;
        };
        let extra_args: Vec<String> = parts.map(ToString::to_string).collect();
        if let Ok(path) = which::which_in(bin, Some(&aug_path), ".") {
            return Ok((path, extra_args));
        }
    }

    Err(AppError::new(
        "editor_not_found",
        "No editor found (checked explicit selection, preferred_editor, code, zed, $EDITOR)",
    ))
}

pub fn open_conflicts_in_editor(
    cwd: &Path,
    cfg: &GitConfig,
    editor_id: Option<&str>,
) -> AppResult<()> {
    let Some(status) = get_status(cwd, cfg.status_timeout_secs)? else {
        return Err(AppError::new("not_a_repo", "Not a git repository"));
    };
    if status.conflicted_files.is_empty() {
        return Ok(());
    }
    let (editor_path, mut args) = resolve_editor_command(editor_id, &cfg.preferred_editor)?;
    args.push("--".to_string());
    let root = PathBuf::from(&status.repo_root);
    for rel in status.conflicted_files {
        args.push(root.join(rel).to_string_lossy().to_string());
    }

    let mut cmd = Command::new(editor_path);
    cmd.args(args)
        .current_dir(&root)
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn()
        .map_err(|e| AppError::new("editor_spawn_failed", e.to_string()))?;
    Ok(())
}

fn resolve_upstream_target(
    repo_root: &Path,
    timeout_secs: u64,
) -> AppResult<Option<(String, String, String)>> {
    let out = run_git(
        repo_root,
        &[
            "for-each-ref",
            "--format=%(refname:short)%00%(upstream:remotename)%00%(upstream:remoteref)",
            "HEAD",
        ],
        timeout_secs,
        true,
    )?;
    if out.status_code != Some(0) {
        return Ok(None);
    }
    let line = out.stdout.lines().next().unwrap_or("").trim_end();
    let mut parts = line.split('\0');
    let branch = parts.next().unwrap_or("").trim();
    let remote = parts.next().unwrap_or("").trim();
    let remote_ref = parts.next().unwrap_or("").trim();
    if remote.is_empty() || remote_ref.is_empty() {
        // Fallback for detached HEAD or symbolic-ref mismatch.
        let rev = run_git(
            repo_root,
            &["rev-parse", "--symbolic-full-name", "HEAD"],
            timeout_secs,
            true,
        )?;
        let head_ref = rev.stdout.trim();
        if head_ref == "HEAD" || head_ref.is_empty() {
            return Ok(None);
        }
        let up = run_git(
            repo_root,
            &[
                "for-each-ref",
                "--format=%(upstream:remotename)%00%(upstream:remoteref)",
                head_ref,
            ],
            timeout_secs,
            true,
        )?;
        let up_line = up.stdout.lines().next().unwrap_or("").trim_end();
        let mut up_parts = up_line.split('\0');
        let r = up_parts.next().unwrap_or("").trim();
        let rr = up_parts.next().unwrap_or("").trim();
        if r.is_empty() || rr.is_empty() {
            return Ok(None);
        }
        let short_branch = head_ref
            .strip_prefix("refs/heads/")
            .unwrap_or(head_ref)
            .to_string();
        return Ok(Some((r.to_string(), rr.to_string(), short_branch)));
    }
    Ok(Some((
        remote.to_string(),
        remote_ref.to_string(),
        branch.to_string(),
    )))
}

fn is_commit_ancestor_of_head(repo_root: &Path, sha: &str, timeout_secs: u64) -> bool {
    let commit_spec = format!("{sha}^{{commit}}");
    let exists = run_git(repo_root, &["cat-file", "-e", &commit_spec], timeout_secs, true)
        .is_ok_and(|o| o.status_code == Some(0));
    if !exists {
        return false;
    }
    run_git(
        repo_root,
        &["merge-base", "--is-ancestor", sha, "HEAD"],
        timeout_secs,
        true,
    )
    .is_ok_and(|o| o.status_code == Some(0))
}

fn detect_operation(git_dir: &Path) -> GitOperation {
    if git_dir.join("MERGE_HEAD").exists() {
        GitOperation::Merge
    } else if git_dir.join("REBASE_HEAD").exists()
        || git_dir.join("rebase-merge").exists()
        || git_dir.join("rebase-apply").exists()
    {
        GitOperation::Rebase
    } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
        GitOperation::CherryPick
    } else if git_dir.join("REVERT_HEAD").exists() {
        GitOperation::Revert
    } else if git_dir.join("BISECT_LOG").exists() {
        GitOperation::Bisect
    } else {
        GitOperation::None
    }
}

fn parse_ls_remote_sha(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().next())
        .filter(|s| s.len() >= 7 && s.chars().all(|c| c.is_ascii_hexdigit()))
        .map(ToString::to_string)
}

fn is_auth_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    [
        "permission denied",
        "authentication failed",
        "could not read username",
        "could not read password",
        "terminal prompts disabled",
        "bad credentials",
        "invalid username or token",
        "host key verification failed",
        "publickey",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn stderr_tail(stderr: &str) -> Option<String> {
    let trimmed = stderr.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= STDERR_TAIL_CHARS {
        Some(trimmed.to_string())
    } else {
        Some(chars[chars.len() - STDERR_TAIL_CHARS..].iter().collect())
    }
}

fn canonical_or_raw(path: PathBuf) -> PathBuf {
    std::fs::canonicalize(&path).unwrap_or(path)
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn read_bounded<R: Read + Send + 'static>(mut reader: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = (&mut reader).take(MAX_OUTPUT_BYTES as u64).read_to_end(&mut buf);
        buf
    })
}

fn run_git(
    cwd: &Path,
    args: &[&str],
    timeout_secs: u64,
    read_only: bool,
) -> AppResult<GitOutput> {
    let aug_path = augmented_path();
    let git_bin = which::which_in("git", Some(&aug_path), ".").unwrap_or_else(|_| PathBuf::from("git"));

    let mut cmd = Command::new(git_bin);
    cmd.current_dir(cwd)
        .args(["-c", "core.fsmonitor=false"]);
    if read_only {
        cmd.arg("--no-optional-locks");
    }
    cmd.args(args)
        .env("PATH", &aug_path)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GIT_ASKPASS", "")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::new("git_spawn_error", e.to_string()))?;
    let mut guard = ProcessTreeGuard::attach(Some(child.id()));

    let stdout_handle = child.stdout.take().map(read_bounded);
    let stderr_handle = child.stderr.take().map(read_bounded);

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.max(1));
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(15));
            }
            Ok(None) => {
                guard.terminate();
                let _ = child.wait();
                return Err(AppError::new(
                    "git_timeout",
                    format!("git {} timed out after {}s", args.first().copied().unwrap_or(""), timeout_secs),
                )
                .retryable(true));
            }
            Err(e) => {
                guard.terminate();
                return Err(AppError::new("git_wait_error", e.to_string()));
            }
        }
    };

    guard.disarm();
    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .map(|b| String::from_utf8_lossy(&b).to_string())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .map(|b| String::from_utf8_lossy(&b).to_string())
        .unwrap_or_default();

    Ok(GitOutput {
        status_code: status.code(),
        stdout,
        stderr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn unique_tmp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("termi-git-{label}-{}-{nanos}", std::process::id()))
    }

    fn git_ok(dir: &Path, args: &[&str]) -> String {
        let out = run_git(dir, args, 10, false).expect("git spawn");
        assert_eq!(
            out.status_code,
            Some(0),
            "git {:?} failed: {}",
            args,
            out.stderr
        );
        out.stdout
    }

    fn init_repo_with_commit(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        git_ok(dir, &["init", "-b", "main"]);
        git_ok(dir, &["config", "user.name", "Test"]);
        git_ok(dir, &["config", "user.email", "test@example.com"]);
        fs::write(dir.join("README.md"), "hello\n").unwrap();
        git_ok(dir, &["add", "README.md"]);
        git_ok(dir, &["commit", "-m", "initial"]);
    }

    #[test]
    fn parses_porcelain_v2_branch_counts_and_conflicts() {
        let dir = unique_tmp_dir("parse");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("MERGE_HEAD"), "deadbeef\n").unwrap();
        let sample = "\
# branch.oid 1234567890abcdef
# branch.head feature/radar
# branch.upstream origin/feature/radar
# branch.ab +2 -1
1 M. N... 100644 100644 100644 aaa bbb src/a.rs
1 .M N... 100644 100644 100644 aaa bbb src/b.rs
2 RM N... 100644 100644 100644 aaa bbb R100 src/new.rs\tsrc/old.rs
u UU N... 100644 100644 100644 100644 aaa bbb ccc path with spaces.txt
? untracked.txt
";
        let status = parse_porcelain_v2_branch(sample, Path::new("/repo"), &dir);
        assert_eq!(status.branch.as_deref(), Some("feature/radar"));
        assert!(!status.detached);
        assert_eq!(status.remote.as_deref(), Some("origin"));
        assert_eq!(status.upstream.as_deref(), Some("origin/feature/radar"));
        assert_eq!(status.ahead, 2);
        assert_eq!(status.behind, 1);
        assert_eq!(status.staged, 2);
        assert_eq!(status.unstaged, 2);
        assert_eq!(status.untracked, 1);
        assert_eq!(status.conflicted, 1);
        assert_eq!(status.conflicted_files, vec!["path with spaces.txt"]);
        assert_eq!(status.operation, GitOperation::Merge);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_worktree_git_dir_and_common_dir() {
        let base = unique_tmp_dir("worktree");
        let main_repo = base.join("main");
        let wt_repo = base.join("wt");
        init_repo_with_commit(&main_repo);
        git_ok(
            &main_repo,
            &["worktree", "add", "-b", "topic", wt_repo.to_str().unwrap()],
        );

        let id = resolve_repo_dirs(&wt_repo, 5).unwrap().expect("repo identity");
        assert_ne!(id.git_dir, id.git_common_dir);
        assert_eq!(
            id.git_common_dir,
            canonical_or_raw(main_repo.join(".git"))
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn drift_check_and_push_block_when_remote_moves() {
        let base = unique_tmp_dir("drift");
        let bare = base.join("origin.git");
        let a = base.join("a");
        let b = base.join("b");
        fs::create_dir_all(&bare).unwrap();
        git_ok(&bare, &["init", "--bare", "-b", "main"]);

        init_repo_with_commit(&a);
        let bare_url = format!("file://{}", bare.display());
        git_ok(&a, &["remote", "add", "origin", &bare_url]);
        git_ok(&a, &["push", "-u", "origin", "main"]);

        git_ok(&base, &["clone", &bare_url, b.to_str().unwrap()]);
        git_ok(&b, &["config", "user.name", "Other"]);
        git_ok(&b, &["config", "user.email", "other@example.com"]);

        let cfg = GitConfig {
            remote_drift_cooldown_secs: 60,
            status_timeout_secs: 5,
            remote_timeout_secs: 5,
            ..GitConfig::default()
        };
        let mgr = GitManager::new();

        let in_sync = mgr.check_remote_drift(&a, &cfg, false).unwrap();
        assert_eq!(in_sync.state, GitDriftState::InSync);

        let cooldown = mgr.check_remote_drift(&a, &cfg, false).unwrap();
        assert_eq!(cooldown.state, GitDriftState::SkippedCooldown);

        // Advance remote from clone b without fetching in a.
        fs::write(b.join("remote.txt"), "new\n").unwrap();
        git_ok(&b, &["add", "remote.txt"]);
        git_ok(&b, &["commit", "-m", "remote change"]);
        git_ok(&b, &["push", "origin", "main"]);

        let moved = mgr.check_remote_drift(&a, &cfg, true).unwrap();
        assert_eq!(moved.state, GitDriftState::UpstreamMoved);

        let blocked = mgr.git_push(&a, &cfg).unwrap();
        assert!(!blocked.ok);
        assert!(blocked.drift_detected);
        assert!(!blocked.auth_required);

        let pulled = git_pull(&a, &cfg, Some("ff-only")).unwrap();
        assert!(pulled.ok);
        assert!(a.join("remote.txt").exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn no_upstream_and_auth_error_detection() {
        let base = unique_tmp_dir("noup");
        init_repo_with_commit(&base);
        let cfg = GitConfig::default();
        let mgr = GitManager::new();

        let drift = mgr.check_remote_drift(&base, &cfg, true).unwrap();
        assert_eq!(drift.state, GitDriftState::NoUpstream);
        assert!(is_auth_error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"));
        assert!(is_auth_error("git@github.com: Permission denied (publickey)."));
        assert!(!is_auth_error("fatal: repository 'x' not found"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_invalid_pull_strategy() {
        let base = unique_tmp_dir("bad-pull");
        init_repo_with_commit(&base);
        let cfg = GitConfig::default();

        let err = git_pull(&base, &cfg, Some("squash")).unwrap_err();
        assert_eq!(err.code, "invalid_pull_strategy");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn editor_resolution_falls_back_cleanly() {
        let res = resolve_editor_command(Some("definitely-not-a-real-editor-xyz"), "auto");
        // Succeeds only if code/zed/$EDITOR exists on the host; otherwise returns editor_not_found.
        if let Err(err) = res {
            assert_eq!(err.code, "editor_not_found");
        }
    }
}
