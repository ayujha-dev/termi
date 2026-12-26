# termi — Architecture & Engineering Rules

These rules are mandatory for every session working in this repository.

## 1. Hard Architecture Constraints

1. **Tauri v2 APIs only.** Never use Tauri v1 imports or APIs (`@tauri-apps/api/tauri`, `tauri::api::*`, `allowlist`). Whenever a command, plugin, window API, or event requires a new permission, update `src-tauri/capabilities/default.json` in the same change.
2. **True raw binary PTY streaming.** Never emit per-byte/per-chunk Tauri events, and **never** use JSON-encoded `Channel<Vec<u8>>` for PTY output. Use `tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>` emitting `InvokeResponseBody::Raw(chunk)` fed by a dedicated blocking reader thread + bounded queue + batcher thread (`recv_timeout(10 ms)`) flushing at **16 KB**, queue idle drain, or **8–12 ms**.
3. **Never modify user dotfiles.** Never write to, append to, or back up/overwrite `~/.zshrc`, `~/.bashrc`, `~/.bash_profile`, `~/.config/fish/config.fish`, or PowerShell `$PROFILE`. Inject `OSC 7`, `OSC 133`, and optional dialect hooks strictly through session-scoped temporary init shims under `<app_temp>/termi-shims/<pid>-<session_id>/` (`0700` Unix, current-user ACL Windows, PID-checked startup GC).
4. **No `libgit2`.** All Git operations invoke the system `git` binary with `--no-optional-locks` (`GIT_OPTIONAL_LOCKS=0`), `-c core.fsmonitor=false`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `SSH_ASKPASS_REQUIRE=never`, `GIT_ASKPASS=""`, Windows `CREATE_NO_WINDOW` (`0x0800_0000`), and hard process-tree timeouts. Never add a background `git fetch` polling loop or force-push.
5. **No LLM in the command hot path.** Dialect translation is 100% deterministic (quote-aware lexer + TOML rule tables + per-session local IPC). AI summarization runs only on explicit user action with secret redaction.
6. **Secrets stay in OS Keychain.** Never persist BYOK AI API keys in `~/.config/termi/config.toml`, `localStorage`, Zustand persisted state, or logs. Use `keyring` (`service = "com.termi.app"`, `account = "ai:<provider>"`) on `spawn_blocking`.
7. **Zero reflow for floating overlays.** `HoverRail`, popovers, inline confirmation bars, and hints must use `position: fixed` or `absolute` outside the `xterm.js` flex/grid flow so hovering or toggling them never triggers `ResizeObserver` or PTY resize events.
8. **Verification gate after every code phase.** Run `cargo check` in `src-tauri/` and `pnpm tsc --noEmit` in the repository root. Run `cargo test` whenever Rust logic or parsers change.

## 2. Backend & Cross-Platform Rules (Rust)

- Keep Tauri command handlers thin: validate input, delegate to focused modules (`pty/`, `shells/`, `git/`, `dialect/`, `config/`, `ai/`), and return the shared serializable `AppError` DTO (`{ code, message, retryable?, details? }`).
- Wire convention: Rust structs use `#[serde(rename_all = "camelCase")]`; Tauri commands map `snake_case` params to `camelCase` JS payloads.
- Never block the `tokio` async runtime with `portable-pty` reads/writes, filesystem scans, `keyring` calls, or synchronous subprocesses. Use dedicated `std::thread` workers for PTY read/batch/write loops (bounded writer channel), and `spawn_blocking` / async timeouts elsewhere.
- Config path: resolve `~/.config/termi/config.toml` (honoring absolute `$XDG_CONFIG_HOME` when set). **Never** use `dirs::config_dir()` (returns `Library/Application Support` / `%APPDATA%`). Writes must be atomic (temp + `sync_all` + rename) with SHA-256 echo suppression when `notify` is active.
- Process-tree cleanup: Windows uses Job Objects (`windows-sys`, `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `TerminateJobObject`); macOS uses `killpg` (`SIGHUP` → 300 ms → `SIGKILL`).
- Resolve both `--git-dir` and `--git-common-dir` for worktrees/submodules; watch **parent directories** (ignore `*.lock`) and refcount one watcher per canonical repo.
- Authoritative VT/OSC/CSI parsing (`OSC 7`, `OSC 133`, alt-screen, `promptSeq`, `isRemote`) lives in the Rust PTY reader path; pass raw bytes untouched to `xterm.js` and emit coalesced `pty://state` events.
- Bound every buffer: PTY batch/writer queues, OSC payload (4 KB), directory listings (200/section), dialect IPC frame (64 KB), AI input (`maxInputBytes`).
- Dialect translator is **Off by default** (zero overhead). On IPC error/timeout when `inputDialect != targetShell`, **fail closed to editable prompt** with one-shot bypass — never silently run untranslated cross-dialect commands. Never invoke external editors or `git` via shell string interpolation (always argv array + `--`).

## 3. Frontend & Terminal Rules (React 19 + TypeScript + xterm.js)

- Keep `@xterm/xterm` instances mounted for background tabs using CSS layering (`invisible pointer-events-none absolute inset-0`), **never** `display: none` (preserves `FitAddon` measurements, scrollback, and TUI state).
- Gate `spawn_pty` on `FitAddon.proposeDimensions()` returning `cols >= 2 && rows >= 2` (never blind `80×24`). Throttle/coalesce `ResizeObserver` (`rAF` + ~50 ms trailing throttle, skip unchanged/hidden panes) and clamp `resize_pty`.
- Use `WebglAddon` with `onContextLoss(() => addon.dispose())` fallback to canvas. Keep `html, body, #root { background: transparent }` for macOS vibrancy / Windows Mica.
- Pass raw `ArrayBuffer`/`Uint8Array` chunks from `Channel<InvokeResponseBody>` directly to `terminal.write()`. For AI summarization, read clean unwrapped text directly from `terminal.buffer.active` via `registerOscHandler(133, ...)` + `registerMarker()`.
- Do **not** store high-frequency PTY output in React or Zustand state.
- Use **OS-adaptive shortcuts**: macOS `Cmd+...`; Windows `Ctrl+Shift+...` (never hijack Windows `Ctrl+K`, `Ctrl+P`, `Ctrl+W`, `Ctrl+T`).
- Keep `TopBar` at **38 px** frameless height with OS-adaptive geometry (macOS: traffic lights left + CWD pill **right**; Windows: CWD pill **left** + caption buttons **right**). Put `data-tauri-drag-region` only on empty chrome. Detect OS once via `get_platform_info`.

## 4. UI & Visual Craft Rules (Linear / Raycast / Arc Posture)

- **Calm, minimalist, keyboard-first.** No onboarding walls, no account prompts, no cluttered dashboard widgets. The terminal canvas dominates the window.
- **Native translucency with high legibility.** Honor macOS vibrancy / Windows Mica and user opacity (`opacity = 1.0` or `vibrancy = false` renders crisp solid surfaces), with tuned alphas and subtle 1 px hairline borders.
- **Restrained color semantics.** Neutral monochrome chrome by default; reserve accent color for active focus/selection and dialect-active badge; use muted amber (never loud red alarm banners) for upstream Git drift (`upstream moved` / `↓?`, never invented commit counts).
- **Crisp typography.** Pair clean UI sans (`system-ui` / `-apple-system` / `Segoe UI Variable`) at 12–13 px with configured monospace (ligatures toggleable) for terminal, paths, Git refs, and commands. Use `tabular-nums` for ahead/behind counts and timestamps.
- **Keyboard ergonomics.** Every interactive surface (`Directory Dropdown`, `Command Palette`, `Shell Switcher`, `Git Popover`, `Confirmation Bar`, `Settings`) supports `Arrow` keys, `Enter`, `Escape`, and quiet `focus-visible` rings. `HoverRail` requires a keyboard toggle, subtle handle, `event.buttons === 0`, and 180–250 ms hover dwell.
- **Micro-interactions without bloat.** Short 120–180 ms ease-out transitions; respect `prefers-reduced-motion`. Sanitize rendered AI Markdown (no raw HTML).

## 5. Skill Relay & Session Discipline

- Execute one sub-phase per fresh session with only its assigned skill combo active:
  - Never mix `EGM` and `Superpowers` planning in the same session.
  - Never load `Taste` or `Impeccable` during Rust/backend phases.
  - Never run `Taste` and `Impeccable` in the same session (`Taste` builds, `Impeccable` polishes in a separate pass).
- Before editing files in any implementation phase, present a concise plan (files + crates) and wait for approval.
- Stop after each milestone gate so the user can test manually and `git commit`.
