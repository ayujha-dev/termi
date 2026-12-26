import { useCallback, useEffect, useRef, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  cancelSummary,
  detectLaunchers,
  summarizeSession,
  writePty,
  type LauncherInfo,
  type PromptState,
  type SummaryBlock,
} from "../lib/ipc";
import { slicePaneBlocks } from "../lib/oscParser";
import { useConfigStore } from "../stores/configStore";
import { useTabsStore } from "../stores/tabsStore";

interface HoverRailProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inGitRepo: boolean;
  isRemote: boolean;
  inAltScreen: boolean;
  promptState: PromptState;
  paneId: string | null;
  ptyId: string | null;
  summaryTriggerNonce?: number;
  onNotice: (message: string) => void;
}

function isLocalAiUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function isPlaintextRemoteUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return parsed.protocol === "http:" && !isLocalAiUrl(baseUrl);
  } catch {
    return false;
  }
}

function estimateBlockBytes(blocks: SummaryBlock[]): number {
  const enc = new TextEncoder();
  return blocks.reduce(
    (sum, b) =>
      sum +
      enc.encode(b.output).byteLength +
      (b.command ? enc.encode(b.command).byteLength : 0),
    0
  );
}

/** Safe inline bold parser without raw HTML injection. */
function renderInlineBold(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
      <strong key={i} className="font-medium text-[var(--termi-text)]">
        {part.slice(2, -2)}
      </strong>
    ) : (
      <span key={i}>{part}</span>
    )
  );
}

function renderSafeSummary(text: string): React.ReactNode {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const bullets = lines.filter((l) => /^[-*•]\s+/.test(l));
  if (bullets.length > 0) {
    return (
      <ul className="mt-1.5 flex flex-col gap-1 pl-3 text-[11px] leading-[1.4] text-[var(--termi-text-muted)]">
        {bullets.map((line, idx) => (
          <li key={idx} className="list-disc">
            {renderInlineBold(line.replace(/^[-*•]\s+/, ""))}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <p className="mt-1.5 whitespace-pre-wrap text-[11px] leading-[1.4] text-[var(--termi-text-muted)]">
      {renderInlineBold(lines.join("\n"))}
    </p>
  );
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
  paneId,
  ptyId,
  summaryTriggerNonce = 0,
  onNotice,
}: HoverRailProps) {
  const os = useConfigStore((s) => s.platform.os);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);
  const pinnedCommands = useConfigStore((s) => s.config.pinned_commands);
  const aiCfg = useConfigStore((s) => s.config.ai);
  const isResizingPane = useTabsStore((s) => s.isResizingPane);

  const [launchers, setLaunchers] = useState<LauncherInfo[]>([]);
  const [handleHovered, setHandleHovered] = useState(false);
  const [confirmingPinId, setConfirmingPinId] = useState<string | null>(null);
  const [summaryStatus, setSummaryStatus] = useState<
    "idle" | "streaming" | "done" | "error"
  >("idle");
  const [summaryText, setSummaryText] = useState("");
  const [summaryMeta, setSummaryMeta] = useState<{
    inputBytes: number;
    redactedCount: number;
    blocksUsed?: number;
  } | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [pendingEgressBlocks, setPendingEgressBlocks] = useState<
    SummaryBlock[] | null
  >(null);
  const [egressAckedUrl, setEgressAckedUrl] = useState<string | null>(null);
  const activeSummaryIdRef = useRef<string | null>(null);
  const lastTriggerRef = useRef(0);
  const dwellTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const handleRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);

  const solidSurface = !vibrancy || opacity >= 0.999;
  const toggleShortcut = os === "macos" ? "⌘⇧E" : "Ctrl+Shift+E";
  const aiIsLocal = isLocalAiUrl(aiCfg.base_url);
  const aiIsPlaintextRemote = isPlaintextRemoteUrl(aiCfg.base_url);

  const executeSummary = useCallback(
    async (blocks: SummaryBlock[]) => {
      if (!ptyId) {
        onNotice("No active terminal session");
        return;
      }
      if (activeSummaryIdRef.current) {
        void cancelSummary(activeSummaryIdRef.current).catch(() => {});
      }
      const summaryId = `sum-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      activeSummaryIdRef.current = summaryId;
      setPendingEgressBlocks(null);
      setSummaryStatus("streaming");
      setSummaryText("");
      setSummaryError(null);
      setSummaryMeta({
        inputBytes: estimateBlockBytes(blocks),
        redactedCount: 0,
      });

      try {
        await summarizeSession({
          summaryId,
          ptyId,
          blocks,
          onEvent: (ev) => {
            if (activeSummaryIdRef.current !== summaryId) return;
            if (ev.type === "started") {
              setSummaryMeta({
                inputBytes: ev.inputBytes,
                redactedCount: ev.redactedCount,
              });
            } else if (ev.type === "delta") {
              setSummaryText((prev) => prev + ev.text);
            } else if (ev.type === "done") {
              setSummaryStatus("done");
              setSummaryMeta({
                inputBytes: ev.inputBytes,
                redactedCount: ev.redactedCount,
                blocksUsed: ev.blocksUsed,
              });
              activeSummaryIdRef.current = null;
            } else if (ev.type === "error") {
              setSummaryStatus("error");
              setSummaryError(ev.message);
              activeSummaryIdRef.current = null;
            }
          },
        });
      } catch (err) {
        if (activeSummaryIdRef.current !== summaryId) return;
        setSummaryStatus("error");
        setSummaryError(
          typeof err === "object" && err && "message" in err
            ? String((err as { message: unknown }).message)
            : err instanceof Error
              ? err.message
              : "Failed to summarize session"
        );
        activeSummaryIdRef.current = null;
      }
    },
    [ptyId, onNotice]
  );

  const requestSummary = useCallback(() => {
    const blocks = slicePaneBlocks(
      paneId,
      aiCfg.max_osc_blocks,
      aiCfg.max_input_bytes
    );
    if (blocks.length === 0) {
      setSummaryStatus("error");
      setSummaryError("No terminal output captured yet.");
      return;
    }
    if (!aiIsLocal && egressAckedUrl !== aiCfg.base_url) {
      setPendingEgressBlocks(blocks);
      setSummaryError(null);
      return;
    }
    void executeSummary(blocks);
  }, [paneId, aiCfg.max_osc_blocks, aiCfg.max_input_bytes, aiCfg.base_url, aiIsLocal, egressAckedUrl, executeSummary]);

  const handleCancelSummary = () => {
    const id = activeSummaryIdRef.current;
    activeSummaryIdRef.current = null;
    if (id) void cancelSummary(id).catch(() => {});
    setSummaryStatus(summaryText ? "done" : "idle");
  };

  useEffect(() => {
    if (summaryTriggerNonce > lastTriggerRef.current) {
      lastTriggerRef.current = summaryTriggerNonce;
      onOpenChange(true);
      requestSummary();
    }
  }, [summaryTriggerNonce, onOpenChange, requestSummary]);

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
    if (
      e.buttons !== 0 ||
      confirmingPinId !== null ||
      pendingEgressBlocks !== null ||
      summaryStatus === "streaming"
    ) {
      return;
    }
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
        className="termi-no-drag fixed top-1/2 right-[9px] z-40 flex h-24 w-3 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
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

        {/* AI Session Summarizer (explicit trigger, streamed 3-bullet digest). */}
        <section aria-label="Session summary">
          <div className="rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] p-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium">Session summary</span>
              {summaryStatus === "streaming" ? (
                <button
                  type="button"
                  tabIndex={open ? 0 : -1}
                  onClick={handleCancelSummary}
                  className="rounded border border-[var(--termi-border)] px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text-muted)] transition-colors hover:border-[var(--termi-border-strong)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                >
                  Cancel
                </button>
              ) : (
                <button
                  type="button"
                  tabIndex={open ? 0 : -1}
                  onClick={requestSummary}
                  disabled={!ptyId}
                  className="rounded border border-[var(--termi-border)] bg-[var(--termi-tab-active)] px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text)] transition-colors hover:border-[var(--termi-border-strong)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45"
                >
                  {summaryText ? "Refresh" : "Summarize"}
                </button>
              )}
            </div>

            {pendingEgressBlocks && (
              <div className="mt-2 rounded border border-[var(--termi-amber-border)] bg-[var(--termi-amber-bg)] p-1.5 text-[11px] leading-[1.35] text-[var(--termi-amber-text)]">
                <p className="tabular-nums">
                  Sends ~{estimateBlockBytes(pendingEgressBlocks)} B
                  {aiCfg.redact_secrets ? " (secret-redacted)" : " (redaction off)"} to{" "}
                  <span className="break-all font-medium">{aiCfg.base_url}</span>.
                </p>
                {aiIsPlaintextRemote && (
                  <p className="mt-1 font-medium">
                    Warning: plaintext http:// remote endpoint.
                  </p>
                )}
                <div className="mt-1.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    tabIndex={open ? 0 : -1}
                    onClick={() => {
                      setEgressAckedUrl(aiCfg.base_url);
                      void executeSummary(pendingEgressBlocks);
                    }}
                    className="rounded border border-[var(--termi-amber-border)] px-1.5 py-0.5 text-[10.5px] font-medium hover:bg-[var(--termi-amber-bg-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-amber-border)]"
                  >
                    Send once
                  </button>
                  <button
                    type="button"
                    tabIndex={open ? 0 : -1}
                    onClick={() => setPendingEgressBlocks(null)}
                    className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {summaryError && (
              <p className="mt-1.5 text-[11px] leading-[1.35] text-[var(--termi-amber-text)]">
                {summaryError}
              </p>
            )}

            {summaryStatus === "streaming" && !summaryText && (
              <p className="mt-1.5 text-[11px] text-[var(--termi-text-muted)]">
                Summarizing recent commands…
              </p>
            )}

            {summaryText && renderSafeSummary(summaryText)}

            {!pendingEgressBlocks && !summaryError && !summaryText && summaryStatus === "idle" && (
              <p className="mt-1 text-[11px] leading-[1.35] text-[var(--termi-text-muted)]">
                3-bullet digest ({aiIsLocal ? "local" : "remote"}).
              </p>
            )}

            {summaryMeta && (summaryStatus === "done" || summaryStatus === "streaming") && (
              <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] tabular-nums text-[var(--termi-text-muted)]">
                <span>
                  {summaryMeta.inputBytes} B
                  {summaryMeta.redactedCount > 0
                    ? ` · ${summaryMeta.redactedCount} redacted`
                    : ""}
                </span>
                {summaryMeta.blocksUsed !== undefined && (
                  <span>{summaryMeta.blocksUsed} blk</span>
                )}
              </div>
            )}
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
                      className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--termi-amber-text)] hover:bg-[var(--termi-amber-bg-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-amber-border)]"
                    >
                      Run
                    </button>
                    <button
                      type="button"
                      tabIndex={open ? 0 : -1}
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
