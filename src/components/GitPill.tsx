import { useCallback, useEffect, useRef, useState } from "react";
import {
  gitCheckRemoteDrift,
  gitFetch,
  gitPull,
  gitPush,
  listenGitDrift,
  listenGitStatus,
  openConflictsInEditor,
  watchRepo,
  writePty,
  type GitActionResult,
  type GitDriftResult,
  type GitStatus,
  type PromptState,
} from "../lib/ipc";
import { useConfigStore } from "../stores/configStore";

interface GitPillProps {
  paneId: string;
  cwd: string;
  ptyId: string | null;
  isRemote: boolean;
  promptState: PromptState;
  anchorAlign: "left" | "right";
  solidSurface: boolean;
  fontFamily: string;
  onGitRepoChange?: (inGitRepo: boolean) => void;
  onNotice: (message: string) => void;
}

const encoder = new TextEncoder();

export function GitPill({
  paneId,
  cwd,
  ptyId,
  isRemote,
  promptState,
  anchorAlign,
  solidSurface,
  fontFamily,
  onGitRepoChange,
  onNotice,
}: GitPillProps) {
  const gitCfg = useConfigStore((s) => s.config.git);

  const [status, setStatus] = useState<GitStatus | null>(null);
  const [drift, setDrift] = useState<GitDriftResult | null>(null);
  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<GitActionResult | null>(null);
  const [terminalFallbackCmd, setTerminalFallbackCmd] = useState<string | null>(
    null
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const activeKeyRef = useRef<string>("");
  const prevPaneIdRef = useRef<string>(paneId);
  const prevPromptStateRef = useRef<PromptState>(promptState);

  const effectiveCwd = cwd && cwd !== "~" ? cwd : null;
  const hasStatus = status !== null;
  activeKeyRef.current = `${paneId}:${effectiveCwd ?? ""}:${isRemote}:${gitCfg.enabled}`;

  useEffect(() => {
    onGitRepoChange?.(hasStatus && !isRemote);
  }, [hasStatus, isRemote, onGitRepoChange]);

  // Attach/detach refcounted watcher for the active pane.
  useEffect(() => {
    if (!gitCfg.enabled || isRemote || !effectiveCwd) {
      setStatus(null);
      setDrift(null);
      setOpen(false);
      void watchRepo(paneId, null).catch(() => {});
      return;
    }

    let cancelled = false;
    setDrift(null);
    setLastResult(null);
    setTerminalFallbackCmd(null);

    void watchRepo(paneId, effectiveCwd)
      .then((initial) => {
        if (!cancelled) setStatus(initial);
      })
      .catch(() => {
        if (!cancelled) setStatus(null);
      });

    return () => {
      cancelled = true;
      void watchRepo(paneId, null).catch(() => {});
    };
  }, [paneId, effectiveCwd, isRemote, gitCfg.enabled]);

  // Subscribe to backend git://status and git://drift events for this pane.
  useEffect(() => {
    const unlistenStatus = listenGitStatus((ev) => {
      if (ev.paneId === paneId) {
        setStatus(ev.status);
      }
    });
    const unlistenDrift = listenGitDrift((ev) => {
      if (ev.paneId === paneId && ev.drift.state !== "skipped_cooldown") {
        setDrift(ev.drift);
      }
    });
    return () => {
      void unlistenStatus.then((fn) => fn());
      void unlistenDrift.then((fn) => fn());
    };
  }, [paneId]);

  const runDriftCheck = useCallback(
    async (force: boolean) => {
      if (!gitCfg.enabled || isRemote || !effectiveCwd || !hasStatus) return;
      try {
        const res = await gitCheckRemoteDrift(effectiveCwd, force, paneId);
        if (res.state !== "skipped_cooldown") {
          setDrift(res);
        }
      } catch (err) {
        onNotice(
          err instanceof Error ? err.message : "Failed to check remote drift"
        );
      }
    },
    [gitCfg.enabled, isRemote, effectiveCwd, hasStatus, paneId, onNotice]
  );

  const refreshLocalStatus = useCallback(async () => {
    if (!gitCfg.enabled || isRemote || !effectiveCwd) return;
    const expectedKey = `${paneId}:${effectiveCwd}:${isRemote}:${gitCfg.enabled}`;
    try {
      const next = await watchRepo(paneId, effectiveCwd);
      if (activeKeyRef.current === expectedKey) {
        setStatus(next);
      }
    } catch {
      // Ignore transient refresh failures.
    }
  }, [gitCfg.enabled, isRemote, effectiveCwd, paneId]);

  // Refresh local Git status on OSC 133;D (command finished: running -> prompt).
  useEffect(() => {
    const samePane = prevPaneIdRef.current === paneId;
    const commandFinished =
      samePane &&
      prevPromptStateRef.current === "running" &&
      promptState === "prompt";
    prevPaneIdRef.current = paneId;
    prevPromptStateRef.current = promptState;

    if (commandFinished && gitCfg.enabled && !isRemote && effectiveCwd) {
      void refreshLocalStatus();
    }
  }, [paneId, promptState, gitCfg.enabled, isRemote, effectiveCwd, refreshLocalStatus]);

  // Refresh local status and trigger lightweight ls-remote drift check on window focus.
  useEffect(() => {
    if (!gitCfg.enabled || isRemote || !hasStatus) {
      return;
    }
    const onFocus = () => {
      void refreshLocalStatus();
      if (gitCfg.remote_drift_on_focus) {
        void runDriftCheck(false);
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [
    gitCfg.enabled,
    gitCfg.remote_drift_on_focus,
    isRemote,
    hasStatus,
    refreshLocalStatus,
    runDriftCheck,
  ]);

  // Close popover on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Focus first action button when popover opens.
  useEffect(() => {
    if (!open) return;
    const first = popoverRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    first?.focus();
  }, [open]);

  if (!gitCfg.enabled || isRemote || !status) {
    return null;
  }

  const branchLabel = status.detached
    ? status.headSha?.slice(0, 7) ?? "detached"
    : status.branch ?? "HEAD";
  const upstreamMoved = drift?.state === "upstream_moved";
  const hasConflicts = status.conflictedFiles.length > 0;
  const dirtyCount = status.staged + status.unstaged + status.untracked;

  const handleRefresh = async () => {
    if (!effectiveCwd || busyAction) return;
    setBusyAction("refresh");
    setLastResult(null);
    setTerminalFallbackCmd(null);
    try {
      const next = await watchRepo(paneId, effectiveCwd);
      setStatus(next);
      await runDriftCheck(true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleFetch = async () => {
    if (!effectiveCwd || busyAction) return;
    setBusyAction("fetch");
    setTerminalFallbackCmd(null);
    try {
      const res = await gitFetch(effectiveCwd);
      setLastResult(res);
      if (res.authRequired) {
        setTerminalFallbackCmd("git fetch");
      } else if (res.ok) {
        const next = await watchRepo(paneId, effectiveCwd);
        setStatus(next);
        await runDriftCheck(true);
      }
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "git fetch failed");
    } finally {
      setBusyAction(null);
    }
  };

  const handlePull = async () => {
    if (!effectiveCwd || busyAction) return;
    setBusyAction("pull");
    setTerminalFallbackCmd(null);
    try {
      const res = await gitPull(effectiveCwd, gitCfg.pull_strategy);
      setLastResult(res);
      const next = await watchRepo(paneId, effectiveCwd);
      setStatus(next);
      if (res.authRequired || res.conflictedFiles.length > 0 || res.driftDetected) {
        setTerminalFallbackCmd("git pull");
      } else if (res.ok) {
        await runDriftCheck(true);
      }
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "git pull failed");
    } finally {
      setBusyAction(null);
    }
  };

  const handlePush = async () => {
    if (!effectiveCwd || busyAction) return;
    setBusyAction("push");
    setTerminalFallbackCmd(null);
    try {
      const res = await gitPush(effectiveCwd);
      setLastResult(res);
      if (res.driftDetected) {
        setDrift({
          state: "upstream_moved",
          remote: status.remote,
          branch: status.branch,
          checkedAtMs: Date.now(),
        });
      }
      if (res.authRequired) {
        setTerminalFallbackCmd("git push");
      } else if (res.ok) {
        const next = await watchRepo(paneId, effectiveCwd);
        setStatus(next);
        await runDriftCheck(true);
      }
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "git push failed");
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenConflicts = async () => {
    if (!effectiveCwd) return;
    try {
      await openConflictsInEditor(effectiveCwd);
      onNotice("Opened conflicted files in editor");
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "No editor found");
    }
  };

  const handleRunInTerminal = async (cmd: string) => {
    if (!ptyId) {
      onNotice("No active terminal session");
      return;
    }
    try {
      await writePty(ptyId, encoder.encode(`${cmd}\r`));
      setOpen(false);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "Failed to send command");
    }
  };

  const handlePopoverKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      popoverRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []
    );
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      buttons[(idx + 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
    }
  };

  return (
    <div ref={containerRef} className="termi-no-drag relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Git status: ${branchLabel}${
          upstreamMoved ? ", upstream moved" : ""
        }`}
        onClick={() => setOpen((prev) => !prev)}
        className={`flex h-6 max-w-[152px] items-center gap-1.5 rounded-md border px-2 text-[11.5px] tracking-[-0.01em] transition-colors duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] lg:max-w-[236px] ${
          upstreamMoved
            ? "border-[var(--termi-amber-border)] bg-[var(--termi-amber-bg)] text-[var(--termi-amber-text)] hover:bg-[var(--termi-amber-bg-hover)]"
            : open
            ? "border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] text-[var(--termi-text)]"
            : "border-[var(--termi-border)] bg-[var(--termi-pill-bg)] text-[var(--termi-text)] hover:border-[var(--termi-border-strong)] hover:bg-[var(--termi-pill-hover)]"
        }`}
        style={{
          fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
        }}
      >
        <svg
          width="11"
          height="11"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0 opacity-75"
        >
          <circle cx="4.5" cy="3.5" r="1.75" stroke="currentColor" strokeWidth="1.25" />
          <circle cx="4.5" cy="12.5" r="1.75" stroke="currentColor" strokeWidth="1.25" />
          <circle cx="11.5" cy="6" r="1.75" stroke="currentColor" strokeWidth="1.25" />
          <path
            d="M4.5 5.25V10.75M4.5 8.5C4.5 7 6.5 6 9.75 6"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
        <span className="truncate">{branchLabel}</span>
        {status.remote && !upstreamMoved && (
          <span className="hidden opacity-55 sm:inline">· {status.remote}</span>
        )}
        <span className="flex shrink-0 items-center gap-1 tabular-nums opacity-85">
          {status.ahead > 0 && <span>↑{status.ahead}</span>}
          {upstreamMoved ? (
            <span>↓?</span>
          ) : (
            status.behind > 0 && <span>↓{status.behind}</span>
          )}
        </span>
      </button>

      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Git actions"
          onKeyDown={handlePopoverKeyDown}
          className={`termi-no-drag absolute top-[30px] z-50 w-[268px] max-w-[calc(100vw-20px)] rounded-md border border-[var(--termi-border-strong)] p-2 text-[12px] text-[var(--termi-text)] ${
            anchorAlign === "left" ? "left-0" : "right-0"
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
          <div className="mb-2 border-b border-[var(--termi-border)] pb-2">
            <div className="flex items-center justify-between gap-2">
              <span
                className="truncate text-[11.5px] font-medium"
                style={{
                  fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
                }}
              >
                {branchLabel}
              </span>
              {status.operation !== "none" && (
                <span className="rounded border border-[var(--termi-border-strong)] px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text-muted)]">
                  {status.operation}
                </span>
              )}
            </div>
            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--termi-text-muted)] tabular-nums">
              <span className="truncate">
                {status.upstream ?? "No upstream"}
              </span>
              <span>
                {dirtyCount > 0 ? `${dirtyCount} changed` : "Clean"}
              </span>
            </div>
            {upstreamMoved && (
              <p
                className="mt-1.5 rounded border px-2 py-1 text-[11px] leading-[1.35] tabular-nums"
                style={{
                  color: "var(--termi-amber-text)",
                  backgroundColor: "var(--termi-amber-bg)",
                  borderColor: "var(--termi-amber-border)",
                }}
              >
                Upstream moved since last fetch
                {status.behind > 0 ? ` (cached ↓${status.behind})` : ""}.
              </p>
            )}
            {drift?.state === "auth_required" && (
              <p className="mt-1.5 text-[11px] text-[var(--termi-text-muted)]">
                Remote auth required for drift check.
              </p>
            )}
          </div>

          <div className="flex flex-col gap-0.5">
            <ActionRow
              label={busyAction === "refresh" ? "Refreshing…" : "Refresh status"}
              disabled={busyAction !== null}
              onClick={() => void handleRefresh()}
            />
            {status.upstream && (
              <>
                <ActionRow
                  label={busyAction === "fetch" ? "Fetching…" : "Fetch upstream"}
                  highlight={upstreamMoved}
                  disabled={busyAction !== null}
                  onClick={() => void handleFetch()}
                />
                <ActionRow
                  label={
                    busyAction === "pull"
                      ? "Pulling…"
                      : `Pull (${gitCfg.pull_strategy})`
                  }
                  disabled={busyAction !== null}
                  onClick={() => void handlePull()}
                />
                <ActionRow
                  label={busyAction === "push" ? "Checking & pushing…" : "Push"}
                  disabled={busyAction !== null}
                  onClick={() => void handlePush()}
                />
              </>
            )}
            {hasConflicts && (
              <ActionRow
                label={`Open conflicts in editor (${status.conflictedFiles.length})`}
                highlight
                disabled={busyAction !== null}
                onClick={() => void handleOpenConflicts()}
              />
            )}
          </div>

          {lastResult && (
            <div className="mt-2 border-t border-[var(--termi-border)] pt-2 text-[11px] leading-[1.35] text-[var(--termi-text-muted)] tabular-nums">
              <p
                style={
                  lastResult.driftDetected
                    ? { color: "var(--termi-amber-text)" }
                    : undefined
                }
              >
                {lastResult.message}
              </p>
              {terminalFallbackCmd && (
                <button
                  type="button"
                  onClick={() => void handleRunInTerminal(terminalFallbackCmd)}
                  className="mt-1.5 w-full rounded border border-[var(--termi-border-strong)] bg-[var(--termi-pill-bg)] px-2 py-1 text-left text-[11px] text-[var(--termi-text)] transition-colors hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                >
                  Run in terminal: {terminalFallbackCmd}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ActionRow({
  label,
  disabled,
  highlight = false,
  onClick,
}: {
  label: string;
  disabled: boolean;
  highlight?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex h-7 w-full cursor-default items-center rounded-md px-2 text-left text-[11.5px] tabular-nums transition-colors duration-100 hover:bg-[var(--termi-tab-hover)] active:bg-[var(--termi-tab-active)] focus-visible:bg-[var(--termi-tab-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45"
      style={highlight ? { color: "var(--termi-amber-text)" } : undefined}
    >
      {label}
    </button>
  );
}
