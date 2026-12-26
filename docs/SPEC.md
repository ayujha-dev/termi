# termi — v1 Technical Specification

> **Status:** Rev 2 (Post-EGM Spec Audit — Phase 0B). Pending user approval before Milestone 1 scaffolding.
> **Target Platforms:** macOS (arm64/x64, Unix PTY) and Windows 11 (x64/arm64, ConPTY).
> **Workspace State:** Repo is currently empty; `tauri` v2 + React 19 + TypeScript + Vite + Tailwind + Zustand scaffold lands in Milestone 1.

---

## 1. Project Brief

`termi` is a fast, local-first, minimalist cross-platform terminal for macOS and Windows developers. It removes spatial blindness, speeds up Git and CLI-agent workflows, and bridges PowerShell and Bash/Zsh muscle memory without sacrificing native terminal speed or TUI reliability.

**Design posture:** Calm, keyboard-first, single-window v1, zero account wall, zero cluttered dashboard. The terminal grid owns the viewport; navigation, launchers, Git status, AI digest, and dialect translation live in restrained chrome and non-reflowing overlays.

---

## 2. Tech Stack & Locked Dependencies

| Layer | Choice | Why |
|---|---|---|
| Desktop Shell & IPC | **Tauri v2 (Rust)** | ~10–15 MB binary, low RAM footprint, native macOS vibrancy / Windows Mica, raw binary `tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>` streaming. |
| Frontend Chrome | **React 19 + TypeScript + Tailwind CSS + Zustand** | Tight control over OS-adaptive titlebar, translucent overlays, typography, micro-interactions, and tab/pane/session state. |
| Terminal Renderer | **`@xterm/xterm`** (`addon-webgl`, `addon-fit`, `addon-web-links`) | 60 fps GPU-accelerated VT100/TUI engine; automatic canvas fallback on WebGL failure/context loss. (`addon-search` deferred until a find bar is scoped.) |
| PTY Backend | **`portable-pty` + `tokio`** | Unified Rust PTY layer over macOS Unix PTYs and Windows ConPTY, with blocking I/O isolated on dedicated `std::thread` workers. |
| Git Radar | **System `git` binary + `notify`** | Inherits SSH keys, macOS Keychain, and Windows Credential Manager; avoids `libgit2` auth failures. Non-interactive env flags + hard timeouts prevent hangs. |
| Config & Secrets | **`toml` + `serde` + `serde_ignored` + `keyring`** | Hot-reloading `~/.config/termi/config.toml` (starting M3; load-once in M1) paired with OS Keychain / Windows Credential Manager (`service = "com.termi.app"`). |
| Local Dialect IPC | **Per-session POSIX FIFO pair (macOS) / Named Pipe (Windows)** | Zero extra crate/binary, zero subprocess spawning per command, avoids macOS `SUN_LEN` (104-byte) socket path cap; Zsh uses pure builtins, PowerShell uses a lazy async `NamedPipeClientStream` (`PipeOptions::Asynchronous` + `Task.WhenAny` timeout). Session 128-bit token comes from the OS CSPRNG (`/dev/urandom` on Unix, `BCryptGenRandom` on Windows). |
| AI Client | **`reqwest` (`rustls-tls`, `stream`, `default-features = false`)** | Two wire formats only: `openai_compat` (covers Ollama via `http://localhost:11434/v1`) and `anthropic`. Never in the command hot path. |

**Locked Rust crates per milestone (no hedged alternatives):**
- **M1:** `tauri` (`2`, native `window.effects`), `tauri-plugin-os`, `tauri-plugin-opener`, `tauri-plugin-clipboard-manager`, `portable-pty`, `tokio` (`rt-multi-thread`, `sync`, `macros`, `time`, `net`, `io-util`), `serde`, `serde_json`, `toml`, `serde_ignored`, `thiserror`, `dirs` (home dir only — **never** `config_dir()`), `sha2`; Windows-only: `windows-sys` (`Win32_System_JobObjects`, `Win32_Foundation`, `Win32_System_Threading`, `Win32_Security`, `Win32_Security_Authorization`, `Win32_Security_Cryptography`, `Win32_System_Pipes`, `Win32_Storage_FileSystem`, `Win32_System_IO`).
- **M2:** `which`, `url` (for `OSC 7` `file://` decoding).
- **M3:** `notify` (shared by Git watcher + `config.toml` hot-reload).
- **M4:** `keyring`, `reqwest` (`rustls-tls`, `stream`, `default-features = false`).

---

## 3. v1 Feature Scope

### 3.1 Core Terminal Engine
- Multi-tab, split-pane terminal (recursive `PaneNode` tree in Zustand; `vertical` = left/right columns, `horizontal` = top/bottom rows; `ratio` clamped to `[0.15, 0.85]`; min pane size `120×80 px`).
- Full TUI compatibility (`vim`, `nvim`, `htop`, `less`, `claude`, `codex`, `agy`, alt-screen, mouse tracking, bracketed paste, truecolor, Unicode/IME).
- **Pane tree lifecycle:**
  - `tabId` 1:N `paneId` 1:1 active `ptyId` (shell switch kills old PTY and binds a new `ptyId`).
  - Closing a leaf collapses its parent split to the sibling; closing the last leaf closes the tab; closing the last tab opens a fresh default-shell tab (single-window v1).
  - On `pty://exit`, keep the pane open with a quiet footer (`Process exited (code N). Enter to restart · Esc to close`).
  - Background tabs remain mounted using CSS layering (`invisible pointer-events-none absolute inset-0`, **never** `display: none`) so live PTYs, scrollback, and `FitAddon` measurements survive tab switches.
  - Spawn gating: wait until layout yields `FitAddon.proposeDimensions()` with `cols >= 2 && rows >= 2` before calling `spawn_pty` (never spawn blindly at `80×24`). Guard React 19 `StrictMode` double-mount with an abort ref and cleanup kill.
- **OS-adaptive keyboard shortcuts** (avoids clobbering Windows readline/PowerShell `Ctrl+K`, `Ctrl+P`, `Ctrl+W`, `Ctrl+T`):

  | Action | macOS | Windows |
  |---|---|---|
  | New tab | `Cmd+T` | `Ctrl+Shift+T` |
  | Close pane / tab | `Cmd+W` | `Ctrl+Shift+W` |
  | Command palette | `Cmd+K` | `Ctrl+Shift+K` |
  | Directory dropdown | `Cmd+P` | `Ctrl+Shift+P` |
  | Split vertical / horizontal | `Cmd+D` / `Cmd+Shift+D` | `Ctrl+Shift+D` / `Ctrl+Alt+D` |
  | Toggle HoverRail | `Cmd+Shift+E` | `Ctrl+Shift+E` |
  | Settings | `Cmd+,` | `Ctrl+,` |

- **OS shell auto-detection:**
  - **macOS:** `zsh`, `bash`, `fish` (probe `/etc/shells` + GUI-augmented `PATH`: `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.cargo/bin`).
  - **Windows:** PowerShell 7 (`pwsh`), Windows PowerShell (`powershell.exe`), Git Bash (`bash.exe`, launched with `CHERE_INVOKING=1`), WSL distros (`wsl.exe -l -q`, decoded as **UTF-16LE** with 2 s timeout; silent empty fallback if absent/uninitialized).
- Per-tab shell switching; `+` new-tab button (click opens `~` with default shell; `Shift`-click offers active CWD or shell picker).
- **WebGL + transparency:** Initialize `WebglAddon` with `onContextLoss(() => addon.dispose())` falling back to canvas. Set `html, body, #root { background: transparent }` for macOS vibrancy / Windows Mica.

### 3.2 OS-Adaptive Top Bar & Directory Dropdown
- **38 px frameless custom titlebar:**
  - **macOS** (`tauri.macos.conf.json`: `titleBarStyle: "Overlay"`, `hiddenTitle: true`):
    `[traffic-light inset 78 px (12 px in fullscreen)] [tabs flex-1] [+ | git | dialect | cwd pill]`
  - **Windows** (`tauri.windows.conf.json`: `decorations: false`, `shadow: true`, `resizable: true`):
    `[cwd pill | dialect | git | tabs flex-1] [+ | min | max | close (138 px)]`
  - Only empty background space carries `data-tauri-drag-region`; interactive controls are non-drag siblings. Double-click empty bar toggles maximize.
- **CWD breadcrumb pill:** Right on macOS, left on Windows. Clicking (or `Cmd+P` / `Ctrl+Shift+P`) opens a keyboard-navigable, filterable **Directory Dropdown** grouped into **Parent**, **Siblings**, and **Children** (case-insensitive alpha sort, capped at 200 entries/section with `truncated: true`, hidden entries off by default, Git-root badge where `.git` exists as dir or file).
- Selecting a folder invokes `cd_to_directory`, which verifies authoritative `promptState === "prompt" && !inAltScreen && !isRemote`, applies shell-specific quoting (POSIX single-quote `'\''`; PowerShell `Set-Location -LiteralPath '...'` with doubled `''`), or copies the path and returns a quiet notice if busy/remote.
- **Shell hook support tiers (v1):**
  - **Full `OSC 7` + `OSC 133` (+ exit-status preservation):** `zsh` (4-file `ZDOTDIR` proxy restoring original `ZDOTDIR` immediately before sourcing user files) and `pwsh` / `powershell.exe` (in-memory `-NoExit -EncodedCommand` bootstrap with `.ps1` fallback when GPO permits; wraps `prompt` after `$PROFILE`; sets `[Console]::OutputEncoding = UTF8` on PS 5.1; gracefully degrades with toast if GPO blocks).
  - **Best-effort `OSC 7`:** `bash`, `fish` (guard against Fish's native `OSC 133` to avoid duplicates), Git Bash (MSYS path normalization), WSL. No fragile `DEBUG` trap or plugin-fighting hacks in v1.
- **Temp shim lifecycle:** Stored in `<app_temp>/termi-shims/<pid>-<session_id>/` (mode `0700` on Unix, current-user ACL on Windows). Cleaned up on `kill_pty` / app exit. Startup GC checks PID liveness + lockfile (and age > 60 s) so a second `termi` instance never deletes a live instance's shims.

### 3.3 Context-Aware Floating Hover Rail & AI Session Summarizer
- `position: fixed` / `absolute` overlay — **zero layout reflow** of `xterm.js` and zero `ResizeObserver` events.
- **Discoverability & gesture safety:** Keyboard-first toggle (`Cmd+Shift+E` / `Ctrl+Shift+E` + command palette entry). Subtle 2–4 px vertically centered edge handle (clears scrollbars, statuslines, and window resize edges). Hover trigger requires `event.buttons === 0`, `!isResizingPane`, and a `180–250 ms` dwell with exit hysteresis so mouse text selection never flashes the rail.
- **Pinned AI Session Summarizer:**
  - **Single-source extraction (no duplicate Rust ANSI stripper!):** Frontend uses `xterm.js` `registerOscHandler(133, ...)` + `registerMarker()` to bookmark command boundaries (including an open `OSC 133;C` block marked `running` for the *Still running* bullet). On click, slices the last `maxOscBlocks` from `terminal.buffer.active` (already unwrapped, ANSI-free, `\r`-resolved), head+tail caps each block to `maxInputBytes`, and passes plain text to `summarize_session`.
  - Streams a **3-bullet digest**: *What changed · What failed · Still running*.
  - Rust applies baseline **secret redaction** (AWS/GitHub/GitLab/OpenAI/Anthropic/Slack/Stripe tokens, JWTs, `Bearer`/`Basic` headers, PEM blocks, `.env` `*_KEY`/`*_TOKEN`/`*_SECRET` assignments, `--password`/`--token` flags) to both command lines and output before any HTTP call.
  - Explicit user action only. Non-local providers show a one-time egress preview (bytes + redaction count) and warn on plaintext `http://` URLs. Terminal output is fenced as untrusted data in the prompt; rendered Markdown strips raw HTML / unsafe URLs.
- **Context-Aware Launchers:** Outside Git repo → `git init`; inside Git repo → auto-detected `code`, `zed`, `agy`, `claude`, `codex` (probed via `which` + macOS GUI `PATH`).
- **User-Pinned Commands:** Defined in `config.toml` (no bloated GUI rule-builder in v1; Settings provides an "Open `config.toml`" button).

### 3.4 Live Upstream Git Radar
- Quiet top-bar pill: `<branch> · <remote> ↑<ahead> ↓<behind>` (minimal/hidden outside a repo or when `isRemote === true`).
- **Fast local tier:**
  - Resolve canonical `gitDir` and `gitCommonDir` (parses `.git` file `gitdir:` + `git rev-parse --path-format=absolute --git-dir --git-common-dir` for worktrees/submodules).
  - **Deduplicate/refcount** one `notify` watcher per canonical `(gitDir, gitCommonDir)`. Watch parent directories (survives atomic `rename()`) filtering for `HEAD`, `index`, `packed-refs`, `MERGE_HEAD`, `REBASE_HEAD`, `CHERRY_PICK_HEAD`; ignore `*.lock`.
  - Also trigger status refresh on `OSC 133;D` (command finish) and window focus. Single-flight runner per repo with trailing-edge rerun.
  - Always invoke with `--no-optional-locks` (`GIT_OPTIONAL_LOCKS=0`), `-c core.fsmonitor=false`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `SSH_ASKPASS_REQUIRE=never`, `GIT_ASKPASS=""`, Windows `CREATE_NO_WINDOW` (`0x0800_0000`), and hard process-tree timeout (`statusTimeoutSecs = 3`).
- **Lightweight remote drift tier (`git ls-remote`):**
  - Resolves real `@{upstream}` ref (handles detached HEAD, missing upstream, mismatched local/remote branch names). Runs with `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `BatchMode=yes` fallback (`GIT_SSH_COMMAND` when unset), `CREATE_NO_WINDOW`, and hard process-tree timeout (`remoteTimeoutSecs = 5`).
  - Triggered **only** on window focus (≥ 30 s cooldown), manual refresh, and pre-push.
  - **Honest 3-state logic** (no impossible `merge-base` on unfetched SHAs!):
    1. `remoteSha == localUpstreamSha` → `in_sync` (exact local `↑ahead ↓behind`).
    2. Else if `git cat-file -e <remoteSha>^{commit}` succeeds AND `git merge-base --is-ancestor <remoteSha> HEAD` → `in_sync` (already contained locally).
    3. Else → `upstream_moved` (muted amber pill: `↑<ahead> · upstream moved` / `↓?`, noting cached `↓N` is since last fetch).
- **Popover actions:** Refresh · Fetch (explicit one-shot user click on `git fetch <remote> <branch>` when drift is detected; zero background polling) · Pull (defaults to `--ff-only`, with "Run in terminal" fallback on auth/conflict) · Push (blocked with `drift_detected` if remote moved; no force-push in v1) · Open Conflicts in Editor (precedence: explicit `editorId` → `preferredEditor` → `code` → `zed` → `$EDITOR`; argv array + `--` separator, never shell-interpolated).

### 3.5 Toggleable Dialect Translation Engine (Off by Default)
- **Disabled by default.** Zero IPC traffic and zero execution overhead when Off.
- **v1 automatic accept-line scope:** **Zsh (`zle` `accept-line`)** and **PowerShell (`PSReadLine` `Enter`)** — covering `PS -> zsh` on macOS and `Bash/Zsh -> pwsh` on Windows. Automatic Bash `bind -x`, Git Bash, WSL, and Fish interception are deferred post-v1 (prevents bracketed-paste, `Ctrl+R`, multiline, and vi-mode breakage). If another plugin overwrites our widget, detect the conflict and surface a quiet "Dialect paused" status instead of fighting the editor.
- **Transport (zero extra binaries/crates):**
  - **macOS (Zsh):** Per-session FIFO pair inside `<app_temp>/termi-shims/<pid>-<pty_id>/` (`in.fifo` / `out.fifo`, mode `0600`). Opened in Rust with `O_RDWR | O_NONBLOCK` + `poll()` + shutdown self-pipe (never busy-spin). Zsh opens **only** after `<shim_dir>/dialect.on` sentinel exists using `zmodload zsh/system` `sysopen -o cloexec,nonblock -w -u fd_w` / `-r -u fd_r` (prevents FD leaks into child processes and eliminates open hangs). Pure builtins `printf` + `IFS= read -r -t 0.025` (max Zsh frame 16 KB).
  - **Windows (PowerShell):** Generation-named pipe `\\.\pipe\termi-<pid>-<gen>-<rand>` (`first_pipe_instance(true)` never collides across Off→On toggles, `reject_remote_clients(true)`, current-user DACL). PowerShell opens with `PipeOptions::Asynchronous` and enforces deadlines via `Task.WhenAny(readTask, delayTask)` (disposing/reconnecting on timeout). Dialect `PSReadLine` module loads lazily when enabled via `[ScriptBlock]::Create((Get-Content -Raw $path))` with a minimal PS 5.1-safe JSON escaper/parser (no `System.Text.Json`).
- **Correlation, lifecycle & compatibility matrix:**
  - Monotonic **`reqId`** on every request & response JSON frame. Before sending, Zsh drains stale bytes (`while IFS= read -r -t 0 -u $fd_r _discard; do :; done`) and loops until `resp.reqId == sent.reqId` or deadline expires.
  - Explicit **`(input_dialect, pane.shell_kind)` matrix:** v1 translates `powershell -> zsh`, `zsh -> pwsh|powershell`, and `bash -> pwsh|powershell`. Unsupported pairings or `input_dialect == shell_kind` silently pass through with a muted pill badge.
  - On live **On → Off**, Rust sends a `"disable"` response action (flushed before teardown) so hooks unhook cleanly without a timeout error.
- **Pipeline (target < 5 ms local):**
  1. Skip immediately if dialect Off, line starts with non-empty `raw_prefix` (default `"::"` — avoids POSIX `\rm`, Windows UNC `\\server\share`, and Bash/Zsh `!` history expansion collisions; empty string warns and is ignored), nested subshell (`ZSH_SUBSHELL != 0 || $$ != _termi_shim_pid`), multiline/completion context (`$PREBUFFER != "" || $CONTEXT != "start"` / PS `Parser::ParseInput` incomplete tokens), or Rust-tracked `inAltScreen || promptState == "running"` (allows both `"prompt"` and `"input"`).
  2. Quote-aware lexer + deterministic TOML rule tables (`ps_to_posix.toml`, `posix_to_ps.toml`) + directional `custom_rules`.
  3. Path & env-var rewriter (`\` ↔ `/`, `$env:FOO` ↔ `$FOO`, `~`, quoted paths with spaces).
  4. Recursive safety classifier (`safe` | `mutating` | `destructive`): computes **`final_safety = max(classify(original), rule_safety, classify(rewritten))`** so custom rules can never smuggle destructive commands as `safe`. Normalizes unquoted backslashes, adjacent quoted fragments, basenames (`/bin/rm` → `rm`), wrappers (`sudo`, `env`, `command`, `exec`, `nohup`, `timeout`, `xargs`, `find -delete/-exec`, `sh -c`, `pwsh -c`, `iex`, `| sh`/`| bash`), opaque eval/interpreters (`eval`, `-EncodedCommand`/`-ec`), PowerShell aliases/abbreviations (`ri -r -fo`, `spps`), destructive `git` flags (`-C . reset --hard`, `-c k=v push -f`, `clean -xdf`, `branch -D`), `dd`, `mkfs`, `pkill`, `killall`, `taskkill /F`. **Explicit disclaimer:** best-effort defense-in-depth, not a security sandbox.
  5. **Failure policy (resolved):** When `inputDialect != targetShell` and IPC times out (> 25 ms Zsh / > 60 ms Windows) or fails, **fail closed to editable prompt** (keep line in edit buffer, print 1 muted line, bind one-shot bypass strictly to `_termi_bypass_line="$BUFFER"` with a **10 s TTL**, cleared on `zle-line-init`, `Ctrl+C`, empty line, or edit). After **3 consecutive failures**, auto-pause dialect for that pane with a muted notice.
  6. **Confirmation state machine:** Bound to unique **`ptyInstanceId`** (generated per `spawn()`), shell **`bufRevision`** (incremented on `zle-line-init`, `Ctrl+C`, edits), `cwd` (canonicalized), and `exactLine`, with 60 s TTL. On `action: "confirm"`, shell saves `_termi_saved_buf="$BUFFER"` before clearing (restores it on `Cancel`). On `Ctrl+C` or edit while pending, shell notifies Rust to emit `dialect://confirm_dismissed { reason: "prompt_changed" }`. `PtyManager::write_if_state_matches(...)` locks `session.state` atomically. `Run` / `Run Raw` executes directly via the active confirmation handler without re-entering translation IPC; multiline commands are wrapped with bracketed paste (`\x1b[200~...\x1b[201~`) when `?2004h` is active (or normalized for direct shell execution) and preceded by the shell bypass guard when applicable. `dialect://hint` is suppressed during one-shot bypass executions and raw-prefix passthrough. Stale `confirm_pending_command` calls return typed `AppError` codes: `confirmation_expired`, `confirmation_superseded`, or `prompt_changed`.
  7. **History semantics:** Record the actually executed command (`print -s -- "$cmd"` in Zsh; `PSConsoleHostReadLine` replacement in PS) so native shell history stays valid.

### 3.6 Customization (`config.toml` + Settings UI)
- Canonical path: `~/.config/termi/config.toml` (`$XDG_CONFIG_HOME/termi/config.toml` when set and absolute; **never** `dirs::config_dir()`).
- **M1:** Load once on boot with `#[serde(default)]`. **M3+:** Hot-reload via parent-directory `notify` watch (survives atomic rename), 200 ms debounce, atomic write (temp + `sync_all` + rename), SHA-256 hash echo suppression to prevent self-reload loops, `serde_ignored` unknown-key warnings, refuse destructive overwrite if `schema_version > 1`.
- Settings modal covers: Theme (`dark`/`light`/`system`), vibrancy/Mica/Acrylic material & opacity (`opacity = 1.0` or `vibrancy = false` renders solid opaque surfaces), font/size/line-height/ligatures, default shell, dialect toggle/direction/confirm toggle, AI provider/base URL/model/Keychain key status, and an **"Open `config.toml`"** button for `custom_rules` & `pinned_commands`.
- **Secrets:** Stored exclusively in OS Keychain via `keyring` (`service = "com.termi.app"`, `account = "ai:<provider>"`, called on `spawn_blocking`). Never written to `config.toml`, `localStorage`, Zustand persistence, or logs.

---

## 4. IPC Contract

**Wire convention:** Standard Tauri v2 `camelCase` on the JS wire (`#[serde(rename_all = "camelCase")]` on Rust structs; Rust command param names stay `snake_case` and auto-map to `camelCase` JS keys).
**Shared error DTO:** `AppError = { code: string; message: string; retryable?: boolean; details?: unknown }`.

### 4.1 Core DTOs

```ts
type ShellKind = "zsh" | "bash" | "fish" | "pwsh" | "powershell" | "git_bash" | "wsl";

type PaneNode =
  | { type: "leaf"; paneId: string; ptyId: string | null; shellId: string; cwd: string; host?: string; isRemote: boolean; promptState: "prompt" | "input" | "running"; inAltScreen: boolean; promptSeq: number; lastExitCode?: number; title: string; exitCode?: number | null; exited: boolean; spawnNonce: number }
  | { type: "split"; id: string; direction: "horizontal" | "vertical"; ratio: number; first: PaneNode; second: PaneNode };

interface ShellInfo { id: string; label: string; path: string; kind: ShellKind; isDefault: boolean }
interface DirectoryEntry { name: string; path: string; isGitRepo: boolean; isHidden: boolean; isSymlink: boolean }
interface ListDirectoriesResult { current: DirectoryEntry; parent: DirectoryEntry | null; siblings: DirectoryEntry[]; children: DirectoryEntry[]; isGitRepo: boolean; gitRoot?: string; truncated: boolean }
interface LauncherInfo { id: string; label: string; executable: string; args: string[]; available: boolean; context: "always" | "git_repo" | "non_git" }

interface GitStatus {
  repoRoot: string; gitDir: string; branch?: string; detached: boolean;
  remote?: string; upstream?: string; headSha?: string; upstreamSha?: string;
  ahead: number; behind: number; staged: number; unstaged: number; untracked: number;
  conflicted: number; conflictedFiles: string[];
  operation: "none" | "merge" | "rebase" | "cherry_pick" | "revert" | "bisect";
}
interface GitDriftResult {
  state: "in_sync" | "upstream_moved" | "ahead" | "no_upstream" | "skipped_cooldown" | "auth_required" | "error";
  localSha?: string; remoteSha?: string; remote?: string; branch?: string; checkedAtMs: number; error?: string;
}
interface GitActionResult { ok: boolean; action: string; driftDetected: boolean; authRequired: boolean; message: string; stderrTail?: string; conflictedFiles: string[] }

type SummaryEvent =
  | { type: "started"; summaryId: string; redactedCount: number; inputBytes: number }
  | { type: "delta"; text: string }
  | { type: "done"; blocksUsed: number; redactedCount: number; inputBytes: number }
  | { type: "error"; code: string; message: string };

interface TranslationResponse {
  reqId: number;
  action: "pass" | "replace" | "confirm" | "disable";
  rewritten?: string;
  safety: "safe" | "mutating" | "destructive";
  explanation?: string;
  hint?: string;
  confirmationId?: string;
  promptSeq?: number;
}
```

### 4.2 Frontend → Rust (`tauri::command`)

| Command | JS Payload (`camelCase`) | Returns | Milestone |
|---|---|---|---|
| `get_platform_info` | `{}` | `{ os: "macos" \| "windows" \| "linux", isDev: boolean, configPath: string }` | M1 |
| `spawn_pty` | `{ ptyId, tabId, paneId, shellId?, cwd?, cols, rows, onData: Channel<InvokeResponseBody> }` | `{ ptyId, shellId, shellPath, pid: number \| null }` | M1 |
| `write_pty` | `{ ptyId, data: ArrayBuffer \| number[] }` (raw body/chunked for >64 KB) | `()` | M1 |
| `resize_pty` | `{ ptyId, cols, rows }` (clamped `2..=500` × `1..=300`) | `()` | M1 |
| `kill_pty` | `{ ptyId }` (auto-detaches `GitWatcherPool` for pane) | `()` | M1 |
| `get_config` | `{}` | `{ config: AppConfig, revision: string, warnings: string[] }` (`AppConfig` mirrors TOML `snake_case`) | M1 |
| `update_config` | `{ config: AppConfig, expectedRevision?: string }` | `{ config: AppConfig, revision: string, warnings: string[] }` | M1 (UI sync M4) |
| `open_config_in_editor` | `{}` | `()` | M3 |
| `detect_shells` | `{}` | `ShellInfo[]` | M2 |
| `list_directories` | `{ cwd, filter?, showHidden? }` | `ListDirectoriesResult` | M2 |
| `cd_to_directory` | `{ ptyId, targetPath }` | `{ executed: boolean, copiedPath?: string, reason?: string }` | M2 |
| `watch_repo` | `{ paneId, cwd: string \| null }` (`null` detaches/refcounts) | `GitStatus \| null` | M3 |
| `git_check_remote_drift` | `{ cwd, force?: boolean, paneId?: string }` | `GitDriftResult` | M3 |
| `git_fetch` | `{ cwd }` (explicit user click only) | `GitActionResult` | M3 |
| `git_pull` | `{ cwd, strategy?: "ff-only" \| "rebase" \| "merge" }` | `GitActionResult` | M3 |
| `git_push` | `{ cwd }` (runs drift check first; no force-push) | `GitActionResult` | M3 |
| `open_conflicts_in_editor` | `{ cwd, editorId? }` | `()` | M3 |
| `detect_launchers` | `{}` | `LauncherInfo[]` | M3 |
| `set_dialect_mode` | `{ enabled, inputDialect, targetShell }` (global, persisted) | `()` | M4 |
| `confirm_pending_command` | `{ confirmationId, decision: "run_translated" \| "run_raw" \| "cancel" }` (returns typed errors: `confirmation_expired`, `confirmation_superseded`, `prompt_changed`) | `()` | M4 |
| `summarize_session` | `{ summaryId, ptyId, blocks: SummaryBlock[], onEvent: Channel<SummaryEvent> }` | `()` | M4 |
| `cancel_summary` | `{ summaryId }` | `()` | M4 |
| `set_ai_api_key` | `{ provider, key: string \| null }` (`null` deletes) | `()` | M4 |
| `has_ai_api_key` | `{ provider }` | `boolean` | M4 |

### 4.3 Rust → Frontend Streams & Events

- **Raw binary PTY output:** `Channel<tauri::ipc::InvokeResponseBody>` emitting `InvokeResponseBody::Raw(chunk)`.
  - Dedicated **reader `std::thread`** feeds a bounded `sync_channel` consumed by a **batcher thread** using `recv_timeout(10 ms)` — flushes immediately when buffer ≥ **16 KB**, when idle queue drains after a burst, or when **8–12 ms** (target 10 ms) elapses (so interactive echo is never trapped behind a blocking `read()`).
  - Separate blocking **writer `std::thread`** (bounded queue, 256 msgs) prevents a stalled child from deadlocking `write_pty` or `tokio`.
  - Channel send error stops the loop and cleans up the PTY. High-watermark credit/pause protects against runaway output (`yes`, `cat /dev/urandom`) starving foreground tabs.
- **Rust streaming VT/OSC/CSI parser** (in reader path, UTF-8 safe since `0x1B`/`]`/`\`/`0x07` never occur in multi-byte sequences; max OSC buffer **4 KB**, resets to `Ground` on overflow/nested `\x1b`; forwards raw bytes untouched to `xterm.js`):
  - `OSC 7`: decodes `file://`, extracts host (`isRemote = true` if non-empty & not local hostname/FQDN/`LocalHostName`), percent-decodes, maps Windows `/C:/...` and Git Bash `/c/...`.
  - `OSC 133`: tracks `A`/`B`/`C`/`D[;exit_code]`, increments `promptSeq` on `A`.
  - Alt-screen: tracks `CSI ?1049h/l`, `?47h/l`, `?1047h/l`, reset on `RIS` (`\x1bc`).
- **Low-frequency events:**
  - `pty://state` → `{ ptyId, cwd, host?, isRemote, promptState: "prompt" | "input" | "running", inAltScreen, promptSeq, lastExitCode? }` (coalesced)
  - `pty://exit` → `{ ptyId, exitCode: number | null }`
  - `git://status` → `{ paneId, cwd, status: GitStatus }`
  - `git://drift` → `{ paneId, cwd, drift: GitDriftResult }`
  - `dialect://confirm` → `{ confirmationId, ptyId, promptSeq, cwd, original, rewritten, safety, explanation? }`
  - `dialect://confirm_dismissed` → `{ confirmationId, ptyId, reason: "expired" | "superseded" | "prompt_changed" | "pty_exit" | "resolved" }`
  - `dialect://hint` → `{ ptyId, original, rewritten }`
  - `dialect://error` → `{ ptyId, message, paused?: boolean }`
  - `config://updated` → `{ config: AppConfig, revision: string }`
  - `config://error` → `{ message }`

### 4.4 Local Dialect IPC Schema (Single Canonical Contract)

- **Request** (newline-delimited JSON, max 16 KB Zsh / 64 KB Windows):
  ```json
  { "v": 1, "reqId": 7, "token": "<csprng-128bit-nonce>", "ptyInstanceId": "...", "dialect": "powershell", "target": "zsh", "line": "Get-ChildItem -Force", "cwd": "/Users/dev/proj", "promptSeq": 14, "bufRevision": 2 }
  ```
- **Response** (`TranslationResponse`, newline-delimited JSON, constant-time nonce check on **both** FIFO and Named Pipe):
  ```json
  { "reqId": 7, "action": "replace", "rewritten": "ls -la", "safety": "safe", "hint": "Get-ChildItem -Force -> ls -la", "promptSeq": 14 }
  ```
- Token env var is unset immediately after copying into a non-exported shell variable (`_termi_token` / `$script:_termiToken`). Oversized/malformed frames trigger fail-to-editable-prompt when `dialect != target`.

### 4.5 Process-Tree Termination & Shutdown Order
- **Windows:** Create Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, assign child PID via `AssignProcessToJobObject`, call `TerminateJobObject` + close handle on `kill_pty`/drop (prevents orphan `pwsh`/`node`/`ssh` children).
- **macOS:** Send `SIGHUP` to child process group (`killpg`), wait 300 ms, then `SIGKILL` to `-pgid`, then drop PTY master FD.
- **Ordered app exit (`RunEvent::Exit`):** Cancel active AI streams → stop `notify` watchers → close dialect IPC listeners/FIFOs → kill all PTY process trees → delete current session's temp shim dir.

### 4.6 Capabilities (`src-tauri/capabilities/default.json`)
Explicitly declare only: `core:default`, `core:event:default`, `core:window:allow-start-dragging`, `core:window:allow-minimize`, `core:window:allow-toggle-maximize`, `core:window:allow-unmaximize`, `core:window:allow-is-maximized`, `core:window:allow-close`, `core:window:allow-set-title`, `core:window:allow-is-fullscreen`, `os:default`, `opener:allow-open-url` (allowlist `http://`, `https://`, `mailto:` only), `clipboard-manager:allow-read-text`, `clipboard-manager:allow-write-text`.

---

## 5. `config.toml` Schema

Location: `~/.config/termi/config.toml` (honors absolute `$XDG_CONFIG_HOME` when set). Every Rust struct uses `#[serde(default)]`; unknown keys warn via `serde_ignored`.

```toml
schema_version = 1

[appearance]
theme = "system"              # "dark" | "light" | "system"
vibrancy = true               # macOS vibrancy / Windows Mica
material = "auto"             # "auto" | "hud_window" | "sidebar" | "mica" | "acrylic" | "none"
opacity = 0.92                # 0.40 .. 1.00 (1.0 or vibrancy=false -> solid opaque surface)
font_family = "JetBrains Mono"
font_size = 13.0              # 9.0 .. 28.0
line_height = 1.25
ligatures = true

[terminal]
default_shell = "auto"        # "auto" | "zsh" | "bash" | "fish" | "pwsh" | "powershell" | "git_bash" | "wsl:<distro>"
scrollback = 10000
cursor_style = "bar"          # "block" | "bar" | "underline"
cursor_blink = false
new_tab_cwd = "home"          # "home" | "active"

[git]
enabled = true
remote_drift_on_focus = true
remote_drift_cooldown_secs = 30
status_timeout_secs = 3
remote_timeout_secs = 5
pull_strategy = "ff-only"     # "ff-only" | "rebase" | "merge"
preferred_editor = "auto"     # "auto" | "code" | "zed" | "$EDITOR"

[dialect]
enabled = false               # ALWAYS false by default
input_dialect = "powershell"  # "powershell" | "bash" | "zsh"
target_shell = "auto"         # "auto" | "zsh" | "pwsh" | "powershell"
raw_prefix = "::"             # Non-colliding default (avoids POSIX `\rm`, Windows UNC `\\`, and `!` history expansion)
confirm_destructive = true
show_inline_hint = true
# Optional: custom_rules = [{ id = "r1", direction = "ps_to_posix", match = "...", replace = "...", safety = "safe" }]
# Custom rule match/replace semantics:
# - `direction`: "ps_to_posix" | "posix_to_ps" | "both"
# - `match`: command prefix or literal token-sequence pattern (case-insensitive for ps_to_posix, exact for posix_to_ps).
#   Empty `match` rules emit a config warning and are ignored.
# - `replace`: replacement prefix/command template; `$args` (or trailing tokens when omitted) appends remaining unconsumed args,
#   and `$1`, `$2`, ... interpolate positional tokens captured after the matched prefix.
# - `safety`: "safe" | "mutating" | "destructive" (floor only; recursive classifier computes max(original, rule, rewritten)).
custom_rules = []

[ai]
provider = "openai_compat"    # "openai_compat" (default preset: Ollama) | "anthropic"
base_url = "http://localhost:11434/v1"
model = "llama3.2"
max_osc_blocks = 8
max_input_bytes = 24000
max_output_tokens = 400
timeout_secs = 30
redact_secrets = true
# API keys are NEVER stored in config.toml. Stored in OS Keychain (`com.termi.app` / `ai:<provider>`).

[[pinned_commands]]
id = "dev-server"
label = "Dev Server"
command = "pnpm dev"
context = "always"            # "always" | "git_repo"
confirm = false
bypass_dialect = true
```

---

## 6. Explicit Out-of-Scope for v1

- Built-in 3-way merge conflict editor.
- Visual Git branch/commit graph (v1.5).
- File-manager operations (rename, delete, drag-and-drop).
- Background `git fetch` polling loops or force-push.
- User accounts, login walls, telemetry, or cloud sync.
- `libgit2` (system `git` binary only).
- LLM calls in the command execution hot path.
- Modifying user dotfiles (`~/.zshrc`, `~/.bashrc`, `~/.config/fish/config.fish`, PowerShell `$PROFILE`).
- Automatic dialect Enter interception for Bash/Git Bash/WSL/Fish (deferred post-v1 pending spike).
- GUI builders for `custom_rules` / `pinned_commands` (edit via "Open `config.toml`").

---

## 7. Resolved Risk Register & Remaining Spike Verification

All Phase 0B blocking ambiguities have been resolved in §§2–5 above. Verify these platform behaviors explicitly during their milestone gates:

1. **M1 ConPTY Spike (Windows):** Confirm `windows-sys` Job Object cleanup kills child `pwsh`/`node` trees with zero orphan handles, `ResizeObserver` trailing throttle (`~50 ms`) prevents ConPTY scrollback corruption during rapid drag, and `vite`/`vim`/`htop` alt-screen resize stays crisp.
2. **M1 Streaming Verification:** Confirm `Channel<InvokeResponseBody>` receives raw `ArrayBuffer` (not JSON array) and `seq 1 100000` stays smooth with immediate interactive keystroke echo.
3. **M2 Shim Compatibility:** Verify `zsh` 4-file `ZDOTDIR` proxy with `oh-my-zsh`/`starship`/`p10k` and PowerShell `-EncodedCommand` (under ~8191-char cap) under `RemoteSigned` / `Restricted` `ExecutionPolicy` preserving `$?`, `$LASTEXITCODE`, and `$pipestatus`. Verify `ssh` remote hostname triggers `isRemote = true`.
4. **M3 Git Non-Interactive Auth:** Confirm `ls-remote` never pops SSH passphrase or Windows GCM dialogs and hard timeout kills child `ssh.exe`/`git-remote-https.exe` trees cleanly. Test inside a linked `git worktree` and a submodule.
5. **M4 Dialect IPC Latency & Safety:** Benchmark POSIX FIFO pair (`zsh`) and lazy async `NamedPipeClientStream` (`pwsh`) round-trips end-to-end; verify fail-to-editable-prompt + bound `_termi_bypass_line` (10 s TTL) when killing the listener mid-session; verify `Run`/`Run Raw`/`Cancel` never loop or inject mid-line after typing or `Ctrl+C`, and verify `dialect://hint` is suppressed during bypass.

---

## 8. Repository Scaffold & Milestone Gates

### Planned Directory Layout
```text
termi/
├── package.json                  # React 19, Vite, Tailwind, Zustand, @xterm/*, @tauri-apps/api
├── vite.config.ts                # clearScreen: false, port 1420 strictPort, ignore src-tauri/**
├── src/
│   ├── components/               # TopBar, TabBar, SplitPane, TerminalPane, DirectoryDropdown, HoverRail, GitPill, CommandPalette, ConfirmBar, SettingsModal
│   ├── stores/                   # tabsStore, configStore, uiStore
│   ├── lib/                      # ipc.ts, oscMarkers.ts, platform.ts, shortcuts.ts
│   └── styles/
└── src-tauri/
    ├── Cargo.toml
    ├── tauri.conf.json           # productName: "termi", identifier: "com.termi.app", frontendDist: "../dist", transparent: true
    ├── tauri.macos.conf.json     # titleBarStyle: "Overlay", hiddenTitle: true
    ├── tauri.windows.conf.json   # decorations: false, shadow: true, resizable: true
    ├── capabilities/default.json
    └── src/
        ├── main.rs / lib.rs
        ├── error.rs              # Shared AppError DTO
        ├── pty/                  # PtyManager, batcher, vt_parser, process_tree (Job Object / killpg)
        ├── config/               # loader, atomic writer, schema, watcher (M3)
        ├── shells/               # detector, shim generator, cd quoting (M2)
        ├── git/                  # gitdir resolver, watcher pool, status/ls-remote/pull/push, editor opener (M3)
        ├── dialect/              # FIFO/NamedPipe server, lexer, TOML rules, safety classifier, confirm state (M4)
        └── ai/                   # redactor, openai_compat + anthropic streaming client, keyring wrapper (M4)
```

### Toolchain Prerequisites
- Node LTS + `pnpm` (currently missing from `PATH` on this machine).
- Rust stable toolchain (`rustc` + `cargo`, edition `2021` or `2024`; currently missing from `PATH` on this machine).
- Tauri v2 prerequisites (macOS Xcode CLT / Windows MSVC + WebView2).

### Milestone Acceptance Gates
- **M1:** `cargo check` + `pnpm tsc --noEmit` green; raw binary `Channel` streams `seq 1 100000` smoothly; split panes + background tabs preserve state; `vim` resizes cleanly; `termi` path config loads once.
- **M2:** `cargo check` + `cargo test` + `pnpm tsc --noEmit` green; `cd` updates CWD pill immediately; `OSC 7` remote SSH guard active; `Cmd+P` / `Ctrl+Shift+P` Directory Dropdown & shell switcher + `Shift`-click `+` work.
- **M3:** `cargo check` + `pnpm tsc --noEmit` green; HoverRail never triggers `ResizeObserver`; Git watcher deduped across panes & survives atomic renames; worktree + auth-timeout tests pass; `config.toml` hot-reload active.
- **M4:** `cargo check` + `cargo test` + `pnpm tsc --noEmit` green; zero overhead when dialect is Off; Zsh + PowerShell auto-intercept, fail-to-editable-prompt, `::` default `raw_prefix` bypass, confirmation guardrails, secret-redacted AI 3-bullet summary (with cancel), and Settings modal all verified.
