import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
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
import { bootstrapGitListeners, useGitStore } from "./stores/gitStore";
import { useOrbStore } from "./stores/orbStore";
import { findLeaf, useTabsStore } from "./stores/tabsStore";
import { TopBar } from "./components/TopBar";
import { SplitPaneView } from "./components/SplitPaneView";
import { Sidebar } from "./components/Sidebar";
import { DialectConfirmBar } from "./components/DialectConfirmBar";
import { DialectHint } from "./components/DialectHint";
import { CommandReviewBar } from "./components/CommandReviewBar";
import { Orb } from "./components/orb/Orb";
import { SettingsModal } from "./components/SettingsModal";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";

const encoder = new TextEncoder();

const TabSlot = memo(function TabSlot({
  tabId,
  isActive,
}: {
  tabId: string;
  isActive: boolean;
}) {
  const root = useTabsStore(
    (s) => s.tabs.find((t) => t.id === tabId)?.root ?? null
  );
  const activePaneId = useTabsStore(
    (s) => s.tabs.find((t) => t.id === tabId)?.activePaneId ?? ""
  );
  if (!root) return null;
  return (
    <div
      data-active={isActive}
      className={
        isActive
          ? "absolute inset-0 z-10"
          : "pointer-events-none invisible absolute inset-0 z-0"
      }
    >
      <SplitPaneView
        tabId={tabId}
        node={root}
        activePaneId={activePaneId}
        isTabActive={isActive}
      />
    </div>
  );
});

export default function App() {
  const bootstrap = useConfigStore((s) => s.bootstrap);
  const os = useConfigStore((s) => s.platform.os);
  const themeMode = useConfigStore((s) => s.config.appearance.theme);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);
  const sidebarMode = useConfigStore((s) => s.config.sidebar.mode);
  const dialectEnabled = useConfigStore((s) => s.config.dialect.enabled);
  const inputDialect = useConfigStore((s) => s.config.dialect.input_dialect);
  const targetShell = useConfigStore((s) => s.config.dialect.target_shell);
  const pinnedCommands = useConfigStore((s) => s.config.pinned_commands);
  const resolvedTheme = useConfigStore((s) => s.resolvedTheme);
  const setResolvedTheme = useConfigStore((s) => s.setResolvedTheme);
  const applyConfigResponse = useConfigStore((s) => s.applyConfigResponse);

  const tabIdsKey = useTabsStore((s) => s.tabs.map((t) => t.id).join("\x01"));
  const tabIds = useMemo(
    () => (tabIdsKey ? tabIdsKey.split("\x01") : []),
    [tabIdsKey]
  );
  const activeTabId = useTabsStore((s) => s.activeTabId);
  const activePaneId = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.paneId ?? null) : null;
  });
  const activePtyId = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.ptyId ?? null) : null;
  });
  const activeCwd = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.cwd ?? "~") : "~";
  });
  const activeShellId = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.shellId ?? "auto") : "auto";
  });
  const activeIsRemote = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.isRemote ?? false) : false;
  });
  const activeInAltScreen = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.inAltScreen ?? false) : false;
  });
  const activePromptState = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.promptState ?? "prompt") : "prompt";
  });
  const createTab = useTabsStore((s) => s.createTab);
  const closePane = useTabsStore((s) => s.closePane);
  const splitActivePane = useTabsStore((s) => s.splitActivePane);
  const cycleTab = useTabsStore((s) => s.cycleTab);
  const selectTabIndex = useTabsStore((s) => s.selectTabIndex);
  const markPtyExited = useTabsStore((s) => s.markPtyExited);
  const updatePaneStateByPty = useTabsStore((s) => s.updatePaneStateByPty);

  const [dirDropdownOpen, setDirDropdownOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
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
    bootstrapGitListeners();
  }, [bootstrap]);

  // Close overlay sidebar state if user switches to pinned mode.
  useEffect(() => {
    if (sidebarMode === "pinned") {
      setSidebarOpen(false);
    }
  }, [sidebarMode]);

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
    if (!dialectEnabled) setDialectPaused(null);
  }, [dialectEnabled]);

  // OS-adaptive global shortcuts.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchShortcut(event, os);
      if (!action) return;
      if (action === "toggle-sidebar") {
        if (event.repeat) return;
        const mode = useConfigStore.getState().config.sidebar.mode;
        if (mode === "pinned") return;
        event.preventDefault();
        setSidebarOpen((open) => !open);
        return;
      }
      if (action === "toggle-orb") {
        if (event.repeat) return;
        event.preventDefault();
        const orb = useOrbStore.getState();
        if (!orb.popoverOpen) {
          orb.openPopover({ focusInput: orb.mode === "active" });
        } else {
          orb.toggleMode();
        }
        return;
      }

      event.preventDefault();
      if (action === "new-tab") {
        createTab();
      } else if (action === "close-pane") {
        const current = useTabsStore.getState();
        const active = current.tabs.find((t) => t.id === current.activeTabId);
        if (active) closePane(active.id, active.activePaneId);
      } else if (action === "directory-dropdown") {
        setDirDropdownOpen((open) => !open);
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
      ...(sidebarMode !== "pinned"
        ? [
            {
              id: "toggle-sidebar",
              label: "Toggle sidebar",
              hint: isMac ? "⌘⇧E" : "Ctrl+Shift+E",
              run: () => setSidebarOpen((o) => !o),
            },
          ]
        : []),
      {
        id: "toggle-orb",
        label: "Toggle AI / Git Orb",
        hint: isMac ? "⌘⇧O" : "Ctrl+Shift+O",
        run: () => {
          const orb = useOrbStore.getState();
          if (!orb.popoverOpen) {
            orb.openPopover({ focusInput: orb.mode === "active" });
          } else {
            orb.toggleMode();
          }
        },
      },
      {
        id: "toggle-dialect",
        label: dialectEnabled ? "Turn dialect off" : "Turn dialect on",
        hint: `${inputDialect} → ${targetShell}`,
        run: () => {
          void setDialectMode(!dialectEnabled, inputDialect, targetShell).catch(
            (err) =>
              showNotice(
                err instanceof Error ? err.message : "Failed to toggle dialect"
              )
          );
        },
      },
      {
        id: "summarize-session",
        label: "Summarize session",
        run: () => {
          if (!activePaneId) return;
          const orb = useOrbStore.getState();
          orb.setMode("active");
          orb.openPopover();
          void orb.startSummary(activePaneId);
        },
      },
      {
        id: "refresh-git",
        label: "Refresh Git drift",
        run: () => {
          if (!activeCwd || activeCwd === "~") {
            showNotice("No active directory for Git check");
            return;
          }
          void useGitStore
            .getState()
            .checkDrift(activeCwd, true, activePaneId ?? "")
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
          if (!activePtyId || activeIsRemote || activeInAltScreen) {
            void writeText(pin.command).catch(() => {});
            showNotice("Copied pinned command");
            return;
          }
          void writePty(activePtyId, encoder.encode(`${pin.command}\r`)).catch(
            (err) =>
              showNotice(err instanceof Error ? err.message : "Failed to run command")
          );
        },
      }));

    return [...base, ...pins];
  }, [
    os,
    sidebarMode,
    createTab,
    splitActivePane,
    dialectEnabled,
    inputDialect,
    targetShell,
    activePaneId,
    activePtyId,
    activeCwd,
    activeIsRemote,
    activeInAltScreen,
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
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        dialectPaused={dialectPaused}
        onGitRepoChange={setInGitRepo}
        onNotice={showNotice}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          open={sidebarOpen}
          onOpenChange={setSidebarOpen}
          inGitRepo={inGitRepo}
          isRemote={activeIsRemote}
          inAltScreen={activeInAltScreen}
          promptState={activePromptState}
          paneId={activePaneId}
          cwd={activeCwd}
          ptyId={activePtyId}
          onOpenSettings={() => setSettingsOpen(true)}
          onNotice={showNotice}
        />

        {/* Background tabs stay mounted via CSS visibility layering (never display: none). */}
        <main
          className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
          style={{ contain: "layout style paint" }}
        >
          {tabIds.map((tabId) => (
            <TabSlot
              key={tabId}
              tabId={tabId}
              isActive={tabId === activeTabId}
            />
          ))}

          <CommandReviewBar
            paneId={activePaneId}
            ptyId={activePtyId}
            cwd={activeCwd}
            shellId={activeShellId}
            promptState={activePromptState}
            inAltScreen={activeInAltScreen}
            solidSurface={solidSurface}
            fontFamily={fontFamily}
            onNotice={showNotice}
          />

          <DialectConfirmBar
            event={confirmEvent}
            solidSurface={solidSurface}
            fontFamily={fontFamily}
            onDismiss={() => setConfirmEvent(null)}
            onNotice={showNotice}
          />
        </main>
      </div>

      {/* Keep fixed DialectHint outside contained <main>. */}
      {!confirmEvent && (
        <DialectHint
          hint={hintEvent}
          solidSurface={solidSurface}
          fontFamily={fontFamily}
        />
      )}

      {/* Shared bottom-right stack so transient notice toasts stack cleanly above the Orb. */}
      <div className="pointer-events-none fixed right-4 bottom-4 z-40 flex flex-col items-end gap-3">
        {notice && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto rounded-md border border-[var(--termi-border-strong)] px-3 py-1.5 text-[11.5px] text-[var(--termi-text)]"
            style={{
              backgroundColor: solidSurface
                ? "var(--termi-chrome-solid)"
                : "var(--termi-overlay-bg)",
              backgroundImage: solidSurface
                ? "none"
                : "var(--termi-panel-glow)",
              backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
              WebkitBackdropFilter: solidSurface
                ? "none"
                : "var(--termi-glass-blur)",
              boxShadow: "var(--termi-popover-shadow)",
            }}
          >
            {notice}
          </div>
        )}

        <Orb
          paneId={activePaneId}
          ptyId={activePtyId}
          cwd={activeCwd}
          shellId={activeShellId}
          isRemote={activeIsRemote}
          solidSurface={solidSurface}
          onOpenAiSettings={() => setSettingsOpen(true)}
          onNotice={showNotice}
        />
      </div>

      <ErrorBoundary
        label="Settings"
        resetKey={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      >
        <SettingsModal
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          onNotice={showNotice}
        />
      </ErrorBoundary>

      <ErrorBoundary
        label="Command palette"
        resetKey={paletteOpen}
        onClose={() => setPaletteOpen(false)}
      >
        <CommandPalette
          open={paletteOpen}
          actions={paletteActions}
          solidSurface={solidSurface}
          fontFamily={fontFamily}
          onClose={() => setPaletteOpen(false)}
        />
      </ErrorBoundary>
    </div>
  );
}
