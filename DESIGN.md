---
name: termi
description: Calm, local-first, OS-adaptive desktop terminal chrome that recedes behind the live grid.
colors:
  chrome-dark: "rgba(18, 18, 22, 0.78)"
  chrome-dark-solid: "#121216"
  overlay-dark: "rgba(18, 18, 22, 0.9)"
  canvas-dark: "rgb(14, 14, 17)"
  chrome-light: "rgba(245, 245, 247, 0.82)"
  chrome-light-solid: "#f5f5f7"
  overlay-light: "rgba(246, 246, 248, 0.92)"
  canvas-light: "rgb(250, 250, 252)"
  text-dark: "rgba(244, 244, 246, 0.94)"
  text-muted-dark: "rgba(212, 212, 220, 0.68)"
  text-light: "rgba(24, 24, 27, 0.94)"
  text-muted-light: "rgba(63, 63, 70, 0.78)"
  amber-text-dark: "rgba(245, 198, 112, 0.94)"
  amber-bg-dark: "rgba(217, 155, 48, 0.12)"
  amber-bg-hover-dark: "rgba(217, 155, 48, 0.19)"
  amber-border-dark: "rgba(217, 155, 48, 0.28)"
  amber-text-light: "rgba(133, 77, 10, 0.96)"
  amber-bg-light: "rgba(217, 146, 28, 0.11)"
  amber-bg-hover-light: "rgba(217, 146, 28, 0.18)"
  amber-border-light: "rgba(180, 116, 16, 0.28)"
  border-dark: "rgba(255, 255, 255, 0.08)"
  border-strong-dark: "rgba(255, 255, 255, 0.16)"
  divider-hover-dark: "rgba(255, 255, 255, 0.28)"
  focus-ring-dark: "rgba(255, 255, 255, 0.09)"
  border-light: "rgba(0, 0, 0, 0.08)"
  border-strong-light: "rgba(0, 0, 0, 0.18)"
  divider-hover-light: "rgba(0, 0, 0, 0.28)"
  focus-ring-light: "rgba(0, 0, 0, 0.1)"
  surface-tab-active-dark: "rgba(255, 255, 255, 0.1)"
  surface-tab-active-border-dark: "rgba(255, 255, 255, 0.1)"
  surface-tab-hover-dark: "rgba(255, 255, 255, 0.055)"
  surface-tab-active-light: "rgba(0, 0, 0, 0.075)"
  surface-tab-active-border-light: "rgba(0, 0, 0, 0.08)"
  surface-tab-hover-light: "rgba(0, 0, 0, 0.045)"
  surface-pill-dark: "rgba(255, 255, 255, 0.06)"
  surface-pill-hover-dark: "rgba(255, 255, 255, 0.11)"
  surface-pill-light: "rgba(0, 0, 0, 0.05)"
  surface-pill-hover-light: "rgba(0, 0, 0, 0.095)"
  kbd-bg-dark: "rgba(255, 255, 255, 0.08)"
  kbd-bg-light: "rgba(0, 0, 0, 0.06)"
  selection-dark: "rgba(228, 228, 231, 0.22)"
  selection-light: "rgba(24, 24, 27, 0.16)"
  scrim-dark: "rgba(0, 0, 0, 0.36)"
  scrim-subtle-dark: "rgba(0, 0, 0, 0.24)"
  scrim-light: "rgba(0, 0, 0, 0.16)"
  scrim-subtle-light: "rgba(0, 0, 0, 0.1)"
  window-close-hover: "#c42b1c"
  window-close-text: "#ffffff"
typography:
  chrome-tab:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI Variable\", \"Segoe UI\", sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  cwd-pill:
    fontFamily: "\"JetBrains Mono\", ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "11.5px"
    fontWeight: 400
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  terminal-body:
    fontFamily: "\"JetBrains Mono\", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.25
  exit-footer:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI Variable\", \"Segoe UI\", sans-serif"
    fontSize: "11.5px"
    fontWeight: 400
    lineHeight: 1.2
  keycap:
    fontFamily: "\"JetBrains Mono\", ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "10.5px"
    fontWeight: 400
    lineHeight: 1.2
rounded:
  sm: "4px"
  md: "6px"
spacing:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "10px"
  topbar-height: "38px"
components:
  topbar:
    backgroundColor: "{colors.chrome-dark}"
    textColor: "{colors.text-dark}"
    height: "38px"
    padding: "0 10px"
  tab-active:
    backgroundColor: "{colors.surface-tab-active-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.chrome-tab}"
    rounded: "{rounded.md}"
    height: "26px"
    padding: "0 10px"
  cwd-pill:
    backgroundColor: "{colors.surface-pill-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.cwd-pill}"
    rounded: "{rounded.md}"
    height: "24px"
    padding: "0 8px"
  keycap:
    backgroundColor: "{colors.surface-pill-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.keycap}"
    rounded: "{rounded.sm}"
    padding: "1px 6px"
---

# Design System: termi

## Overview
**Creative North Star: "The Glass Cockpit"**

`termi` is a calm, ultra-quiet desktop instrument whose chrome recedes behind live terminal output. Rather than competing with code, syntax highlighting, or TUI layouts, the surrounding interface relies on translucent obsidian and frost surfaces, single-pixel hairlines, and OS-native window geometry (macOS Overlay traffic lights, Windows frameless caption controls).

Dark mode is primary with full light-theme parity; both themes stay strictly monochrome in chrome so semantic terminal colors, subtle active-pane cues, and future muted-amber Git drift pills read effortlessly without neon, glow, or visual fatigue.

**Key Characteristics:**
- Translucent dark/light glass chrome (`blur(18px) saturate(140%)`) with crisp solid opaque fallback when `vibrancy = false` or `opacity = 1.0`.
- Strict 1 px hairline separation everywhere; zero drop shadows on flat chrome (subtle elevation shadow on Layer 3 floating overlays only).
- OS-adaptive 38 px titlebar geometry respecting native window controls.
- Tight, optical typography pairing platform UI sans with user-configured monospace (`JetBrains Mono` default).
- Full keyboard ergonomics and `prefers-reduced-motion` compliance.

## Colors
Strictly neutral monochrome chrome with dark primary and light parity; semantic color belongs inside the terminal grid and rare status cues (such as muted amber for upstream Git drift in Milestone 3).

### Neutral (Dark Theme)
- **Obsidian Glass** (`rgba(18, 18, 22, 0.78)`): Translucent 38 px top bar surface (`--termi-chrome-bg`).
- **Obsidian Solid** (`#121216`): Solid opaque chrome fallback and exit footer (`--termi-chrome-solid`).
- **Void Canvas** (`rgb(14, 14, 17)`): Terminal pane background base blended with user `opacity` (`--termi-canvas-rgb`).
- **Crisp Chalk** (`rgba(244, 244, 246, 0.94)`): Primary chrome text and active tabs (`--termi-text`).
- **Muted Pewter** (`rgba(212, 212, 220, 0.68)`): Inactive tabs, icons, and secondary labels (`--termi-text-muted`).
- **Hairline Light** (`rgba(255, 255, 255, 0.08)`): Structural 1 px borders and split dividers (`--termi-border`).
- **Hairline Strong** (`rgba(255, 255, 255, 0.16)`): Hover borders, scrollbars, and focus outlines (`--termi-border-strong`).

### Neutral (Light Theme)
- **Frost Glass** (`rgba(245, 245, 247, 0.82)`): Translucent light top bar (`--termi-chrome-bg`).
- **Frost Solid** (`#f5f5f7`): Opaque light chrome and exit footer (`--termi-chrome-solid`).
- **Paper Canvas** (`rgb(250, 250, 252)`): Light terminal pane base (`--termi-canvas-rgb`).
- **Carbon Ink** (`rgba(24, 24, 27, 0.94)`): Primary light-mode chrome text (`--termi-text`).
- **Graphite Muted** (`rgba(63, 63, 70, 0.78)`): Secondary light-mode text (`--termi-text-muted`).
- **Hairline Ink** (`rgba(0, 0, 0, 0.08)`): Light-mode 1 px structural borders (`--termi-border`).
- **Hairline Ink Strong** (`rgba(0, 0, 0, 0.18)`): Light-mode hover borders and focus outlines (`--termi-border-strong`).

### Named Rules
**The Monochrome Chrome Rule.** Never introduce decorative neon, gradient text, or purple/cyan chrome accents; keep UI surfaces neutral so terminal ANSI output and rare muted-amber drift cues carry the signal.
**The Solid Fallback Rule.** When `vibrancy` is disabled or `opacity >= 0.999`, disable `backdrop-filter` and render `--termi-chrome-solid` / opaque canvas cleanly.

## Typography
**UI Chrome Font:** `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", sans-serif` — keeps window chrome indistinguishable from native macOS and Windows instruments.
**Paths, Code & Terminal Font:** `"JetBrains Mono"` (user-configurable via `config.toml`) with platform monospace fallbacks.

### Hierarchy
- **Chrome Tab** (500 weight, 12px, line-height 1.2, tracking -0.01em): Tab labels inside the 38 px titlebar.
- **CWD Pill** (400 weight, 11.5px, monospace, tracking -0.01em): Truncated current working directory breadcrumb.
- **Terminal Body** (400 weight, 13px default, line-height 1.25, user-configurable 9–28px): Live `@xterm/xterm` canvas.
- **Exit Footer** (400 weight, 11.5px, tabular numerals): Process exit status message.
- **Keycap** (400 weight, 10.5px, monospace): Inline shortcut hints (`Enter`, `Esc`).

## Layout
- Single-window desktop frame (`minWidth: 640`, `minHeight: 420`).
- **TopBar:** Fixed `38px` height, frameless drag region strictly on empty chrome (`data-tauri-drag-region`), non-drag siblings for all interactive controls.
  - **macOS:** `78px` left inset for traffic lights (`12px` when fullscreen); tabs flex left; CWD pill anchored **right**.
  - **Windows:** CWD pill anchored **left**; tabs flex center; `138px` caption controls (`min`, `max`, `close`) anchored **right**.
- **Terminal Area:** Flexible remaining height (`flex-1 min-h-0`). Background tabs remain mounted via `invisible pointer-events-none absolute inset-0` (never `display: none`).
- **Split Panes:** Recursive binary flex tree (`vertical` = columns, `horizontal` = rows), `ratio` clamped `[0.15, 0.85]`, minimum leaf `120×80 px`.
- **Overlay Rule:** Floating chrome (`HoverRail`, popovers, confirmation bars) must use `position: fixed` / `absolute` with zero layout reflow of the terminal grid.

## Elevation & Depth
Flat tonal layering reinforced by native translucency and 1 px hairlines — **no drop shadows on chrome elements**.
- **Layer 0:** OS vibrancy / Mica desktop bleed-through + translucent terminal canvas.
- **Layer 1:** Active pane focus uses a subtle 1 px inner hairline (`inset 0 0 0 1px var(--termi-focus-ring)`) **only** when a tab is split into multiple panes.
- **Layer 2:** Translucent `TopBar` (`blur(18px) saturate(140%)`) anchored by a single bottom 1 px hairline.
- **Layer 3 (floating overlays):** `DirectoryDropdown`, `ShellSwitcher`, `GitPill` popover, `HoverRail`, `DialectConfirmBar`, `DialectHint`, `SettingsModal`, `CommandPalette`, and notice toasts use `--termi-overlay-bg`, `blur(20px) saturate(145%)`, `rounded-md`, and subtle `--termi-popover-shadow` (`0 10px 28px rgba(0,0,0,0.28)` dark / `0 10px 24px rgba(0,0,0,0.1)` light). Modal backdrops use `--termi-scrim` (`SettingsModal`) and `--termi-scrim-subtle` (`CommandPalette`). Chrome bars and tabs remain completely shadow-free.

## Shapes
- **Small controls & keycaps:** Gently curved edges (`4px` radius).
- **Tabs, CWD pill, icon buttons:** Compact rounded rectangles (`6px` radius).
- **Window dividers:** Sharp `1px` rendered hairline wrapped in an invisible `9px` pointer grab target (`-left-1` / `-top-1`).
- **Icons:** Stroke-only authored SVGs (`10–13px`, `1–1.4px` stroke width); zero filled icons or Unicode glyph stand-ins.

## Components
- **TopBar:** 38 px OS-adaptive frameless bar with drag region, scrollable hidden-scrollbar tab strip, `+` new-tab button, CWD pill, and Windows caption controls.
- **Tab Item:** `26px` height, `min 84px` / `max 184px`, `6px` radius. Active state uses `--termi-tab-active` fill + 1 px `--termi-tab-active-border` + subtle close affordance (`opacity 0.55 → 1`); inactive tabs highlight on hover and reveal close on hover. Supports middle-click (`onAuxClick`) close.
- **CWD Pill:** `24px` height, `max 232px`, monospace truncated path preceded by a 12 px stroke-only folder icon (`opacity 0.65`), subtle hover border/fill shift.
- **Split Divider:** `1px` hairline (`--termi-border`), highlights to `--termi-divider-hover` while dragging, `9px` invisible hit target for comfortable trackpad/mouse grabbing.
- **Exit Footer:** Opaque bottom strip (`--termi-chrome-solid`), top 1 px border, tabular exit code, inline bordered keycaps (`Enter`, `Esc`), quiet `Restart` / `Close` buttons.

## Do's and Don'ts
### Do:
- **Do** keep `TopBar` at `38px` with CWD pill **right on macOS** (`78px` traffic-light inset, `12px` fullscreen) and **left on Windows** (`138px` caption controls).
- **Do** pair `1px` rendered hairlines with generous invisible hit targets (e.g., `9px` on split dividers).
- **Do** use semantic CSS variables (`--termi-*`) so every component works identically in dark and light modes.
- **Do** hide background tabs with CSS `invisible pointer-events-none absolute inset-0` to preserve `FitAddon` measurements.
- **Do** use stroke-only SVGs at consistent `1–1.4px` weights and `tabular-nums` for counts/exit codes.

### Don't:
- **Don't** add neon colors, glowing focus halos, gradient text, or filled decorative icons.
- **Don't** hardcode white/black rgba overlays inside components (`use var(--termi-focus-ring)` instead).
- **Don't** show a native scrollbar inside the 38 px tab strip.
- **Don't** show pane focus rings on single-pane tabs.
- **Don't** let floating overlays (`HoverRail`, popovers, drawers) trigger `ResizeObserver` or reflow the terminal grid.
