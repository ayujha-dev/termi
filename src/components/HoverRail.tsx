import { useEffect, useRef, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  detectLaunchers,
  writePty,
  type LauncherInfo,
  type PromptState,
} from "../lib/ipc";
import { useConfigStore } from "../stores/configStore";
import { useTabsStore } from "../stores/tabsStore";

interface HoverRailProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inGitRepo: boolean;
  isRemote: boolean;
  inAltScreen: boolean;
  promptState: PromptState;
  ptyId: string | null;
  onNotice: (message: string) => void;
}

const DWELL_MS = 220;
const EXIT_HYSTERESIS_MS = 260;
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

export function HoverRail({
  open,
  onOpenChange,
  inGitRepo,
  isRemote,
  inAltScreen,
  promptState,
  ptyId,
  onNotice,
}: HoverRailProps) {
  const os = useConfigStore((s) => s.platform.os);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);
  const pinnedCommands = useConfigStore((s) => s.config.pinned_commands);
  const isResizingPane = useTabsStore((s) => s.isResizingPane);

  const [launchers, setLaunchers] = useState<LauncherInfo[]>([]);
  const [handleHovered, setHandleHovered] = useState(false);
  const [confirmingPinId, setConfirmingPinId] = useState<string | null>(null);
  const dwellTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const handleRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);

  const solidSurface = !vibrancy || opacity >= 0.999;
  const toggleShortcut = os === "macos" ? "⌘⇧E" : "Ctrl+Shift+E";

  useEffect(() => {
    void detectLaunchers()
      .then(setLaunchers)
      .catch(() => setLaunchers([]));
  }, []);

  useEffect(() => {
    if (!open) {
      setConfirmingPinId(null);
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        !panelRef.current?.contains(target) &&
        !handleRef.current?.contains(target)
      ) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setConfirmingPinId(null);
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
  }, [open, onOpenChange]);

  useEffect(() => {
    return () => {
      if (dwellTimerRef.current !== null) window.clearTimeout(dwellTimerRef.current);
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
    };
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

  const scheduleClose = () => {
    clearTimers();
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      onOpenChange(false);
    }, EXIT_HYSTERESIS_MS);
  };

  const handleEdgeEnter = (e: React.PointerEvent<HTMLButtonElement>) => {
    // Never flash the rail during text selection, drag, or split-pane resize.
    if (e.buttons !== 0 || isResizingPane) return;
    setHandleHovered(true);
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    if (open) return;
    dwellTimerRef.current = window.setTimeout(() => {
      dwellTimerRef.current = null;
      if (!useTabsStore.getState().isResizingPane) {
        onOpenChange(true);
      }
    }, DWELL_MS);
  };

  const handleEdgeLeave = () => {
    setHandleHovered(false);
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    if (open) {
      scheduleClose();
    }
  };

  const handlePanelEnter = () => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  };

  const handlePanelLeave = (e: React.PointerEvent<HTMLElement>) => {
    if (e.buttons !== 0 || confirmingPinId !== null) return;
    scheduleClose();
  };

  const runCommand = async (cmd: string) => {
    if (isRemote) {
      await writeText(cmd).catch(() => {});
      onNotice("Remote session — copied command");
      onOpenChange(false);
      return;
    }
    if (inAltScreen) {
      await writeText(cmd).catch(() => {});
      onNotice("TUI active — copied command");
      onOpenChange(false);
      return;
    }
    if (promptState === "running") {
      await writeText(cmd).catch(() => {});
      onNotice("Shell busy — copied command");
      onOpenChange(false);
      return;
    }
    if (!ptyId) {
      onNotice("No active terminal session");
      return;
    }
    try {
      await writePty(ptyId, encoder.encode(`${cmd}\r`));
      setConfirmingPinId(null);
      onOpenChange(false);
      window.requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
      });
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "Failed to run command");
    }
  };

  const visibleLaunchers = launchers.filter((l) => {
    if (!l.available) return false;
    if (inGitRepo) return l.context === "git_repo" || l.context === "always";
    return l.context === "non_git" || l.context === "always";
  });

  const visiblePinned = pinnedCommands.filter(
    (p) => p.context === "always" || (p.context === "git_repo" && inGitRepo)
  );

  return (
    <>
      {/* Clickable vertically centered 3 px pill handle, offset past the 8 px scrollbar gutter. */}
      <button
        ref={handleRef}
        type="button"
        aria-expanded={open}
        aria-label="Toggle context rail"
        title={`Context rail (${toggleShortcut})`}
        onPointerEnter={handleEdgeEnter}
        onPointerLeave={handleEdgeLeave}
        onClick={() => {
          clearTimers();
          onOpenChange(!open);
        }}
        className="termi-no-drag fixed top-1/2 right-[9px] z-40 flex h-24 w-3 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
      >
        <span
          aria-hidden="true"
          className={`h-10 w-[3px] rounded-full transition-[background-color,opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] ${
            open || handleHovered ? "scale-y-110 opacity-100" : "opacity-55"
          }`}
          style={{
            backgroundColor:
              open || handleHovered
                ? "var(--termi-divider-hover)"
                : "var(--termi-border-strong)",
          }}
        />
      </button>

      {/* Zero-reflow fixed overlay anchored alongside the handle to avoid diagonal dead-zones. */}
      <aside
        ref={panelRef}
        aria-label="Context rail"
        aria-hidden={!open}
        onPointerEnter={handlePanelEnter}
        onPointerLeave={handlePanelLeave}
        className={`termi-no-drag fixed top-1/2 right-[22px] z-40 flex w-[228px] max-w-[calc(100vw-36px)] -translate-y-1/2 flex-col gap-3 rounded-md border border-[var(--termi-border-strong)] p-2.5 text-[12px] text-[var(--termi-text)] transition-[opacity,transform] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] ${
          open
            ? "pointer-events-auto translate-x-0 opacity-100"
            : "pointer-events-none translate-x-2 opacity-0"
        }`}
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
        <div className="flex items-center justify-between gap-2 border-b border-[var(--termi-border)] pb-2">
          <span className="text-[11.5px] font-medium">Rail</span>
          <span
            className="rounded border border-[var(--termi-border)] bg-[var(--termi-kbd-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text-muted)]"
            style={{
              fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
            }}
          >
            {toggleShortcut}
          </span>
        </div>

        {/* Pinned slot for AI Session Summarizer (wired in Milestone 4). */}
        <section aria-label="Session summary">
          <div className="rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] p-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium">Session summary</span>
              <span className="text-[10.5px] text-[var(--termi-text-muted)]">
                M4
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-[1.35] text-[var(--termi-text-muted)]">
              3-bullet local digest arrives in Milestone 4.
            </p>
          </div>
        </section>

        {/* Context-aware launchers. */}
        <section aria-label="Launchers" className="flex flex-col gap-0.5">
          <div className="px-1.5 pb-1 text-[11px] text-[var(--termi-text-muted)]">
            {inGitRepo ? "Open in" : "Quick start"}
          </div>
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
                  tabIndex={open ? 0 : -1}
                  onClick={() => void runCommand(cmd)}
                  className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 text-left text-[11.5px] transition-colors duration-100 hover:bg-[var(--termi-tab-hover)] focus-visible:bg-[var(--termi-tab-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                >
                  <span className="truncate">{launcher.label}</span>
                  <span
                    className="shrink-0 truncate text-[10.5px] text-[var(--termi-text-muted)]"
                    style={{
                      fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
                    }}
                  >
                    {cmd}
                  </span>
                </button>
              );
            })
          )}
        </section>

        {/* User-pinned commands from config.toml. */}
        {visiblePinned.length > 0 && (
          <section
            aria-label="Pinned commands"
            className="flex flex-col gap-0.5 border-t border-[var(--termi-border)] pt-2"
          >
            <div className="px-1.5 pb-1 text-[11px] text-[var(--termi-text-muted)]">
              Pinned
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
                      tabIndex={open ? 0 : -1}
                      onClick={() => void runCommand(pin.command)}
                      className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--termi-amber-text)] hover:bg-[var(--termi-amber-bg-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-amber-border)]"
                    >
                      Run
                    </button>
                    <button
                      type="button"
                      tabIndex={open ? 0 : -1}
                      onClick={() => setConfirmingPinId(null)}
                      className="rounded px-1 py-0.5 text-[10.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
                    >
                      No
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  key={pin.id}
                  type="button"
                  tabIndex={open ? 0 : -1}
                  onClick={() => {
                    if (pin.confirm) {
                      setConfirmingPinId(pin.id);
                    } else {
                      void runCommand(pin.command);
                    }
                  }}
                  className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 text-left text-[11.5px] transition-colors duration-100 hover:bg-[var(--termi-tab-hover)] focus-visible:bg-[var(--termi-tab-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                >
                  <span className="truncate">{pin.label}</span>
                  <span
                    className="max-w-[100px] shrink-0 truncate text-[10.5px] text-[var(--termi-text-muted)]"
                    style={{
                      fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
                    }}
                  >
                    {pin.command}
                  </span>
                </button>
              );
            })}
          </section>
        )}
      </aside>
    </>
  );
}
