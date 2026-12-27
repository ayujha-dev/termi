import { useEffect, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import { openConflictsInEditor, writePty } from "../../lib/ipc";
import { useConfigStore } from "../../stores/configStore";
import { useGitStore } from "../../stores/gitStore";
import { useOrbStore } from "../../stores/orbStore";
import {
  BrandBitbucket,
  BrandGitHub,
  BrandGitLab,
  IconAlert,
  IconCheck,
  IconCopy,
  IconDownload,
  IconFetch,
  IconPullRequest,
  IconRemote,
  IconUpload,
} from "../icons";

interface OrbDormantPanelProps {
  paneId: string | null;
  ptyId: string | null;
  cwd: string;
  isRemote: boolean;
  solidSurface: boolean;
  onNotice: (message: string) => void;
}

const encoder = new TextEncoder();

function driftSentence(state?: string): string {
  switch (state) {
    case "in_sync":
      return "in sync with upstream";
    case "upstream_moved":
      return "upstream moved — pull to update";
    case "ahead":
      return "ahead of upstream";
    case "no_upstream":
      return "no upstream configured";
    case "auth_required":
      return "auth required — authenticate, then retry";
    case "error":
      return "couldn't check remote";
    default:
      return "ready";
  }
}

function RemoteBrandIcon({ host }: { host?: string | null }) {
  const h = (host ?? "").toLowerCase();
  if (h === "github.com") return <BrandGitHub size={14} />;
  if (h === "gitlab.com" || h.startsWith("gitlab.")) return <BrandGitLab size={14} />;
  if (h.includes("bitbucket")) return <BrandBitbucket size={14} />;
  return <IconRemote size={14} />;
}

export function OrbDormantPanel({
  paneId,
  ptyId,
  cwd,
  isRemote,
  solidSurface,
  onNotice,
}: OrbDormantPanelProps) {
  const gitEnabled = useConfigStore((s) => s.config.git.enabled);
  const paneGit = useGitStore((s) => (paneId ? s.panes[paneId] : undefined));
  const ensurePane = useGitStore((s) => s.ensurePane);
  const checkDrift = useGitStore((s) => s.checkDrift);
  const fetch = useGitStore((s) => s.fetch);
  const pull = useGitStore((s) => s.pull);
  const push = useGitStore((s) => s.push);
  const switchBranch = useGitStore((s) => s.switchBranch);
  const loadBranches = useGitStore((s) => s.loadBranches);
  const loadRemoteWebInfo = useGitStore((s) => s.loadRemoteWebInfo);
  const closePopover = useOrbStore((s) => s.closePopover);

  const [copiedUrl, setCopiedUrl] = useState(false);

  const effectiveCwd = cwd && cwd !== "~" ? cwd : null;
  const status = paneGit?.status ?? null;
  const drift = paneGit?.drift ?? null;
  const busyAction = paneGit?.busyAction ?? null;
  const lastResult = paneGit?.lastResult ?? null;
  const terminalFallbackCmd = paneGit?.terminalFallbackCmd ?? null;
  const branches = paneGit?.branches ?? null;
  const branchesLoading = paneGit?.branchesLoading ?? false;
  const remoteWebInfo = paneGit?.remoteWebInfo ?? null;

  useEffect(() => {
    if (!paneId || !effectiveCwd || isRemote || !gitEnabled) return;
    void ensurePane(paneId, effectiveCwd, isRemote, gitEnabled).then(() => {
      void checkDrift(effectiveCwd, false, paneId).catch(() => {});
      void loadBranches(effectiveCwd, paneId);
      void loadRemoteWebInfo(effectiveCwd, paneId);
    });
  }, [
    paneId,
    effectiveCwd,
    isRemote,
    gitEnabled,
    ensurePane,
    checkDrift,
    loadBranches,
    loadRemoteWebInfo,
  ]);

  const panelStyle: React.CSSProperties = {
    "--termi-popover-origin": "bottom right",
    backgroundColor: solidSurface
      ? "var(--termi-chrome-solid)"
      : "var(--termi-overlay-bg)",
    backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
    backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
    WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
    boxShadow: "var(--termi-popover-shadow)",
  } as React.CSSProperties;

  if (!gitEnabled || isRemote || !paneId || !effectiveCwd || !status) {
    return (
      <div
        role="dialog"
        aria-label="Git assistant"
        className="termi-popover-in termi-no-drag pointer-events-auto w-[280px] max-w-[calc(100vw-32px)] rounded-[10px] border border-[var(--termi-border-strong)] p-3 text-[12px] text-[var(--termi-text-muted)]"
        style={panelStyle}
      >
        {!gitEnabled
          ? "Git integration is disabled in Settings."
          : isRemote
            ? "Git panel unavailable in remote sessions."
            : "Not inside a Git repository."}
      </div>
    );
  }

  const branchLabel = status.branch
    ? status.branch
    : `detached @ ${status.headSha?.slice(0, 7) ?? "HEAD"}`;
  const upstreamMoved = drift?.state === "upstream_moved";
  const dirtyCount = status.staged + status.unstaged + status.untracked;

  const handleCopyRemote = async () => {
    if (!remoteWebInfo?.remoteUrl) return;
    try {
      await writeText(remoteWebInfo.remoteUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1200);
    } catch {
      onNotice("Failed to copy remote URL");
    }
  };

  const handleRunFallback = async (cmd: string) => {
    if (!ptyId) {
      onNotice("No active terminal session");
      return;
    }
    try {
      await writePty(ptyId, encoder.encode(`${cmd}\r`));
      closePopover();
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "Failed to send command");
    }
  };

  const handleOpenConflicts = async () => {
    try {
      await openConflictsInEditor(effectiveCwd);
      onNotice("Opened conflicted files in editor");
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "No editor found");
    }
  };

  const actionBtnCls =
    "flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2 text-[11px] text-[var(--termi-text)] transition-colors hover:border-[var(--termi-border-strong)] hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45";

  return (
    <div
      role="dialog"
      aria-label="Git actions"
      className="termi-popover-in termi-no-drag pointer-events-auto flex w-[280px] max-w-[calc(100vw-32px)] flex-col gap-2.5 rounded-[10px] border border-[var(--termi-border-strong)] p-3 text-[12px] text-[var(--termi-text)]"
      style={panelStyle}
    >
      {/* Header */}
      <div className="border-b border-[var(--termi-border)] pb-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <RemoteBrandIcon host={remoteWebInfo?.host} />
            <span className="truncate text-[11.5px] font-medium">
              {status.remote ?? "No remote"}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-[var(--termi-text-muted)]">
            {status.ahead > 0 && <span>↑{status.ahead}</span>}
            {upstreamMoved ? (
              <span className="text-[var(--termi-amber-text)]">↓?</span>
            ) : (
              status.behind > 0 && <span>↓{status.behind}</span>
            )}
          </div>
        </div>

        <div className="mt-1 flex items-center justify-between gap-2">
          <span
            className="truncate text-[11px] text-[var(--termi-text)]"
            style={{ fontFamily: "var(--termi-font-mono)" }}
          >
            {branchLabel}
          </span>
          <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--termi-text-muted)]">
            {dirtyCount > 0 ? `${dirtyCount} changed` : "clean"}
          </span>
        </div>

        <p
          className="mt-1 text-[11px]"
          style={{
            color: upstreamMoved
              ? "var(--termi-amber-text)"
              : "var(--termi-text-muted)",
          }}
        >
          {driftSentence(drift?.state)}
        </p>
      </div>

      {/* Remote info row */}
      {remoteWebInfo && (
        <div className="flex items-center justify-between gap-1.5 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2 py-1.5">
          <span
            className="min-w-0 flex-1 truncate text-[10.5px] text-[var(--termi-text-muted)]"
            title={remoteWebInfo.remoteUrl}
            style={{ fontFamily: "var(--termi-font-mono)" }}
          >
            {remoteWebInfo.repoUrl
              ? remoteWebInfo.repoUrl.replace(/^https:\/\//, "")
              : remoteWebInfo.remoteUrl}
          </span>
          <button
            type="button"
            aria-label="Copy remote URL"
            onClick={() => void handleCopyRemote()}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--termi-text-muted)] hover:bg-[var(--termi-pill-hover)] hover:text-[var(--termi-text)]"
          >
            {copiedUrl ? <IconCheck size={12} /> : <IconCopy size={12} />}
          </button>
          {remoteWebInfo.repoUrl && (
            <button
              type="button"
              onClick={() => void openUrl(remoteWebInfo.repoUrl!).catch(() => {})}
              className="shrink-0 rounded border border-[var(--termi-border)] px-1.5 py-0.5 text-[10px] text-[var(--termi-text)] hover:border-[var(--termi-border-strong)]"
            >
              Open
            </button>
          )}
        </div>
      )}

      {/* Branch switcher */}
      <label className="flex items-center justify-between gap-2 text-[11px] text-[var(--termi-text-muted)]">
        <span>Branch</span>
        <select
          aria-label="Switch branch"
          disabled={busyAction !== null || branchesLoading || !branches?.length}
          value={status.branch ?? ""}
          onChange={(e) => {
            const target = e.target.value;
            if (!target || target === status.branch) return;
            void switchBranch(effectiveCwd, target, paneId);
          }}
          className="h-7 max-w-[180px] flex-1 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2 text-[11px] text-[var(--termi-text)] focus-visible:border-[var(--termi-border-strong)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45"
          style={{ fontFamily: "var(--termi-font-mono)" }}
        >
          {!status.branch && <option value="">{branchLabel}</option>}
          {(branches ?? []).map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}
            </option>
          ))}
        </select>
      </label>

      {/* Primary Git actions */}
      {status.upstream && (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void fetch(effectiveCwd, paneId)}
            className={actionBtnCls}
            style={
              upstreamMoved
                ? {
                    borderColor: "var(--termi-amber-border)",
                    color: "var(--termi-amber-text)",
                  }
                : undefined
            }
          >
            <IconFetch size={12} />
            <span>{busyAction === "fetch" ? "…" : "Fetch"}</span>
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void pull(effectiveCwd, paneId)}
            className={actionBtnCls}
          >
            <IconDownload size={12} />
            <span>{busyAction === "pull" ? "…" : "Pull"}</span>
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void push(effectiveCwd, paneId)}
            className={actionBtnCls}
          >
            <IconUpload size={12} />
            <span>{busyAction === "push" ? "…" : "Push"}</span>
          </button>
        </div>
      )}

      {/* PR / Conflicts */}
      <div className="flex flex-col gap-1">
        {remoteWebInfo?.newPrUrl && status.branch && (
          <button
            type="button"
            onClick={() => void openUrl(remoteWebInfo.newPrUrl!).catch(() => {})}
            className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] text-[11px] text-[var(--termi-text)] hover:border-[var(--termi-border-strong)] hover:bg-[var(--termi-pill-hover)]"
          >
            <IconPullRequest size={13} />
            <span>Create PR</span>
          </button>
        )}
        {status.conflicted > 0 && (
          <button
            type="button"
            onClick={() => void handleOpenConflicts()}
            className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-[var(--termi-danger-border)] bg-[var(--termi-danger-bg)] text-[11px] text-[var(--termi-live-danger)] hover:opacity-90"
          >
            <IconAlert size={13} />
            <span>Resolve conflicts ({status.conflicted})</span>
          </button>
        )}
      </div>

      {/* Feedback & terminal fallback */}
      {lastResult && (
        <div className="border-t border-[var(--termi-border)] pt-2 text-[11px] text-[var(--termi-text-muted)]">
          <p
            style={
              !lastResult.ok || lastResult.driftDetected
                ? { color: "var(--termi-amber-text)" }
                : undefined
            }
          >
            {lastResult.message}
          </p>
          {lastResult.stderrTail && (
            <pre
              className="mt-1 max-h-16 overflow-y-auto whitespace-pre-wrap break-all rounded bg-[var(--termi-kbd-bg)] p-1.5 text-[10px] leading-[1.35] text-[var(--termi-text-muted)]"
              style={{ fontFamily: "var(--termi-font-mono)" }}
            >
              {lastResult.stderrTail}
            </pre>
          )}
          {lastResult.authRequired && (
            <p className="mt-1 text-[10.5px]">
              Authenticate with your git remote, then retry.
            </p>
          )}
          {terminalFallbackCmd && (
            <button
              type="button"
              onClick={() => void handleRunFallback(terminalFallbackCmd)}
              className="mt-1.5 w-full rounded-md border border-[var(--termi-border-strong)] bg-[var(--termi-pill-bg)] px-2 py-1 text-left text-[11px] text-[var(--termi-text)] hover:bg-[var(--termi-pill-hover)]"
            >
              Run in terminal: {terminalFallbackCmd}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
