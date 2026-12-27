import { useEffect, useRef, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  detectLaunchers,
  writePty,
  type LauncherInfo,
  type PinnedCommand,
  type PromptState,
} from "../lib/ipc";
import { useConfigStore } from "../stores/configStore";
import { useGitStore } from "../stores/gitStore";
import { useOrbStore } from "../stores/orbStore";
import { useTabsStore } from "../stores/tabsStore";
import {
  IconGitBranch,
  IconPlus,
  IconSettings,
  IconSparkles,
  IconSummary,
  IconTerminal,
} from "./icons";

interface SidebarProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inGitRepo: boolean;
  isRemote: boolean;
  inAltScreen: boolean;
  promptState: PromptState;
  paneId: string | null;
  cwd: string;
  ptyId: string | null;
  onOpenSettings: () => void;
  onNotice: (message: string) => void;
}

const DWELL_MS = 220;
const EXIT_HYSTERESIS_MS = 180;
const encoder = new TextEncoder();

function quoteArgIfNeeded(arg: string): string {
  if (!/[\s"'\\]/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function buildLauncherCommand(launcher: LauncherInfo): string {
  const exe =
    launcher.id === "git_init"
      ? "git"
      : launcher.executable.split(/[\\/]/).pop() ?? launcher.executable;
  return [quoteArgIfNeeded(exe), ...launcher.args.map(quoteArgIfNeeded)].join(" ");
}

export function Sidebar({
  open,
  onOpenChange,
  inGitRepo,
  isRemote,
  inAltScreen,
  promptState,
  paneId,
  cwd,
  ptyId,
  onOpenSettings,
  onNotice,
}: SidebarProps) {
  const os = useConfigStore((s) => s.platform.os);
  const mode = useConfigStore((s) => s.config.sidebar.mode);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);
  const pinnedCommands = useConfigStore((s) => s.config.pinned_commands);
  const isResizingPane = useTabsStore((s) => s.isResizingPane);

  const orbOpen = useOrbStore((s) => s.popoverOpen);
  const orbMode = useOrbStore((s) => s.mode);
  const setOrbMode = useOrbStore((s) => s.setMode);
  const openOrbPopover = useOrbStore((s) => s.openPopover);
  const startSummary = useOrbStore((s) => s.startSummary);
  const refreshGitStatus = useGitStore((s) => s.refreshStatus);

  const [launchers, setLaunchers] = useState<LauncherInfo[]>([]);
  const [flyout, setFlyout] = useState<"launchers" | "pinned" | null>(null);
  const [confirmingPinId, setConfirmingPinId] = useState<string | null>(null);
  const [edgeHovered, setEdgeHovered] = useState(false);

  const railRef = useRef<HTMLElement | null>(null);
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const dwellTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);

  const solidSurface = !vibrancy || opacity >= 0.999;
  const isPinned = mode === "pinned";
  const isHover = mode === "hover";
  const isToggle = mode === "toggle";
  const isVisible = isPinned || open;
  const toggleShortcut = os === "macos" ? "⌘⇧E" : "Ctrl+Shift+E";

  useEffect(() => {
    void detectLaunchers()
      .then(setLaunchers)
      .catch(() => setLaunchers([]));
  }, []);

  const clearTimers = () => {
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => clearTimers();
  }, []);

  useEffect(() => {
    if (!isVisible) {
      setFlyout(null);
      setConfirmingPinId(null);
    } else {
      setEdgeHovered(false);
    }
  }, [isVisible]);

  // Escape & outside-click close flyout first, then overlay rail.
  useEffect(() => {
    if (!isVisible && !flyout) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      const inRail = railRef.current?.contains(target);
      const inFlyout = flyoutRef.current?.contains(target);
      if (inRail || inFlyout) return;

      if (flyout) {
        setFlyout(null);
        setConfirmingPinId(null);
        return;
      }
      if (!isPinned && open) {
        // Ignore TopBar toggle button clicks so toggle doesn't immediately reopen/reclose.
        if (target instanceof Element && target.closest("[data-termi-sidebar-toggle]")) {
          return;
        }
        onOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirmingPinId) {
        e.preventDefault();
        setConfirmingPinId(null);
      } else if (flyout) {
        e.preventDefault();
        setFlyout(null);
      } else if (!isPinned && open) {
        e.preventDefault();
        onOpenChange(false);
        window.requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
        });
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isVisible, flyout, isPinned, open, confirmingPinId, onOpenChange]);

  const scheduleClose = () => {
    if (!isHover || flyout || confirmingPinId) return;
    clearTimers();
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      onOpenChange(false);
    }, EXIT_HYSTERESIS_MS);
  };

  const handleEdgeEnter = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isHover && e.pointerType === "mouse") {
      setEdgeHovered(true);
    }
    if (!isHover || e.pointerType !== "mouse" || e.buttons !== 0 || isResizingPane) {
      return;
    }
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    if (open || dwellTimerRef.current !== null) return;
    dwellTimerRef.current = window.setTimeout(() => {
      dwellTimerRef.current = null;
      if (!useTabsStore.getState().isResizingPane) {
        onOpenChange(true);
      }
    }, DWELL_MS);
  };

  const handleEdgeLeave = () => {
    if (!isHover) return;
    setEdgeHovered(false);
    if (open) {
      scheduleClose();
    } else if (dwellTimerRef.current !== null) {
      // Keep dwell timer alive only if moving directly into the rail.
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  };

  const handleRailEnter = () => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  };

  const handleRailLeave = (e: React.PointerEvent<HTMLElement>) => {
    if (!isHover || e.buttons !== 0 || flyout || confirmingPinId) return;
    scheduleClose();
  };

  const runCommand = async (cmd: string, opts?: { refreshGit?: boolean }) => {
    if (isRemote) {
      await writeText(cmd).catch(() => {});
      onNotice("Remote session — copied command");
      setFlyout(null);
      if (!isPinned) onOpenChange(false);
      return;
    }
    if (inAltScreen) {
      await writeText(cmd).catch(() => {});
      onNotice("TUI active — copied command");
      setFlyout(null);
      if (!isPinned) onOpenChange(false);
      return;
    }
    if (promptState === "running") {
      await writeText(cmd).catch(() => {});
      onNotice("Shell busy — copied command");
      setFlyout(null);
      if (!isPinned) onOpenChange(false);
      return;
    }
    if (!ptyId) {
      onNotice("No active terminal session");
      return;
    }
    try {
      await writePty(ptyId, encoder.encode(`${cmd}\r`));
      setConfirmingPinId(null);
      setFlyout(null);
      if (!isPinned) onOpenChange(false);
      if (opts?.refreshGit && paneId && cwd && cwd !== "~") {
        window.setTimeout(() => {
          void refreshGitStatus(paneId, cwd);
        }, 450);
      }
      window.requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
      });
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "Failed to run command");
    }
  };

  const visibleLaunchers = launchers.filter((l) => {
    if (!l.available) return false;
    if (l.id === "git_init") return false; // Rendered explicitly outside repos below.
    if (inGitRepo) return l.context === "git_repo" || l.context === "always";
    return l.context === "non_git" || l.context === "always";
  });

  const visiblePinned: PinnedCommand[] = pinnedCommands.filter(
    (p) => p.context === "always" || (p.context === "git_repo" && inGitRepo)
  );

  const railBg = solidSurface
    ? "var(--termi-chrome-solid)"
    : isPinned
      ? "var(--termi-chrome-bg)"
      : "var(--termi-overlay-bg)";

  const itemCls =
    "flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-[var(--termi-text-muted)] transition-colors duration-150 hover:bg-[var(--termi-pill-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--termi-text-muted)]";

  const canWritePty = !isRemote && !inAltScreen && promptState !== "running";

  return (
    <>
      {/* Left 8px hover-intent edge strip + ambient collapsed hint pill (hover mode only). */}
      {isHover && (
        <div
          aria-hidden="true"
          onPointerEnter={handleEdgeEnter}
          onPointerLeave={handleEdgeLeave}
          className="termi-no-drag fixed top-[38px] bottom-0 left-0 z-30 flex w-2 items-center"
          style={{
            pointerEvents: open ? "none" : "auto",
          }}
        >
          <span
            className="termi-sidebar-hint"
            data-visible={!open ? "true" : "false"}
            data-hot={!open && edgeHovered ? "true" : "false"}
            data-dim={!open && inAltScreen ? "true" : "false"}
          />
        </div>
      )}

      <aside
        ref={railRef}
        aria-label="Sidebar"
        aria-hidden={!isVisible}
        onPointerEnter={handleRailEnter}
        onPointerLeave={handleRailLeave}
        className={
          isPinned
            ? "termi-no-drag relative z-20 flex h-full w-12 shrink-0 flex-col items-center justify-between border-r border-[var(--termi-border)] py-2"
            : `termi-no-drag fixed top-[38px] bottom-0 left-0 z-30 flex w-12 flex-col items-center justify-between border-r border-[var(--termi-border)] py-2 transition-[transform,opacity,visibility] duration-[200ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                isVisible
                  ? "pointer-events-auto visible translate-x-0 opacity-100"
                  : "pointer-events-none invisible -translate-x-full opacity-0"
              }`
        }
        style={{
          contain: isPinned ? "strict" : "layout style",
          backgroundColor: railBg,
          backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
          backdropFilter:
            solidSurface || !isVisible ? "none" : "var(--termi-glass-blur)",
          WebkitBackdropFilter:
            solidSurface || !isVisible ? "none" : "var(--termi-glass-blur)",
          boxShadow:
            isPinned
              ? solidSurface
                ? "none"
                : "var(--termi-glass-highlight)"
              : isVisible
                ? "var(--termi-popover-shadow)"
                : "none",
        }}
      >
        {/* Top group: AI Orb trigger, Git Orb trigger, Summarize session */}
        <div className="flex flex-col items-center gap-1">
          <button
            type="button"
            tabIndex={isVisible ? 0 : -1}
            aria-label="Open AI assistant"
            title="AI assistant (⌘⇧O / Ctrl+Shift+O)"
            onClick={() => {
              setFlyout(null);
              setOrbMode("active");
              openOrbPopover({ focusInput: true });
            }}
            className={itemCls}
            style={
              orbOpen && orbMode === "active"
                ? {
                    backgroundColor: "var(--termi-amber-bg)",
                    color: "var(--termi-amber-text)",
                  }
                : undefined
            }
          >
            <IconSparkles size={19} />
          </button>

          <button
            type="button"
            tabIndex={isVisible ? 0 : -1}
            aria-label="Open Git panel"
            aria-disabled={!inGitRepo}
            title={inGitRepo ? "Git panel" : "Not a git repository"}
            onClick={() => {
              if (!inGitRepo) return;
              setFlyout(null);
              setOrbMode("dormant");
              openOrbPopover();
            }}
            className={`${itemCls} ${!inGitRepo ? "opacity-40 cursor-not-allowed" : ""}`}
            style={
              orbOpen && orbMode === "dormant"
                ? {
                    backgroundColor: "var(--termi-pill-hover)",
                    color: "var(--termi-text)",
                  }
                : undefined
            }
          >
            <IconGitBranch size={19} />
          </button>

          <button
            type="button"
            tabIndex={isVisible ? 0 : -1}
            aria-label="Summarize session"
            title="Summarize session"
            disabled={!paneId || !ptyId}
            onClick={() => {
              if (!paneId) return;
              setFlyout(null);
              setOrbMode("active");
              openOrbPopover();
              void startSummary(paneId);
            }}
            className={itemCls}
          >
            <IconSummary size={19} />
          </button>
        </div>

        {/* Middle group: context-aware launchers + explicit git init outside repos */}
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 overflow-y-auto py-2 termi-no-scrollbar">
          <div className="my-1 h-px w-5 shrink-0 bg-[var(--termi-border)]" aria-hidden="true" />
          <button
            type="button"
            tabIndex={isVisible ? 0 : -1}
            aria-label="Launchers"
            aria-expanded={flyout === "launchers"}
            title={inGitRepo ? "Open in…" : "Quick start"}
            onClick={() =>
              setFlyout((cur) => (cur === "launchers" ? null : "launchers"))
            }
            className={itemCls}
            style={
              flyout === "launchers"
                ? {
                    backgroundColor: "var(--termi-tab-active)",
                    color: "var(--termi-text)",
                  }
                : undefined
            }
          >
            <IconTerminal size={19} />
          </button>

          {!inGitRepo && (
            <button
              type="button"
              tabIndex={isVisible ? 0 : -1}
              aria-label="Initialize git repository"
              title={
                canWritePty
                  ? "Initialize repository (git init)"
                  : "Copy git init (terminal unavailable)"
              }
              onClick={() => void runCommand("git init", { refreshGit: true })}
              className={itemCls}
            >
              <IconPlus size={19} />
            </button>
          )}
        </div>

        {/* Bottom group: pinned commands + Settings */}
        <div className="flex flex-col items-center gap-1">
          {visiblePinned.length > 0 && (
            <button
              type="button"
              tabIndex={isVisible ? 0 : -1}
              aria-label="Pinned commands"
              aria-expanded={flyout === "pinned"}
              title="Pinned commands"
              onClick={() =>
                setFlyout((cur) => (cur === "pinned" ? null : "pinned"))
              }
              className={itemCls}
              style={
                flyout === "pinned"
                  ? {
                      backgroundColor: "var(--termi-tab-active)",
                      color: "var(--termi-text)",
                    }
                  : undefined
              }
            >
              <span
                className="text-[12px] font-medium tabular-nums"
                style={{ fontFamily: "var(--termi-font-mono)" }}
              >
                {visiblePinned.length}
              </span>
            </button>
          )}

          <button
            type="button"
            tabIndex={isVisible ? 0 : -1}
            aria-label="Open settings"
            title={`Settings (${os === "macos" ? "⌘," : "Ctrl+,"})`}
            onClick={() => {
              setFlyout(null);
              if (!isPinned) onOpenChange(false);
              onOpenSettings();
            }}
            className={itemCls}
          >
            <IconSettings size={19} />
          </button>
        </div>
      </aside>

      {/* Zero-reflow adjacent flyout for Launchers / Pinned commands */}
      {isVisible && flyout && (
        <div
          ref={flyoutRef}
          role="dialog"
          aria-label={flyout === "launchers" ? "Launchers" : "Pinned commands"}
          onPointerEnter={handleRailEnter}
          onPointerLeave={handleRailLeave}
          className="termi-popover-in termi-no-drag fixed top-[48px] left-[56px] z-40 max-h-[calc(100vh-72px)] w-[240px] overflow-y-auto rounded-[10px] border border-[var(--termi-border-strong)] p-2 text-[12px] text-[var(--termi-text)]"
          style={
            {
              "--termi-popover-origin": "top left",
              backgroundColor: solidSurface
                ? "var(--termi-chrome-solid)"
                : "var(--termi-overlay-bg)",
              backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
              backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
              WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
              boxShadow: "var(--termi-popover-shadow)",
            } as React.CSSProperties
          }
        >
          {flyout === "launchers" ? (
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center justify-between px-1.5 pb-1 text-[11px] text-[var(--termi-text-muted)]">
                <span>{inGitRepo ? "Open in" : "Quick start"}</span>
                {isToggle && (
                  <span style={{ fontFamily: "var(--termi-font-mono)" }}>
                    {toggleShortcut}
                  </span>
                )}
              </div>
              {!inGitRepo && (
                <button
                  type="button"
                  onClick={() => void runCommand("git init", { refreshGit: true })}
                  className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 text-left text-[11.5px] transition-colors hover:bg-[var(--termi-tab-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                >
                  <span className="truncate">Initialize repository</span>
                  <span
                    className="shrink-0 text-[10.5px] text-[var(--termi-text-muted)]"
                    style={{ fontFamily: "var(--termi-font-mono)" }}
                  >
                    git init
                  </span>
                </button>
              )}
              {visibleLaunchers.length === 0 ? (
                <p className="px-1.5 py-1 text-[11px] text-[var(--termi-text-muted)]">
                  No detected launchers on PATH.
                </p>
              ) : (
                visibleLaunchers.map((launcher) => {
                  const cmd = buildLauncherCommand(launcher);
                  return (
                    <button
                      key={launcher.id}
                      type="button"
                      onClick={() => void runCommand(cmd)}
                      className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 text-left text-[11.5px] transition-colors hover:bg-[var(--termi-tab-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                    >
                      <span className="truncate">{launcher.label}</span>
                      <span
                        className="shrink-0 truncate text-[10.5px] text-[var(--termi-text-muted)]"
                        style={{ fontFamily: `"${fontFamily}", var(--termi-font-mono)` }}
                      >
                        {cmd}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              <div className="px-1.5 pb-1 text-[11px] text-[var(--termi-text-muted)]">
                Pinned commands
              </div>
              {visiblePinned.map((pin) => {
                const isConfirming = confirmingPinId === pin.id;
                return isConfirming ? (
                  <div
                    key={pin.id}
                    className="flex h-7 items-center justify-between gap-1.5 rounded-md border border-[var(--termi-amber-border)] bg-[var(--termi-amber-bg)] px-2 text-[11px]"
                  >
                    <span className="truncate text-[var(--termi-amber-text)]">
                      Run {pin.label}?
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void runCommand(pin.command)}
                        className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--termi-amber-text)] hover:bg-[var(--termi-amber-bg-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-amber-border)]"
                      >
                        Run
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingPinId(null)}
                        className="rounded px-1 py-0.5 text-[10.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                      >
                        No
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    key={pin.id}
                    type="button"
                    onClick={() => {
                      if (pin.confirm) {
                        setConfirmingPinId(pin.id);
                      } else {
                        void runCommand(pin.command);
                      }
                    }}
                    title={pin.command}
                    className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 text-left text-[11.5px] transition-colors hover:bg-[var(--termi-tab-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                  >
                    <span className="truncate">{pin.label}</span>
                    <span
                      className="max-w-[96px] shrink-0 truncate text-[10.5px] text-[var(--termi-text-muted)]"
                      style={{ fontFamily: `"${fontFamily}", var(--termi-font-mono)` }}
                    >
                      {pin.command}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}
