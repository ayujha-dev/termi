import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { findLeaf, useTabsStore } from "../stores/tabsStore";
import { useConfigStore } from "../stores/configStore";

function formatShortCwd(cwd: string): string {
  if (!cwd || cwd === "~") return "~";
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…/${parts.slice(-2).join("/")}`;
}

export function TopBar() {
  const os = useConfigStore((s) => s.platform.os);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);

  const tabs = useTabsStore((s) => s.tabs);
  const activeTabId = useTabsStore((s) => s.activeTabId);
  const setActiveTab = useTabsStore((s) => s.setActiveTab);
  const createTab = useTabsStore((s) => s.createTab);
  const closeTab = useTabsStore((s) => s.closeTab);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);

  const isMac = os === "macos";
  const isWindows = os === "windows";
  const solidSurface = !vibrancy || opacity >= 0.999;

  useEffect(() => {
    let disposed = false;
    const win = getCurrentWindow();

    const syncWindowState = async () => {
      try {
        const [fs, max] = await Promise.all([
          win.isFullscreen(),
          win.isMaximized(),
        ]);
        if (!disposed) {
          setIsFullscreen(fs);
          setIsMaximized(max);
        }
      } catch {
        // Running outside Tauri window context (e.g. plain browser preview).
      }
    };

    void syncWindowState();
    const unlistenPromise = win
      .onResized(() => {
        void syncWindowState();
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      void unlistenPromise.then((fn) => fn?.());
    };
  }, []);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeLeaf = activeTab
    ? findLeaf(activeTab.root, activeTab.activePaneId)
    : null;
  const cwdLabel = formatShortCwd(activeLeaf?.cwd ?? "~");

  const handleToggleMaximize = () => {
    void getCurrentWindow()
      .toggleMaximize()
      .catch(() => {});
  };

  const handleMinimize = () => {
    void getCurrentWindow()
      .minimize()
      .catch(() => {});
  };

  const handleClose = () => {
    void getCurrentWindow()
      .close()
      .catch(() => {});
  };

  const cwdPill = (
    <button
      type="button"
      title={activeLeaf?.cwd ?? "~"}
      className="termi-no-drag flex h-6 max-w-[200px] shrink-0 items-center gap-1.5 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2.5 text-[11.5px] text-[var(--termi-text)] transition-colors duration-150 hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
      style={{
        fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
      }}
    >
      <span className="truncate">{cwdLabel}</span>
    </button>
  );

  const newTabButton = (
    <button
      type="button"
      aria-label="New tab"
      title="New tab (Shift-click options in Milestone 2)"
      onClick={(e) => {
        const cwd = e.shiftKey ? activeLeaf?.cwd : undefined;
        createTab({ cwd });
      }}
      className="termi-no-drag flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--termi-text-muted)] transition-colors duration-150 hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M8 3.25V12.75M3.25 8H12.75"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    </button>
  );

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget) handleToggleMaximize();
      }}
      className="flex h-[38px] shrink-0 select-none items-center gap-2 border-b border-[var(--termi-border)] px-2.5 text-[12px]"
      style={{
        backgroundColor: solidSurface
          ? "var(--termi-chrome-solid)"
          : "var(--termi-chrome-bg)",
        paddingLeft: isMac ? (isFullscreen ? 12 : 78) : 10,
        paddingRight: isWindows ? 0 : 10,
      }}
    >
      {/* Windows: CWD breadcrumb pill sits on the left, clear of caption buttons. */}
      {isWindows && cwdPill}

      {/* Tabs region */}
      <nav
        aria-label="Terminal tabs"
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTabId;
          const leaf = findLeaf(tab.root, tab.activePaneId);
          const label = leaf?.title || `Shell ${index + 1}`;
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              tabIndex={0}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setActiveTab(tab.id);
                }
              }}
              className="termi-no-drag group flex h-[26px] max-w-[180px] min-w-[84px] shrink-0 cursor-default items-center gap-1.5 rounded-md px-2.5 transition-colors duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
              style={{
                backgroundColor: isActive
                  ? "var(--termi-tab-active)"
                  : "transparent",
                color: isActive
                  ? "var(--termi-text)"
                  : "var(--termi-text-muted)",
              }}
            >
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
                {label}
              </span>
              <button
                type="button"
                aria-label={`Close ${label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tab.id);
                }}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded opacity-0 transition-opacity duration-150 hover:bg-[var(--termi-pill-hover)] group-hover:opacity-75 focus-visible:opacity-100"
              >
                <svg
                  width="9"
                  height="9"
                  viewBox="0 0 12 12"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M3 3L9 9M9 3L3 9"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </div>
          );
        })}

        {newTabButton}
      </nav>

      {/* macOS: CWD breadcrumb pill sits on the right, clear of traffic lights. */}
      {!isWindows && cwdPill}

      {/* Windows frameless caption controls (138 px width). */}
      {isWindows && (
        <div className="termi-no-drag flex h-full w-[138px] shrink-0 items-center">
          <button
            type="button"
            aria-label="Minimize"
            onClick={handleMinimize}
            className="flex h-full flex-1 items-center justify-center text-[var(--termi-text-muted)] transition-colors hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)]"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M1 5H9" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
          <button
            type="button"
            aria-label={isMaximized ? "Restore" : "Maximize"}
            onClick={handleToggleMaximize}
            className="flex h-full flex-1 items-center justify-center text-[var(--termi-text-muted)] transition-colors hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)]"
          >
            {isMaximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="2.5" y="1" width="6.5" height="6.5" stroke="currentColor" strokeWidth="1" />
                <rect x="1" y="2.5" width="6.5" height="6.5" fill="var(--termi-chrome-solid)" stroke="currentColor" strokeWidth="1" />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="1" y="1" width="8" height="8" stroke="currentColor" strokeWidth="1" />
              </svg>
            )}
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={handleClose}
            className="flex h-full flex-1 items-center justify-center text-[var(--termi-text-muted)] transition-colors hover:bg-[#c42b1c] hover:text-white"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M1.5 1.5L8.5 8.5M8.5 1.5L1.5 8.5" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
        </div>
      )}
    </header>
  );
}
