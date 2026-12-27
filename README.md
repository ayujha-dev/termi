# termi

A fast, local-first, minimalist desktop terminal built with **Tauri v2**, **Rust**, **React**, and **@xterm/xterm**.

`termi` keeps the terminal grid dominant inside quiet, OS-adaptive glass chrome while bringing directory navigation, upstream Git awareness, explicit AI session summaries, and optional cross-OS command dialect translation one keystroke away.

## Current Release: `v0.1.2-alpha`

Pre-release builds are available on the [GitHub Releases](https://github.com/ayujha-dev/termi/releases) page.

### Install (macOS Apple Silicon / `arm64`)

1. Download `termi_0.1.2-alpha_aarch64.dmg` from the [v0.1.2-alpha release](https://github.com/ayujha-dev/termi/releases/tag/v0.1.2-alpha).
2. Open the DMG and drag **termi** into `/Applications`.
3. Because alpha builds are **unsigned / ad-hoc** (not notarized with an Apple Developer ID), if macOS Gatekeeper blocks the first launch, clear the quarantine attribute:

```sh
xattr -cr /Applications/termi.app
```

### Install (Windows 10/11 x64)

1. Download `termi_0.1.2-alpha_x64-setup.exe` from the [v0.1.2-alpha release](https://github.com/ayujha-dev/termi/releases/tag/v0.1.2-alpha).
2. Run the installer and launch **termi** from the Start menu.
3. The installer is **unsigned**. If Microsoft Defender SmartScreen warns on first launch, choose **More info → Run anyway**.
4. Windows 10 requires the **WebView2 Runtime** (preinstalled on Windows 11); the installer bootstraps it automatically when online.

> **Alpha note:** Builds are compiled and unit-tested on macOS (Apple Silicon) and Windows (x64) in CI, but remain unsigned pre-releases. The macOS build is `arm64` only (no Intel/universal DMG yet), and signed/notarized builds are not yet available. Windows ConPTY hardware verification is still in progress — please report any Windows-specific issues.

## Platform Support

| Platform | Status | Shells & integration |
| --- | --- | --- |
| macOS (Apple Silicon) | Alpha — `.dmg` published | `zsh`, `bash`, `fish` via session-scoped temp shims; native vibrancy |
| Windows 10/11 (x64) | Alpha — NSIS `setup.exe` published | PowerShell 7 (`pwsh`), Windows PowerShell, Git Bash, WSL via ConPTY + Job Objects; Mica background + custom caption controls; dialect hook via PowerShell `PSReadLine` |

All platforms use OS-adaptive shortcuts (`Cmd+…` on macOS, `Ctrl+Shift+…` on Windows), store API keys only in the OS Keychain / Credential Manager, and hot-reload `~/.config/termi/config.toml` (`%USERPROFILE%\.config\termi\config.toml` on Windows).

## Features

- **Core terminal & splits:** Multi-tab, recursive split-pane terminal (`@xterm/xterm` WebGL with canvas fallback), raw binary PTY streaming, and background tabs preserved without losing `FitAddon` geometry.
- **Dual-state WebGL2 Orb:** Shader-driven dormant/active orb with spring physics, fallback when WebGL2 is unavailable, and an app-wide error boundary so rendering failures never blank the terminal.
- **OS-adaptive Glass Cockpit chrome:** Translucent 38 px top bar with dark/light theme parity, solid fallback when vibrancy is disabled or opacity is `1.0`, macOS Overlay traffic-light inset, and Windows frameless caption controls with Mica.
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
# macOS (Apple Silicon): produces .app + termi_<version>_aarch64.dmg
# Windows (x64): produces NSIS termi_<version>_x64-setup.exe
pnpm tauri build
```

Bundled outputs are written under `src-tauri/target/release/bundle/` (for targeted builds such as `pnpm tauri build --target aarch64-apple-darwin`, under `src-tauri/target/<target>/release/bundle/`).

### Automated Alpha Releases

Pushing a `v*` tag (for example `v0.1.2-alpha`) triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which runs the frontend checks and Rust tests, builds the macOS `arm64` DMG on `macos-latest` and the Windows x64 NSIS installer on `windows-latest`, and publishes them as a GitHub pre-release. The workflow can also be run manually from the Actions tab (`workflow_dispatch`) to download the installers as artifacts without creating a release.

## Design & Docs

- [PRODUCT.md](PRODUCT.md) — product scope, principles, and constraints
- [DESIGN.md](DESIGN.md) — "The Glass Cockpit" design tokens and UI rules
- [docs/SPEC.md](docs/SPEC.md) — technical specification

## License

MIT © 2026 [Ayush Jha](LICENSE).
