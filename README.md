# termi

A fast, local-first, minimalist desktop terminal built with **Tauri v2**, **Rust**, **React**, and **@xterm/xterm**.

`termi` keeps the terminal grid dominant inside quiet, OS-adaptive glass chrome while bringing directory navigation, upstream Git awareness, explicit AI session summaries, and optional cross-OS command dialect translation one keystroke away.

## Current Release: `v0.1.1-alpha`

Pre-release builds are available on the [GitHub Releases](https://github.com/ayujha-dev/termi/releases) page.

### Install (macOS Apple Silicon / `arm64`)

1. Download `termi_0.1.1-alpha_aarch64.dmg` from the [v0.1.1-alpha release](https://github.com/ayujha-dev/termi/releases/tag/v0.1.1-alpha).
2. Open the DMG and drag **termi** into `/Applications`.
3. Because alpha builds are **unsigned / ad-hoc** (not notarized with an Apple Developer ID), if macOS Gatekeeper blocks the first launch, clear the quarantine attribute:

```sh
xattr -cr /Applications/termi.app
```

> **Alpha note:** Windows binaries and signed/notarized macOS builds are not yet published. Windows ConPTY hardware verification is still pending.

## Features

- **Core terminal & splits:** Multi-tab, recursive split-pane terminal (`@xterm/xterm` WebGL with canvas fallback), raw binary PTY streaming, and background tabs preserved without losing `FitAddon` geometry.
- **OS-adaptive Glass Cockpit chrome:** Translucent 38 px top bar with dark/light theme parity, solid fallback when vibrancy is disabled or opacity is `1.0`, macOS Overlay traffic-light inset, and Windows frameless caption controls.
- **Directory Navigator (`OSC 7`):** Live working directory tracking with a searchable parent/sibling/child folder dropdown, hidden-folder toggle, and Git-root badges.
- **Two-speed Git Radar:** Uses system `git` (no `libgit2`, no background `git fetch` loops). Watches local repo state and checks remote drift via `ls-remote` on focus, manual refresh, or pre-push, surfacing muted-amber `↓?` drift cues instead of invented commit counts.
- **Zero-reflow HoverRail & AI Session Summarizer:** Floating edge rail with context-aware launchers, user-pinned commands, and an explicitly triggered streaming 3-bullet session summarizer (BYOK OpenAI-compatible / Anthropic or local Ollama) with secret redaction and remote-egress confirmation.
- **Optional Dialect Translator (Off by default):** Deterministic, sub-millisecond cross-OS command translation (Zsh `zle` + PowerShell `PSReadLine`) with inline hints and muted-amber confirmation for destructive commands. Zero LLM calls in the command execution hot path.
- **Config-as-code & Keychain secrets:** Hot-reloading TOML configuration at `~/.config/termi/config.toml` (honors absolute `$XDG_CONFIG_HOME`) paired with a Settings modal and Command Palette. API keys are stored only in OS Keychain / Credential Manager via `keyring` (`service = "com.termi.app"`).

## Keyboard Shortcuts

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| New tab | `Cmd+T` | `Ctrl+Shift+T` |
| Close active pane | `Cmd+W` | `Ctrl+Shift+W` |
| Split vertical | `Cmd+D` | `Ctrl+Shift+D` |
| Split horizontal | `Cmd+Shift+D` | `Ctrl+Alt+D` |
| Switch directory | `Cmd+P` | `Ctrl+Shift+P` |
| Command palette | `Cmd+K` | `Ctrl+Shift+K` |
| Toggle HoverRail | `Cmd+Shift+E` | `Ctrl+Shift+E` |
| Open Settings | `Cmd+,` | `Ctrl+,` |
| Next / previous tab | `Cmd+Shift+]` / `[` | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| Jump to tab 1–9 | `Cmd+1` … `Cmd+9` | — |

## Configuration

`termi` reads and hot-reloads `~/.config/termi/config.toml` (or `$XDG_CONFIG_HOME/termi/config.toml` when set to an absolute path). You can edit settings visually via **Settings** (`Cmd+,` / `Ctrl+,`) or open the TOML file directly from the modal or Command Palette.

API keys for the optional AI Session Summarizer are never written to `config.toml`; they are saved exclusively in the OS Keychain / Credential Manager.

`termi` never edits your shell dotfiles (`.zshrc`, `.bashrc`, PowerShell profile). Shell integration uses session-scoped temporary init shims only.

## Build from Source

### Prerequisites

- Node.js 20+ and `pnpm`
- Rust stable toolchain (`rustup` / `cargo`)
- Tauri v2 platform prerequisites (Xcode Command Line Tools on macOS; WebView2 + MSVC build tools on Windows)

### Commands

```sh
# Install dependencies
pnpm install

# Run in development mode
pnpm tauri dev

# Typecheck and build the frontend
pnpm build

# Run Rust checks and tests
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml

# Build release app and installer bundle
pnpm tauri build
```

Bundled outputs are written under `src-tauri/target/release/bundle/`.

## Design & Docs

- [PRODUCT.md](PRODUCT.md) — product scope, principles, and constraints
- [DESIGN.md](DESIGN.md) — "The Glass Cockpit" design tokens and UI rules
- [docs/SPEC.md](docs/SPEC.md) — technical specification

## License

MIT © 2026 [Ayush Jha](LICENSE).
