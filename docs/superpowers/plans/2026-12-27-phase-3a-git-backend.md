# Phase 3A — Rust Backend (Git Radar, Watcher, Drift, Launchers) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the Milestone 3 Rust backend: refcounted `notify` Git watcher running `git status --porcelain=v2 --branch`, async non-interactive `git ls-remote` drift checks with 3-state honesty, Fetch/Pull/Push commands, conflict editor launcher, and `PATH` auto-detection for editors/agents (`code`, `zed`, `agy`, `claude`, `codex`).

**Architecture:** All Git operations invoke the system `git` binary via a single non-interactive subprocess runner with hard process-tree timeouts (reusing `ProcessTreeGuard` with Unix `process_group(0)` and Windows `CREATE_NO_WINDOW`). One `notify::RecommendedWatcher` is refcounted per canonical `(gitDir, gitCommonDir)` watching parent directories so atomic renames are caught. Commands stay thin in `commands.rs` and delegate to `git/` and `launchers.rs`.

**Tech Stack:** Rust (edition 2021), Tauri v2, `tokio`, `notify = "7"`, `which = "7"` (existing), `serde` / `serde_json` (existing), `thiserror` (existing).

**Spec:** [docs/SPEC.md](../../../docs/SPEC.md) (§§3.3, 3.4, 4.1–4.3, 4.5) and [.agent/rules/architecture.md](../../../.agent/rules/architecture.md)

## Global Constraints

- System `git` only — never add `libgit2`.
- Every `git` call sets `--no-optional-locks` (for read ops), `GIT_OPTIONAL_LOCKS=0`, `-c core.fsmonitor=false`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `SSH_ASKPASS_REQUIRE=never`, `GIT_ASKPASS=""`, Windows `CREATE_NO_WINDOW` (`0x0800_0000`), and hard process-tree timeout (`status_timeout_secs = 3`, `remote_timeout_secs = 5` from `GitConfig`).
- No background `git fetch` polling and no force-push in v1.
- Never invoke external editors or `git` via shell string interpolation (always argv array + `--`).
- Wire convention: `#[serde(rename_all = "camelCase")]` on Rust structs; `snake_case` command params auto-map to `camelCase` JS keys.
- Reuse `crate::shells::augmented_path()`, `crate::pty::process_tree::ProcessTreeGuard`, `crate::config::ConfigManager`, and `crate::error::{AppError, AppResult}`.
- Ordered exit in `RunEvent::Exit`: stop `GitWatcherPool` before `PtyManager::kill_all()`.
- Keep `commands.rs` thin; never block `tokio` runtime with synchronous subprocesses or filesystem scans.

## Review Focus

1. **Linked `git worktree` / submodule:** `.git` is a file (`gitdir: ...`) where `gitDir != gitCommonDir`; both parent directories must be watched so commits, checkouts, and `packed-refs` updates trigger refreshes.
2. **Atomic rename & lockfile storms:** Git replaces `HEAD`/`index` via `*.lock` + `rename()`; watching parent dirs and ignoring `*.lock` avoids lost watches and noisy reruns.
3. **Unfetched remote SHA in `ls-remote`:** `remoteSha` may not exist locally; never fail on `merge-base` — check `git cat-file -e <sha>^{commit}` first, else report `upstream_moved`.
4. **Non-interactive auth / timeout:** `git ls-remote` must not hang on SSH passphrases or GCM dialogs; fallback `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` when unset and kill the child process group/job on timeout.
5. **Pre-push drift blocking:** `git_push` must run `check_remote_drift(..., force = true)` first and return `ok: false, driftDetected: true` without pushing if `state == "upstream_moved"`.

---

### Task 1: Add `notify` crate and Git core module (`src-tauri/src/git/mod.rs`)

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `notify = "7"`)
- Create: `src-tauri/src/git/mod.rs`

**Interfaces:**
- Consumes: `crate::config::GitConfig`, `crate::error::{AppError, AppResult}`, `crate::pty::process_tree::ProcessTreeGuard`, `crate::shells::augmented_path`
- Produces:
  - DTOs: `GitOperation`, `GitStatus`, `GitDriftState`, `GitDriftResult`, `GitActionResult`, `RepoIdentity { repo_root, git_dir, git_common_dir }`
  - `pub fn resolve_repo_dirs(cwd: &Path, timeout_secs: u64) -> AppResult<Option<RepoIdentity>>`
  - `pub fn parse_porcelain_v2_branch(output: &str, repo_root: &Path, git_dir: &Path) -> GitStatus`
  - `pub fn get_status(cwd: &Path, timeout_secs: u64) -> AppResult<Option<GitStatus>>`
  - `pub struct GitManager` (holds `Mutex<HashMap<PathBuf, Instant>>` cooldown map for `ls-remote`)
  - `pub fn check_remote_drift(&self, cwd: &Path, cfg: &GitConfig, force: bool) -> AppResult<GitDriftResult>`
  - `pub fn git_fetch(cwd: &Path, cfg: &GitConfig) -> AppResult<GitActionResult>`
  - `pub fn git_pull(cwd: &Path, cfg: &GitConfig, strategy: Option<&str>) -> AppResult<GitActionResult>`
  - `pub fn git_push(&self, cwd: &Path, cfg: &GitConfig) -> AppResult<GitActionResult>`
  - `pub fn resolve_editor_command(editor_id: Option<&str>, preferred: &str) -> AppResult<(PathBuf, Vec<String>)>`
  - `pub fn open_conflicts_in_editor(cwd: &Path, cfg: &GitConfig, editor_id: Option<&str>) -> AppResult<()>`

- [ ] **Step 1:** Add `notify = "7"` to `src-tauri/Cargo.toml`.
- [ ] **Step 2:** Implement `run_git` with non-interactive env flags, `GIT_SSH_COMMAND` `BatchMode=yes` fallback (when unset), Unix `process_group(0)` / Windows `CREATE_NO_WINDOW`, and `ProcessTreeGuard` timeout kill.
- [ ] **Step 3:** Implement `resolve_repo_dirs`, `detect_operation` (checks `MERGE_HEAD`, `REBASE_HEAD` / `rebase-merge` / `rebase-apply`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_LOG`), `parse_porcelain_v2_branch`, and `get_status`.
- [ ] **Step 4:** Implement `GitManager::check_remote_drift` with 3-state honest logic (`in_sync` / `upstream_moved` / `ahead` / `no_upstream` / `skipped_cooldown` / `auth_required` / `error`) and cooldown tracking.
- [ ] **Step 5:** Implement `git_fetch`, `git_pull` (`ff-only` default, `rebase`, `merge`), `git_push` (pre-push forced drift check, blocks on `upstream_moved`, never `--force`), and `open_conflicts_in_editor` (argv array + `--`).
- [ ] **Step 6:** Add unit & temp-repo integration tests covering: `parse_porcelain_v2_branch`, worktree `resolve_repo_dirs`, `check_remote_drift` against a local bare remote (`in_sync`, `upstream_moved`, `ahead`, `no_upstream`, `skipped_cooldown`), `git_push` drift block, `git_pull` `--ff-only`, and `resolve_editor_command` precedence.
- [ ] **Step 7:** Verify with `cargo test --lib git`.

### Task 2: Refcounted `notify` Git Watcher Pool (`src-tauri/src/git/watcher.rs`)

**Files:**
- Create: `src-tauri/src/git/watcher.rs`
- Modify: `src-tauri/src/git/mod.rs` (export `pub mod watcher;`)

**Interfaces:**
- Consumes: `crate::git::{get_status, resolve_repo_dirs, GitStatus, RepoIdentity}`
- Produces:
  - `pub struct GitWatcherPool`
  - `pub fn watch_repo(&self, app: AppHandle, pane_id: String, cwd: Option<String>, timeout_secs: u64) -> AppResult<Option<GitStatus>>`
  - `pub fn stop_all(&self)`
  - Emits Tauri event `git://status` with `{ paneId, cwd, status }`

- [ ] **Step 1:** Implement `GitWatcherPool` keyed by `(PathBuf, PathBuf)` (`(git_dir, git_common_dir)`) storing subscribed `(pane_id, cwd)` entries, a `notify::RecommendedWatcher` watching parent directories of `git_dir` and `git_common_dir` (non-recursive), and a single-flight background thread with trailing-edge rerun flag.
- [ ] **Step 2:** Filter `notify` events to filenames in `{"HEAD", "index", "packed-refs", "MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD"}` and ignore `*.lock`.
- [ ] **Step 3:** On `cwd: None` or switching repos, remove `pane_id` from its previous repo entry and drop the watcher when subscriber count reaches 0.
- [ ] **Step 4:** Add unit tests for event filename filtering and refcounted subscribe/unsubscribe deduplication.
- [ ] **Step 5:** Verify with `cargo test --lib git::watcher`.

### Task 3: Editor & Agent `PATH` Auto-Detection (`src-tauri/src/launchers.rs`)

**Files:**
- Create: `src-tauri/src/launchers.rs`

**Interfaces:**
- Consumes: `crate::shells::augmented_path`
- Produces:
  - `pub struct LauncherInfo { id, label, executable, args, available, context }`
  - `pub fn detect_launchers() -> Vec<LauncherInfo>`
  - `pub fn detect_launchers_in(path_env: &OsStr) -> Vec<LauncherInfo>`

- [ ] **Step 1:** Probe `code`, `zed`, `agy`, `claude`, `codex` using `which::which_in` against `augmented_path()`, plus `git` (`args: ["init"]`, `context: "non_git"`).
- [ ] **Step 2:** Add unit test verifying `detect_launchers_in` returns all expected launcher IDs and marks availability accurately on a synthetic temp `PATH`.
- [ ] **Step 3:** Verify with `cargo test --lib launchers`.

### Task 4: Wire Tauri Commands & Shutdown Lifecycle

**Files:**
- Modify: `src-tauri/src/commands.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Commands registered in `tauri::generate_handler!`:
  - `watch_repo(app, watcher, config, pane_id, cwd) -> AppResult<Option<GitStatus>>`
  - `git_check_remote_drift(app, git, config, pane_id?, cwd, force?) -> AppResult<GitDriftResult>` (runs on `spawn_blocking`, emits `git://drift` when `pane_id` provided)
  - `git_fetch(config, cwd) -> AppResult<GitActionResult>` (runs on `spawn_blocking`)
  - `git_pull(config, cwd, strategy?) -> AppResult<GitActionResult>` (runs on `spawn_blocking`)
  - `git_push(git, config, cwd) -> AppResult<GitActionResult>` (runs on `spawn_blocking`)
  - `open_conflicts_in_editor(config, cwd, editor_id?) -> AppResult<()>`
  - `detect_launchers() -> Vec<LauncherInfo>`
- Shutdown in `src-tauri/src/lib.rs`: call `app_handle.state::<GitWatcherPool>().stop_all()` before `PtyManager::kill_all()`.

- [ ] **Step 1:** Add thin command handlers in `src-tauri/src/commands.rs`.
- [ ] **Step 2:** Wire `pub mod git; pub mod launchers;`, `.manage(GitManager::new())`, `.manage(GitWatcherPool::new())`, command list, and `stop_all()` in `src-tauri/src/lib.rs`.
- [ ] **Step 3:** Run full verification: `cargo check` and `cargo test` in `src-tauri/`, and `pnpm tsc --noEmit` at repo root.

## Out of Scope / Deferred

- `config.toml` `notify` hot-reload watcher & `open_config_in_editor` (not in this prompt; can be added as a small follow-up or folded into Phase 3B/4).
- Frontend UI (`HoverRail`, `GitPill`, popover) — Phase 3B.
