import { useCallback, useEffect, useMemo, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  gitCheckRemoteDrift,
  listenConfigError,
  listenConfigUpdated,
  listenDialectConfirm,
  listenDialectConfirmDismissed,
  listenDialectError,
  listenDialectHint,
  listenPtyExit,
  listenPtyState,
  openConfigInEditor,
  setDialectMode,
  writePty,
  type DialectConfirmEvent,
  type DialectHintEvent,
} from "./lib/ipc";
import { matchShortcut } from "./lib/shortcuts";
import { useConfigStore } from "./stores/configStore";
import { findLeaf, useTabsStore } from "./stores/tabsStore";
import { TopBar } from "./components/TopBar";
import { SplitPaneView } from "./components/SplitPaneView";
import { HoverRail } from "./components/HoverRail";
import { DialectConfirmBar } from "./components/DialectConfirmBar";
import { DialectHint } from "./components/DialectHint";
import { SettingsModal } from "./components/SettingsModal";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette";

const encoder = new TextEncoder();

export default function App() {
  const bootstrap = useConfigStore((s) => s.bootstrap);
  const os = useConfigStore((s) => s.platform.os);
  const themeMode = useConfigStore((s) => s.config.appearance.theme);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);
  const dialectCfg = useConfigStore((s) => s.config.dialect);
  const pinnedCommands = useConfigStore((s) => s.config.pinned_commands);
  const resolvedTheme = useConfigStore((s) => s.resolvedTheme);
  const setResolvedTheme = useConfigStore((s) => s.setResolvedTheme);
  const applyConfigResponse = useConfigStore((s) => s.applyConfigResponse);

  const tabs = useTabsStore((s) => s.tabs);
  const activeTabId = useTabsStore((s) => s.activeTabId);
  const createTab = useTabsStore((s) => s.createTab);
  const closePane = useTabsStore((s) => s.closePane);
  const splitActivePane = useTabsStore((s) => s.splitActivePane);
  const cycleTab = useTabsStore((s) => s.cycleTab);
  const selectTabIndex = useTabsStore((s) => s.selectTabIndex);
  const markPtyExited = useTabsStore((s) => s.markPtyExited);
  const updatePaneStateByPty = useTabsStore((s) => s.updatePaneStateByPty);

  const [dirDropdownOpen, setDirDropdownOpen] = useState(false);
  const [hoverRailOpen, setHoverRailOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [summaryTriggerNonce, setSummaryTriggerNonce] = useState(0);
  const [inGitRepo, setInGitRepo] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmEvent, setConfirmEvent] = useState<DialectConfirmEvent | null>(
    null
  );
  const [hintEvent, setHintEvent] = useState<DialectHintEvent | null>(null);
  const [dialectPaused, setDialectPaused] = useState<string | null>(null);

  const solidSurface = !vibrancy || opacity >= 0.999;

  const showNotice = useCallback((message: string) => {
    setNotice(message);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!hintEvent) return;
    const timer = window.setTimeout(() => setHintEvent(null), 3200);
    return () => window.clearTimeout(timer);
  }, [hintEvent]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Sync data-theme attribute and react to system theme changes.
  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);

  useEffect(() => {
    if (themeMode !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const sync = () => setResolvedTheme(mq.matches ? "light" : "dark");
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [themeMode, setResolvedTheme]);

  // Subscribe to PTY exit, authoritative VT state, and config hot-reload events.
  useEffect(() => {
    const unlistenExit = listenPtyExit(({ ptyId, exitCode }) => {
      markPtyExited(ptyId, exitCode);
    });
    const unlistenState = listenPtyState((snapshot) => {
      updatePaneStateByPty(snapshot);
    });
    const unlistenCfg = listenConfigUpdated((res) => {
      applyConfigResponse(res);
      if (res.warnings.length > 0) {
        showNotice(`Config warning: ${res.warnings[0]}`);
      }
    });
    const unlistenCfgErr = listenConfigError(({ message }) => {
      showNotice(`Config error: ${message}`);
    });
    const unlistenDialectConfirm = listenDialectConfirm((ev) => {
      setConfirmEvent(ev);
    });
    const unlistenDialectDismissed = listenDialectConfirmDismissed((ev) => {
      setConfirmEvent((prev) =>
        prev?.confirmationId === ev.confirmationId ? null : prev
      );
    });
    const unlistenDialectHint = listenDialectHint((ev) => {
      if (useConfigStore.getState().config.dialect.show_inline_hint) {
        setHintEvent(ev);
      }
    });
    const unlistenDialectError = listenDialectError((ev) => {
      if (ev.paused) {
        setDialectPaused(ev.message);
      }
      showNotice(`Dialect: ${ev.message}`);
    });
    return () => {
      void unlistenExit.then((fn) => fn());
      void unlistenState.then((fn) => fn());
      void unlistenCfg.then((fn) => fn());
      void unlistenCfgErr.then((fn) => fn());
      void unlistenDialectConfirm.then((fn) => fn());
      void unlistenDialectDismissed.then((fn) => fn());
      void unlistenDialectHint.then((fn) => fn());
      void unlistenDialectError.then((fn) => fn());
    };
  }, [markPtyExited, updatePaneStateByPty, applyConfigResponse, showNotice]);

  useEffect(() => {
    if (!dialectCfg.enabled) setDialectPaused(null);
  }, [dialectCfg.enabled]);

  // OS-adaptive global shortcuts.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchShortcut(event, os);
      if (!action) return;
      event.preventDefault();

      if (action === "new-tab") {
        createTab();
      } else if (action === "close-pane") {
        const current = useTabsStore.getState();
        const active = current.tabs.find((t) => t.id === current.activeTabId);
        if (active) closePane(active.id, active.activePaneId);
      } else if (action === "directory-dropdown") {
        setDirDropdownOpen((open) => !open);
      } else if (action === "toggle-hover-rail") {
        setHoverRailOpen((open) => !open);
      } else if (action === "open-settings") {
        setSettingsOpen(true);
      } else if (action === "command-palette") {
        setPaletteOpen((open) => !open);
      } else if (action === "split-vertical") {
        splitActivePane("vertical");
      } else if (action === "split-horizontal") {
        splitActivePane("horizontal");
      } else if (action === "next-tab") {
        cycleTab(1);
      } else if (action === "prev-tab") {
        cycleTab(-1);
      } else if (action.type === "select-tab") {
        selectTabIndex(action.index);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [os, createTab, closePane, splitActivePane, cycleTab, selectTabIndex]);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeLeaf = activeTab
    ? findLeaf(activeTab.root, activeTab.activePaneId)
    : null;

  const paletteActions = useMemo<PaletteAction[]>(() => {
    const isMac = os === "macos";
    const base: PaletteAction[] = [
      {
        id: "new-tab",
        label: "New tab",
        hint: isMac ? "⌘T" : "Ctrl+Shift+T",
        run: () => createTab(),
      },
      {
        id: "split-vertical",
        label: "Split vertical",
        hint: isMac ? "⌘D" : "Ctrl+Shift+D",
        run: () => splitActivePane("vertical"),
      },
      {
        id: "split-horizontal",
        label: "Split horizontal",
        hint: isMac ? "⌘⇧D" : "Ctrl+Alt+D",
        run: () => splitActivePane("horizontal"),
      },
      {
        id: "dir-dropdown",
        label: "Switch directory",
        hint: isMac ? "⌘P" : "Ctrl+Shift+P",
        run: () => setDirDropdownOpen(true),
      },
      {
        id: "toggle-rail",
        label: "Toggle HoverRail",
        hint: isMac ? "⌘⇧E" : "Ctrl+Shift+E",
        run: () => setHoverRailOpen((o) => !o),
      },
      {
        id: "toggle-dialect",
        label: dialectCfg.enabled ? "Turn dialect off" : "Turn dialect on",
        hint: `${dialectCfg.input_dialect} → ${dialectCfg.target_shell}`,
        run: () => {
          void setDialectMode(
            !dialectCfg.enabled,
            dialectCfg.input_dialect,
            dialectCfg.target_shell
          ).catch((err) =>
            showNotice(err instanceof Error ? err.message : "Failed to toggle dialect")
          );
        },
      },
      {
        id: "summarize-session",
        label: "Summarize session",
        run: () => setSummaryTriggerNonce((n) => n + 1),
      },
      {
        id: "refresh-git",
        label: "Refresh Git drift",
        run: () => {
          if (!activeLeaf?.cwd || activeLeaf.cwd === "~") {
            showNotice("No active directory for Git check");
            return;
          }
          void gitCheckRemoteDrift(activeLeaf.cwd, true, activeLeaf.paneId)
            .then((d) => showNotice(`Git drift: ${d.state.replace(/_/g, " ")}`))
            .catch((err) =>
              showNotice(err instanceof Error ? err.message : "Git check failed")
            );
        },
      },
      {
        id: "open-settings",
        label: "Open Settings",
        hint: isMac ? "⌘," : "Ctrl+,",
        run: () => setSettingsOpen(true),
      },
      {
        id: "open-config",
        label: "Open config.toml",
        run: () => {
          void openConfigInEditor().catch((err) =>
            showNotice(err instanceof Error ? err.message : "Failed to open config")
          );
        },
      },
    ];

    const pins: PaletteAction[] = pinnedCommands
      .filter((p) => p.context === "always" || (p.context === "git_repo" && inGitRepo))
      .map((pin) => ({
        id: `pin-${pin.id}`,
        label: pin.label,
        hint: pin.command,
        run: () => {
          if (!activeLeaf?.ptyId || activeLeaf.isRemote || activeLeaf.inAltScreen) {
            void writeText(pin.command).catch(() => {});
            showNotice("Copied pinned command");
            return;
          }
          void writePty(activeLeaf.ptyId, encoder.encode(`${pin.command}\r`)).catch(
            (err) =>
              showNotice(err instanceof Error ? err.message : "Failed to run command")
          );
        },
      }));

    return [...base, ...pins];
  }, [
    os,
    createTab,
    splitActivePane,
    dialectCfg.enabled,
    dialectCfg.input_dialect,
    dialectCfg.target_shell,
    activeLeaf,
    pinnedCommands,
    inGitRepo,
    showNotice,
  ]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <TopBar
        dirDropdownOpen={dirDropdownOpen}
        onToggleDirDropdown={() => setDirDropdownOpen((open) => !open)}
        onCloseDirDropdown={() => setDirDropdownOpen(false)}
        onOpenSettings={() => setSettingsOpen(true)}
        dialectPaused={dialectPaused}
        onGitRepoChange={setInGitRepo}
        onNotice={showNotice}
      />

      {/* Background tabs stay mounted via CSS visibility layering (never display: none). */}
      <main className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              data-active={isActive}
              className={
                isActive
                  ? "absolute inset-0 z-10"
                  : "pointer-events-none invisible absolute inset-0 z-0"
              }
            >
              <SplitPaneView
                tabId={tab.id}
                node={tab.root}
                activePaneId={tab.activePaneId}
                isTabActive={isActive}
              />
            </div>
          );
        })}

        <DialectConfirmBar
          event={confirmEvent}
          solidSurface={solidSurface}
          fontFamily={fontFamily}
          onDismiss={() => setConfirmEvent(null)}
          onNotice={showNotice}
        />

        {!confirmEvent && (
          <DialectHint
            hint={hintEvent}
            solidSurface={solidSurface}
            fontFamily={fontFamily}
          />
        )}

        {notice && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed right-3 bottom-3 z-50 rounded-md border border-[var(--termi-border-strong)] px-3 py-1.5 text-[11.5px] text-[var(--termi-text)]"
            style={{
              backgroundColor: solidSurface
                ? "var(--termi-chrome-solid)"
                : "var(--termi-overlay-bg)",
              backdropFilter: solidSurface ? "none" : "blur(20px) saturate(145%)",
              WebkitBackdropFilter: solidSurface
                ? "none"
                : "blur(20px) saturate(145%)",
              boxShadow: "var(--termi-popover-shadow)",
            }}
          >
            {notice}
          </div>
        )}
      </main>

      <HoverRail
        open={hoverRailOpen}
        onOpenChange={setHoverRailOpen}
        inGitRepo={inGitRepo}
        isRemote={activeLeaf?.isRemote ?? false}
        inAltScreen={activeLeaf?.inAltScreen ?? false}
        promptState={activeLeaf?.promptState ?? "prompt"}
        paneId={activeLeaf?.paneId ?? null}
        ptyId={activeLeaf?.ptyId ?? null}
        summaryTriggerNonce={summaryTriggerNonce}
        onNotice={showNotice}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onNotice={showNotice}
      />

      <CommandPalette
        open={paletteOpen}
        actions={paletteActions}
        solidSurface={solidSurface}
        fontFamily={fontFamily}
        onClose={() => setPaletteOpen(false)}
      />
    </div>
  );
}
