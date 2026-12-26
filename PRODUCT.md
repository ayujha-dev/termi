# Product

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

## Users
Software developers working across macOS and Windows who live in shells, Git workflows, and CLI AI coding agents (`claude`, `codex`, `agy`), and who frequently switch between Bash/Zsh and PowerShell environments.

## Product Purpose
`termi` is a fast, local-first, minimalist cross-platform desktop terminal that eliminates spatial blindness, speeds up Git and CLI-agent workflows, and bridges PowerShell and Bash/Zsh muscle memory without sacrificing native terminal speed or TUI reliability. Success means the terminal grid stays instant and dominant while directory navigation, upstream Git awareness, session summaries, and dialect translation are one calm keystroke away.

## Positioning
Combines native Tauri v2 speed and OS-adaptive chrome with three capabilities rarely unified without bloat or cloud lock-in:
- OS-adaptive directory navigation (`OSC 7` live tracking + Git-root badges)
- Two-speed, auth-safe upstream Git Radar using system `git` (`ls-remote` drift detection on focus/refresh/pre-push, no background `git fetch` loops, no `libgit2`)
- Optional, deterministic, sub-millisecond cross-OS command dialect translation (Off by default, zero LLM in the command hot path)

## Operating Context
- macOS (`arm64`/`x64`, Unix PTY, `zsh` / `bash` / `fish`) and Windows 11 (`x64`/`arm64`, ConPTY, `pwsh` / `powershell.exe` / Git Bash / WSL).
- Single-window v1 workflow running full-screen TUIs (`vim`, `nvim`, `htop`, `less`), dev servers, Git commands, and CLI agents.
- Config-as-code at `~/.config/termi/config.toml` (honors absolute `$XDG_CONFIG_HOME`); API keys stored exclusively in OS Keychain / Credential Manager via `keyring` (`service = "com.termi.app"`).

## Capabilities and Constraints
- **v1 scope:** Core multi-tab split-pane terminal (`@xterm/xterm` WebGL + canvas fallback), 38 px OS-adaptive `TopBar` + Directory Dropdown, zero-reflow floating `HoverRail` + explicit AI Session Summarizer (BYOK / Ollama), two-speed Git Radar, optional dialect translator (Zsh `zle` + PowerShell `PSReadLine`), hot-reloading `config.toml` + Settings modal.
- **Hard constraints:** Tauri v2 APIs only; raw binary `Channel<InvokeResponseBody>` streaming (16 KB / 10 ms batching); zero writes to user dotfiles (session-scoped temp init shims only); system `git` only; no LLM in the execution hot path; secrets only in `keyring`; zero layout reflow for floating overlays.
- **Out of scope for v1:** Built-in 3-way merge conflict editor, visual Git commit graph (v1.5), file-manager rename/delete/drag operations, background `git fetch` polling, force-push, accounts/cloud sync/telemetry, `libgit2`, automatic Bash/Fish/WSL dialect interception.
- **Open items:** Windows ConPTY Job Object & resize-storm hardware verification; Milestone 2–4 implementation (M1 core terminal + chrome is committed).

## Brand Commitments
- **Name:** `termi` (lowercase).
- **Voice:** Terse, calm, technical, matter-of-fact; controls name their action directly without hype or dashboard chatter.

## Evidence on Hand
- Technical specification: [docs/SPEC.md](docs/SPEC.md) (Rev 2, post-EGM audit).
- Architecture & engineering rules: [.agent/rules/architecture.md](.agent/rules/architecture.md).
- Working Milestone 1 implementation (commit `183a631` + Phase 1C polish): Tauri v2 backend, OS-adaptive `TopBar`, split-pane `TerminalPane`, theme CSS variables.
- No marketing imagery, testimonials, or external brand logo assets exist yet (placeholder `src-tauri/icons/icon.png` only).

## Product Principles
1. **Terminal owns the viewport.** Chrome recedes; overlays never reflow the `xterm.js` grid.
2. **Keyboard-first, calm by default.** Zero account walls, zero dashboard clutter, OS-respecting shortcuts (`Cmd+...` on macOS, `Ctrl+Shift+...` on Windows).
3. **Local-first and non-destructive.** Never touch user dotfiles, never poll remote Git in the background, never send scrollback to an LLM without explicit user action and secret redaction.
4. **Honest state over false precision.** Show `upstream moved` / `↓?` instead of inventing commit counts from `ls-remote`, and fail closed to an editable prompt when cross-dialect IPC fails.

## Accessibility & Inclusion
- Target ≥ 4.5:1 contrast for body and muted chrome text in both dark and light themes.
- Full keyboard navigation (`Arrow` keys, `Enter`, `Escape`) and visible quiet `focus-visible` outlines on every interactive surface.
- Respect `prefers-reduced-motion` globally.
