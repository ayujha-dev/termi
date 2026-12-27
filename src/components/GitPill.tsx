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
  const gitEnabled = useConfigStore((s) => s.config.git.enabled);
  const driftOnFocus = useConfigStore(
    (s) => s.config.git.remote_drift_on_focus
  );
  const hasStatus = useGitStore((s) => Boolean(s.panes[paneId]?.status));
  const branch = useGitStore((s) => s.panes[paneId]?.status?.branch);
  const detached = useGitStore((s) => s.panes[paneId]?.status?.detached ?? false);
  const headSha = useGitStore((s) => s.panes[paneId]?.status?.headSha);
  const remote = useGitStore((s) => s.panes[paneId]?.status?.remote);
  const ahead = useGitStore((s) => s.panes[paneId]?.status?.ahead ?? 0);
  const behind = useGitStore((s) => s.panes[paneId]?.status?.behind ?? 0);
  const driftState = useGitStore((s) => s.panes[paneId]?.drift?.state);
  const ensurePane = useGitStore((s) => s.ensurePane);
  const refreshStatus = useGitStore((s) => s.refreshStatus);
  const checkDrift = useGitStore((s) => s.checkDrift);

  const orbOpen = useOrbStore((s) => s.popoverOpen && s.mode === "dormant");
  const setOrbMode = useOrbStore((s) => s.setMode);
  const openOrbPopover = useOrbStore((s) => s.openPopover);

  const prevPaneIdRef = useRef<string>(paneId);
  const prevPromptStateRef = useRef<PromptState>(promptState);

  const effectiveCwd = cwd && cwd !== "~" ? cwd : null;

  useEffect(() => {
    onGitRepoChange?.(hasStatus && !isRemote && gitEnabled);
  }, [hasStatus, isRemote, gitEnabled, onGitRepoChange]);

  useEffect(() => {
    void ensurePane(paneId, effectiveCwd, isRemote, gitEnabled);
  }, [paneId, effectiveCwd, isRemote, gitEnabled, ensurePane]);

  useEffect(() => {
    const samePane = prevPaneIdRef.current === paneId;
    const commandFinished =
      samePane &&
      prevPromptStateRef.current === "running" &&
      promptState === "prompt";
    prevPaneIdRef.current = paneId;
    prevPromptStateRef.current = promptState;

    if (commandFinished && gitEnabled && !isRemote && effectiveCwd) {
      void refreshStatus(paneId, effectiveCwd);
    }
  }, [paneId, promptState, gitEnabled, isRemote, effectiveCwd, refreshStatus]);

  useEffect(() => {
    if (!gitEnabled || isRemote || !hasStatus || !effectiveCwd) return;
    const onFocus = () => {
      void refreshStatus(paneId, effectiveCwd);
      if (driftOnFocus) {
        void checkDrift(effectiveCwd, false, paneId).catch(() => {});
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [
    gitEnabled,
    driftOnFocus,
    isRemote,
    hasStatus,
    effectiveCwd,
    paneId,
    refreshStatus,
    checkDrift,
  ]);

  if (!gitEnabled || isRemote || !hasStatus) {
    return null;
  }

  const branchLabel = detached
    ? headSha?.slice(0, 7) ?? "detached"
    : branch ?? "HEAD";
  const upstreamMoved = driftState === "upstream_moved";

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
      className={`termi-no-drag flex h-6 max-w-[152px] shrink-0 items-center gap-1.5 rounded-[7px] border px-2 text-[11.5px] leading-none tracking-[-0.01em] transition-colors duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] lg:max-w-[236px] ${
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
      <span className="truncate leading-none [transform:translateY(0.5px)]">{branchLabel}</span>
      {remote && !upstreamMoved && (
        <span className="hidden opacity-55 sm:inline">· {remote}</span>
      )}
      <span className="flex shrink-0 items-center gap-1 leading-none tabular-nums opacity-85 [transform:translateY(0.5px)]">
        {ahead > 0 && <span>↑{ahead}</span>}
        {upstreamMoved ? (
          <span>↓?</span>
        ) : (
          behind > 0 && <span>↓{behind}</span>
        )}
      </span>
    </button>
  );
}
