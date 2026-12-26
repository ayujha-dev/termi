import { useCallback, useEffect, useState } from "react";
import {
  listenConfigError,
  listenConfigUpdated,
  listenPtyExit,
  listenPtyState,
} from "./lib/ipc";
import { matchShortcut } from "./lib/shortcuts";
import { useConfigStore } from "./stores/configStore";
import { useTabsStore } from "./stores/tabsStore";
import { TopBar } from "./components/TopBar";
import { SplitPaneView } from "./components/SplitPaneView";
import { HoverRail } from "./components/HoverRail";
import { findLeaf } from "./stores/tabsStore";

export default function App() {
  const bootstrap = useConfigStore((s) => s.bootstrap);
  const os = useConfigStore((s) => s.platform.os);
  const themeMode = useConfigStore((s) => s.config.appearance.theme);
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
  const [inGitRepo, setInGitRepo] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const showNotice = useCallback((message: string) => {
    setNotice(message);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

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
    return () => {
      void unlistenExit.then((fn) => fn());
      void unlistenState.then((fn) => fn());
      void unlistenCfg.then((fn) => fn());
      void unlistenCfgErr.then((fn) => fn());
    };
  }, [markPtyExited, updatePaneStateByPty, applyConfigResponse, showNotice]);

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

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <TopBar
        dirDropdownOpen={dirDropdownOpen}
        onToggleDirDropdown={() => setDirDropdownOpen((open) => !open)}
        onCloseDirDropdown={() => setDirDropdownOpen(false)}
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

        {notice && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed right-3 bottom-3 z-50 rounded-md border border-[var(--termi-border-strong)] bg-[var(--termi-chrome-solid)] px-3 py-1.5 text-[11.5px] text-[var(--termi-text)]"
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
        ptyId={activeLeaf?.ptyId ?? null}
        onNotice={showNotice}
      />
    </div>
  );
}
