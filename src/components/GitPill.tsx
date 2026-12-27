import { useEffect, useRef } from "react";
import type { PromptState } from "../lib/ipc";
import { useConfigStore } from "../stores/configStore";
import { useGitStore } from "../stores/gitStore";
import { useOrbStore } from "../stores/orbStore";

interface GitPillProps {
  paneId: string;
  cwd: string;
  isRemote: boolean;
  promptState: PromptState;
  fontFamily: string;
  onGitRepoChange?: (inGitRepo: boolean) => void;
}

/** Passive TopBar Git status badge; clicking opens OrbDormantPanel. */
export function GitPill({
  paneId,
  cwd,
  isRemote,
  promptState,
  fontFamily,
  onGitRepoChange,
}: GitPillProps) {
  const gitCfg = useConfigStore((s) => s.config.git);
  const paneGit = useGitStore((s) => s.panes[paneId]);
  const ensurePane = useGitStore((s) => s.ensurePane);
  const refreshStatus = useGitStore((s) => s.refreshStatus);
  const checkDrift = useGitStore((s) => s.checkDrift);

  const orbOpen = useOrbStore((s) => s.popoverOpen && s.mode === "dormant");
  const setOrbMode = useOrbStore((s) => s.setMode);
  const openOrbPopover = useOrbStore((s) => s.openPopover);

  const prevPaneIdRef = useRef<string>(paneId);
  const prevPromptStateRef = useRef<PromptState>(promptState);

  const status = paneGit?.status ?? null;
  const drift = paneGit?.drift ?? null;
  const effectiveCwd = cwd && cwd !== "~" ? cwd : null;
  const hasStatus = status !== null;

  useEffect(() => {
    onGitRepoChange?.(hasStatus && !isRemote && gitCfg.enabled);
  }, [hasStatus, isRemote, gitCfg.enabled, onGitRepoChange]);

  useEffect(() => {
    void ensurePane(paneId, effectiveCwd, isRemote, gitCfg.enabled);
  }, [paneId, effectiveCwd, isRemote, gitCfg.enabled, ensurePane]);

  useEffect(() => {
    const samePane = prevPaneIdRef.current === paneId;
    const commandFinished =
      samePane &&
      prevPromptStateRef.current === "running" &&
      promptState === "prompt";
    prevPaneIdRef.current = paneId;
    prevPromptStateRef.current = promptState;

    if (commandFinished && gitCfg.enabled && !isRemote && effectiveCwd) {
      void refreshStatus(paneId, effectiveCwd);
    }
  }, [paneId, promptState, gitCfg.enabled, isRemote, effectiveCwd, refreshStatus]);

  useEffect(() => {
    if (!gitCfg.enabled || isRemote || !hasStatus || !effectiveCwd) return;
    const onFocus = () => {
      void refreshStatus(paneId, effectiveCwd);
      if (gitCfg.remote_drift_on_focus) {
        void checkDrift(effectiveCwd, false, paneId).catch(() => {});
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [
    gitCfg.enabled,
    gitCfg.remote_drift_on_focus,
    isRemote,
    hasStatus,
    effectiveCwd,
    paneId,
    refreshStatus,
    checkDrift,
  ]);

  if (!gitCfg.enabled || isRemote || !status) {
    return null;
  }

  const branchLabel = status.detached
    ? status.headSha?.slice(0, 7) ?? "detached"
    : status.branch ?? "HEAD";
  const upstreamMoved = drift?.state === "upstream_moved";

  return (
    <button
      type="button"
      aria-expanded={orbOpen}
      aria-label={`Git status: ${branchLabel}${
        upstreamMoved ? ", upstream moved" : ""
      }. Open Git assistant panel.`}
      onClick={() => {
        setOrbMode("dormant");
        openOrbPopover();
      }}
      className={`termi-no-drag flex h-6 max-w-[152px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11.5px] tracking-[-0.01em] transition-colors duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] lg:max-w-[236px] ${
        upstreamMoved
          ? "border-[var(--termi-amber-border)] bg-[var(--termi-amber-bg)] text-[var(--termi-amber-text)] hover:bg-[var(--termi-amber-bg-hover)]"
          : orbOpen
            ? "border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] text-[var(--termi-text)]"
            : "border-[var(--termi-border)] bg-[var(--termi-pill-bg)] text-[var(--termi-text)] hover:border-[var(--termi-border-strong)] hover:bg-[var(--termi-pill-hover)]"
      }`}
      style={{
        fontFamily: `"${fontFamily}", var(--termi-font-mono)`,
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
  );
}
