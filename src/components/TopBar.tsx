import { useEffect, useMemo, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri, setDialectMode } from "../lib/ipc";
import { findLeaf, useTabsStore } from "../stores/tabsStore";
import { useConfigStore } from "../stores/configStore";
import { DirectoryDropdown } from "./DirectoryDropdown";
import { GitPill } from "./GitPill";
import { IconSidebar } from "./icons";
import { ShellSwitcher, type ShellMenuPosition } from "./ShellSwitcher";

interface TopBarProps {
  dirDropdownOpen: boolean;
  onToggleDirDropdown: () => void;
  onCloseDirDropdown: () => void;
  onOpenSettings: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  dialectPaused?: string | null;
  onGitRepoChange?: (inGitRepo: boolean) => void;
  onNotice: (message: string) => void;
}

function shortDialect(name: string): string {
  switch (name.toLowerCase()) {
    case "powershell":
    case "pwsh":
      return "PS";
    case "bash":
      return "bash";
    case "zsh":
      return "zsh";
    case "auto":
      return "auto";
    default:
      return name;
  }
}

function formatShortCwd(cwd: string): string {
  if (!cwd || cwd === "~") return "~";
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…/${parts.slice(-2).join("/")}`;
}

export function TopBar({
  dirDropdownOpen,
  onToggleDirDropdown,
  onCloseDirDropdown,
  onOpenSettings,
  sidebarOpen,
  onToggleSidebar,
  dialectPaused,
  onGitRepoChange,
  onNotice,
}: TopBarProps) {
  const os = useConfigStore((s) => s.platform.os);
  const shells = useConfigStore((s) => s.shells);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);
  const dialectEnabled = useConfigStore((s) => s.config.dialect.enabled);
  const inputDialect = useConfigStore((s) => s.config.dialect.input_dialect);
  const targetShell = useConfigStore((s) => s.config.dialect.target_shell);
  const sidebarMode = useConfigStore((s) => s.config.sidebar.mode);

  // Primitive key selector avoids re-rendering TopBar on background OSC updates or split drags.
  const tabHeadersKey = useTabsStore((s) =>
    s.tabs
      .map(
        (t, i) =>
          `${t.id}\x00${findLeaf(t.root, t.activePaneId)?.title || `Shell ${i + 1}`}`
      )
      .join("\x01")
  );
  const tabHeaders = useMemo(
    () =>
      tabHeadersKey
        ? tabHeadersKey.split("\x01").map((entry) => {
            const sep = entry.indexOf("\x00");
            return {
              id: entry.slice(0, sep),
              label: entry.slice(sep + 1),
            };
          })
        : [],
    [tabHeadersKey]
  );
  const activeTabId = useTabsStore((s) => s.activeTabId);
  const activePaneId = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab?.activePaneId ?? "";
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
  const activeHost = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? findLeaf(tab.root, tab.activePaneId)?.host : undefined;
  });
  const activePromptState = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab ? (findLeaf(tab.root, tab.activePaneId)?.promptState ?? "prompt") : "prompt";
  });
  const setActiveTab = useTabsStore((s) => s.setActiveTab);
  const createTab = useTabsStore((s) => s.createTab);
  const closeTab = useTabsStore((s) => s.closeTab);
  const switchPaneShell = useTabsStore((s) => s.switchPaneShell);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [shellMenu, setShellMenu] = useState<{
    mode: "switch" | "new-tab";
    tabId: string;
    paneId: string;
    currentShellId: string;
    position: ShellMenuPosition;
  } | null>(null);

  const isMac = os === "macos";
  const isWindows = os === "windows";
  const solidSurface = !vibrancy || opacity >= 0.999;

  useEffect(() => {
    if (!isTauri()) return;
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

  const fullCwd = activeCwd;
  const cwdLabel = formatShortCwd(fullCwd);
  const dirShortcutLabel = isMac ? "⌘P" : "Ctrl+Shift+P";

  const openShellMenuForTab = (tabId: string, rect: DOMRect) => {
    const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
    const leaf = tab ? findLeaf(tab.root, tab.activePaneId) : null;
    if (!tab || !leaf) return;
    onCloseDirDropdown();
    setShellMenu({
      mode: "switch",
      tabId: tab.id,
      paneId: leaf.paneId,
      currentShellId: leaf.shellId,
      position: { left: rect.left, top: rect.bottom + 4 },
    });
  };

  const openNewTabPicker = (rect: DOMRect) => {
    onCloseDirDropdown();
    setShellMenu({
      mode: "new-tab",
      tabId: activeTabId,
      paneId: activePaneId,
      currentShellId: activeShellId,
      position: { left: rect.left, top: rect.bottom + 4 },
    });
  };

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
      data-termi-cwd-pill
      onClick={() => {
        setShellMenu(null);
        onToggleDirDropdown();
      }}
      aria-expanded={dirDropdownOpen}
      aria-haspopup="dialog"
      aria-label={`Current directory: ${fullCwd}. Open directory switcher (${dirShortcutLabel})`}
      title={`${fullCwd} (${dirShortcutLabel})`}
      className="termi-no-drag flex h-6 max-w-[156px] shrink-0 items-center gap-1.5 rounded-[7px] border px-2 text-[11.5px] leading-none tracking-[-0.01em] text-[var(--termi-text)] transition-colors duration-150 hover:border-[var(--termi-border-strong)] hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] lg:max-w-[232px]"
      style={{
        fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
        backgroundColor: dirDropdownOpen
          ? "var(--termi-tab-active)"
          : "var(--termi-pill-bg)",
        borderColor: dirDropdownOpen
          ? "var(--termi-border-strong)"
          : "var(--termi-border)",
      }}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className="shrink-0 opacity-65"
      >
        <path
          d="M2.25 4.25C2.25 3.69772 2.69772 3.25 3.25 3.25H6.2L7.5 4.75H12.75C13.3023 4.75 13.75 5.19772 13.75 5.75V11.75C13.75 12.3023 13.3023 12.75 12.75 12.75H3.25C2.69772 12.75 2.25 12.3023 2.25 11.75V4.25Z"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinejoin="round"
        />
      </svg>
      <span className="truncate leading-none [transform:translateY(0.5px)]">{cwdLabel}</span>
      {activeIsRemote && (
        <span
          title={activeHost ? `Remote host: ${activeHost}` : "Remote session"}
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-55"
        />
      )}
    </button>
  );

  const gitPill = activePaneId ? (
    <GitPill
      paneId={activePaneId}
      cwd={fullCwd}
      isRemote={activeIsRemote}
      promptState={activePromptState}
      fontFamily={fontFamily}
      onGitRepoChange={onGitRepoChange}
    />
  ) : null;

  const sidebarToggleButton =
    sidebarMode === "toggle" ? (
      <button
        type="button"
        data-termi-sidebar-toggle
        onClick={onToggleSidebar}
        aria-label="Toggle sidebar"
        aria-expanded={sidebarOpen}
        title={`Toggle sidebar (${isMac ? "⌘⇧E" : "Ctrl+Shift+E"})`}
        className="termi-no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--termi-text-muted)] transition-colors duration-150 hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
        style={
          sidebarOpen
            ? {
                backgroundColor: "var(--termi-tab-active)",
                color: "var(--termi-text)",
              }
            : undefined
        }
      >
        <IconSidebar size={15} />
      </button>
    ) : null;

  const targetShellLabel =
    targetShell === "auto"
      ? activeShellId && activeShellId !== "auto"
        ? activeShellId
        : os === "windows"
          ? "pwsh"
          : "zsh"
      : targetShell;
  const unsupportedTarget =
    dialectEnabled &&
    !["zsh", "pwsh", "powershell"].includes(targetShellLabel.toLowerCase());
  const isDialectPaused = Boolean(dialectPaused) || unsupportedTarget;
  const dialectLabel = `${shortDialect(inputDialect)} → ${shortDialect(targetShellLabel)}`;

  const handleToggleDialect = () => {
    void setDialectMode(!dialectEnabled, inputDialect, targetShell).catch(
      (err) => {
        onNotice(
          err instanceof Error ? err.message : "Failed to toggle dialect"
        );
      }
    );
  };

  const dialectBadge = (
    <button
      type="button"
      onClick={handleToggleDialect}
      aria-pressed={dialectEnabled}
      title={
        isDialectPaused
          ? dialectPaused || `Dialect translation paused for ${targetShellLabel}`
          : dialectEnabled
            ? `Dialect translator on (${dialectLabel}). Click to turn off.`
            : `Dialect translator off (${dialectLabel}). Click to turn on.`
      }
      className="termi-no-drag flex h-6 shrink-0 items-center rounded-[7px] border px-2 text-[11px] leading-none tracking-[-0.01em] transition-colors duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
      style={{
        fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
        backgroundColor: !dialectEnabled
          ? "transparent"
          : isDialectPaused
            ? "var(--termi-amber-bg)"
            : "var(--termi-tab-active)",
        borderColor: !dialectEnabled
          ? "var(--termi-border)"
          : isDialectPaused
            ? "var(--termi-amber-border)"
            : "var(--termi-border-strong)",
        color: !dialectEnabled
          ? "var(--termi-text-muted)"
          : isDialectPaused
            ? "var(--termi-amber-text)"
            : "var(--termi-text)",
        opacity: dialectEnabled ? 1 : 0.72,
      }}
    >
      <span className="whitespace-nowrap leading-none [transform:translateY(0.5px)]">
        {dialectLabel}
      </span>
    </button>
  );

  const settingsButton = (
    <button
      type="button"
      onClick={onOpenSettings}
      aria-label="Open settings"
      title={`Settings (${isMac ? "⌘," : "Ctrl+,"})`}
      className="termi-no-drag flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--termi-text-muted)] transition-colors duration-150 hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.25" />
        <path
          d="M8 2.2V3.6M8 12.4V13.8M2.2 8H3.6M12.4 8H13.8M3.9 3.9L4.9 4.9M11.1 11.1L12.1 12.1M12.1 3.9L11.1 4.9M4.9 11.1L3.9 12.1"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
        />
      </svg>
    </button>
  );

  const newTabButton = (
    <button
      type="button"
      aria-label="New tab"
      title="New tab (Shift-click for active directory or shell picker)"
      onClick={(e) => {
        if (e.shiftKey) {
          openNewTabPicker(e.currentTarget.getBoundingClientRect());
          return;
        }
        setShellMenu(null);
        createTab();
      }}
      className="termi-no-drag flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--termi-text-muted)] transition-colors duration-150 hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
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
    <>
    <header
      data-tauri-drag-region
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget) handleToggleMaximize();
      }}
      className="relative isolate flex h-[38px] shrink-0 select-none items-center gap-2 border-b border-[var(--termi-border)] px-2.5 text-[12px]"
      style={{
        contain: "layout style paint",
        backgroundColor: solidSurface
          ? "var(--termi-chrome-solid)"
          : "var(--termi-chrome-bg)",
        backgroundImage: solidSurface ? "none" : "var(--termi-topbar-glow)",
        backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
        WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
        boxShadow: solidSurface ? "none" : "var(--termi-glass-highlight)",
        paddingLeft: isMac ? (isFullscreen ? 12 : 78) : 10,
        paddingRight: isWindows ? 0 : 10,
      }}
    >
      {/* Sidebar toggle: cleanly after macOS traffic-light inset, leftmost on Windows/Linux. */}
      {sidebarToggleButton}

      {/* Windows: CWD breadcrumb pill, Git pill, dialect badge, and settings sit on the left. */}
      {isWindows && (
        <div className="flex shrink-0 items-center gap-1.5">
          {cwdPill}
          {gitPill}
          {dialectBadge}
          {settingsButton}
        </div>
      )}

      {/* Tabs region */}
      <nav
        aria-label="Terminal tabs"
        data-tauri-drag-region
        className="termi-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
        <div role="tablist" aria-label="Terminal tabs" className="flex min-w-0 items-center gap-1">
          {tabHeaders.map(({ id: tabId, label }, index) => {
            const isActive = tabId === activeTabId;
            return (
              <div
                key={tabId}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => setActiveTab(tabId)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setActiveTab(tabId);
                  openShellMenuForTab(tabId, e.currentTarget.getBoundingClientRect());
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(tabId);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveTab(tabId);
                  } else if (e.key === "ArrowRight") {
                    e.preventDefault();
                    const next = tabHeaders[(index + 1) % tabHeaders.length];
                    setActiveTab(next.id);
                  } else if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    const prev =
                      tabHeaders[
                        (index - 1 + tabHeaders.length) % tabHeaders.length
                      ];
                    setActiveTab(prev.id);
                  } else if (e.key === "Home") {
                    e.preventDefault();
                    setActiveTab(tabHeaders[0].id);
                  } else if (e.key === "End") {
                    e.preventDefault();
                    setActiveTab(tabHeaders[tabHeaders.length - 1].id);
                  }
                }}
                className="termi-no-drag group flex h-[26px] max-w-[184px] min-w-[84px] shrink-0 cursor-default items-center gap-1.5 rounded-[9px] border px-2.5 transition-[background-color,border-color,color,box-shadow] duration-150 hover:bg-[var(--termi-tab-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                style={{
                  backgroundColor: isActive
                    ? "var(--termi-tab-active)"
                    : "transparent",
                  borderColor: isActive
                    ? "var(--termi-tab-active-border)"
                    : "transparent",
                  color: isActive
                    ? "var(--termi-text)"
                    : "var(--termi-text-muted)",
                  boxShadow: isActive
                    ? "inset 0 1px 0 rgba(255,255,255,0.07), 0 1px 2px rgba(0,0,0,0.18)"
                    : "none",
                }}
              >
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium leading-none tracking-[-0.01em] [transform:translateY(0.5px)]">
                  {label}
                </span>
                {isActive && (
                  <button
                    type="button"
                    aria-label={`Switch shell for ${label}`}
                    title="Switch shell (or right-click tab)"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      if (shellMenu?.mode === "switch" && shellMenu.tabId === tabId) {
                        setShellMenu(null);
                      } else {
                        openShellMenuForTab(tabId, rect);
                      }
                    }}
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded opacity-50 transition-opacity duration-150 hover:bg-[var(--termi-pill-hover)] hover:opacity-100 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                  >
                    <svg
                      width="9"
                      height="9"
                      viewBox="0 0 12 12"
                      fill="none"
                      aria-hidden="true"
                    >
                      <path
                        d="M3 4.5L6 7.5L9 4.5"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
                <button
                  type="button"
                  aria-label={`Close ${label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tabId);
                  }}
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded transition-opacity duration-150 hover:bg-[var(--termi-pill-hover)] focus-visible:opacity-100 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] ${
                    isActive
                      ? "opacity-55 hover:opacity-100"
                      : "opacity-0 group-hover:opacity-75 group-focus-within:opacity-75"
                  }`}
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
        </div>

        {newTabButton}
      </nav>

      {/* macOS: dialect badge, Git pill, CWD pill, and settings sit on the right. */}
      {!isWindows && (
        <div className="flex shrink-0 items-center gap-1.5">
          {dialectBadge}
          {gitPill}
          {cwdPill}
          {settingsButton}
        </div>
      )}

      {/* Windows frameless caption controls (138 px width). */}
      {isWindows && (
        <div className="termi-no-drag flex h-full w-[138px] shrink-0 items-center">
          <button
            type="button"
            aria-label="Minimize"
            onClick={handleMinimize}
            className="flex h-full flex-1 items-center justify-center text-[var(--termi-text-muted)] transition-colors hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M1 5H9" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
          <button
            type="button"
            aria-label={isMaximized ? "Restore" : "Maximize"}
            onClick={handleToggleMaximize}
            className="flex h-full flex-1 items-center justify-center text-[var(--termi-text-muted)] transition-colors hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
          >
            {isMaximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <path d="M2.5 2.5V1H9V7.5H7.5" stroke="currentColor" strokeWidth="1" />
                <rect x="1" y="2.5" width="6.5" height="6.5" stroke="currentColor" strokeWidth="1" />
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
            className="flex h-full flex-1 items-center justify-center text-[var(--termi-text-muted)] transition-colors hover:bg-[var(--termi-window-close-hover)] hover:text-[var(--termi-window-close-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M1.5 1.5L8.5 8.5M8.5 1.5L1.5 8.5" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
        </div>
      )}

    </header>

      {/* Fixed popovers render outside contained <header> so paint/layout containment never clips them. */}
      <DirectoryDropdown
        open={dirDropdownOpen}
        onClose={onCloseDirDropdown}
        anchorAlign={isWindows ? "left" : "right"}
        initialCwd={fullCwd}
        ptyId={activePtyId}
        isRemote={activeIsRemote}
        solidSurface={solidSurface}
        fontFamily={fontFamily}
        onNotice={onNotice}
      />

      <ShellSwitcher
        open={shellMenu !== null}
        position={shellMenu?.position ?? { left: 10, top: 42 }}
        mode={shellMenu?.mode ?? "switch"}
        shells={shells}
        currentShellId={shellMenu?.currentShellId}
        activeCwd={fullCwd}
        solidSurface={solidSurface}
        fontFamily={fontFamily}
        onClose={() => setShellMenu(null)}
        onNewTabInCwd={() => {
          createTab({ cwd: fullCwd !== "~" ? fullCwd : undefined });
        }}
        onSelectShell={(shellId, cwd) => {
          if (shellMenu?.mode === "switch") {
            switchPaneShell(shellMenu.tabId, shellMenu.paneId, shellId);
          } else {
            createTab({ shellId, cwd });
          }
        }}
      />
    </>
  );
}
