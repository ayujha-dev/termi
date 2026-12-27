export type ShortcutAction =
  | "new-tab"
  | "close-pane"
  | "split-vertical"
  | "split-horizontal"
  | "directory-dropdown"
  | "toggle-sidebar"
  | "toggle-orb"
  | "open-settings"
  | "command-palette"
  | "next-tab"
  | "prev-tab"
  | { type: "select-tab"; index: number };

/**
 * OS-adaptive shortcut mapping per docs/SPEC.md §3.1:
 * - macOS uses Cmd+...
 * - Windows uses Ctrl+Shift+... / Ctrl+Alt+D so Ctrl+K/P/W/T remain free for readline/PowerShell.
 */
export function matchShortcut(
  event: KeyboardEvent,
  os: "macos" | "windows" | "linux"
): ShortcutAction | null {
  const key = event.key.toLowerCase();

  if (os === "macos") {
    if (event.metaKey && !event.ctrlKey && !event.altKey) {
      if (!event.shiftKey && key === "t") return "new-tab";
      if (!event.shiftKey && key === "w") return "close-pane";
      if (!event.shiftKey && key === "p") return "directory-dropdown";
      if (!event.shiftKey && key === "k") return "command-palette";
      if (!event.shiftKey && key === ",") return "open-settings";
      if (event.shiftKey && key === "e") return "toggle-sidebar";
      if (event.shiftKey && key === "o") return "toggle-orb";
      if (!event.shiftKey && key === "d") return "split-vertical";
      if (event.shiftKey && key === "d") return "split-horizontal";
      if (event.shiftKey && key === "]") return "next-tab";
      if (event.shiftKey && key === "[") return "prev-tab";
      if (!event.shiftKey && key >= "1" && key <= "9") {
        return { type: "select-tab", index: Number(key) - 1 };
      }
    }
    return null;
  }

  // Windows / Linux: require Ctrl+Shift (or Ctrl+Alt+D for horizontal split, Ctrl+, for settings).
  if (event.ctrlKey && !event.metaKey) {
    if (event.shiftKey && !event.altKey && key === "t") return "new-tab";
    if (event.shiftKey && !event.altKey && key === "w") return "close-pane";
    if (event.shiftKey && !event.altKey && key === "p") return "directory-dropdown";
    if (event.shiftKey && !event.altKey && key === "k") return "command-palette";
    if (!event.shiftKey && !event.altKey && key === ",") return "open-settings";
    if (event.shiftKey && !event.altKey && key === "e") return "toggle-sidebar";
    if (event.shiftKey && !event.altKey && key === "o") return "toggle-orb";
    if (event.shiftKey && !event.altKey && key === "d") return "split-vertical";
    if (event.altKey && !event.shiftKey && key === "d") return "split-horizontal";
    if (!event.altKey && event.key === "Tab") {
      return event.shiftKey ? "prev-tab" : "next-tab";
    }
  }
  return null;
}
