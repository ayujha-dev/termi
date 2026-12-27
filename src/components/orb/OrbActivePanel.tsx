import { useEffect, useRef, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { isLocalAiUrl, isPlaintextRemoteUrl } from "../../lib/aiUrl";
import {
  explainBlock,
  hasAiApiKey,
  suggestCommand,
  type ShellKind,
} from "../../lib/ipc";
import { useSessionSummary } from "../../lib/useSessionSummary";
import { useConfigStore } from "../../stores/configStore";
import { useOrbStore } from "../../stores/orbStore";
import { IconCheck, IconClose, IconCopy, IconSparkles, IconSummary } from "../icons";

interface OrbActivePanelProps {
  paneId: string | null;
  ptyId: string | null;
  cwd: string;
  shellId: string;
  solidSurface: boolean;
  onOpenAiSettings: () => void;
  onNotice: (message: string) => void;
}

/** Safe inline bold parser without raw HTML injection (migrated from HoverRail.tsx). */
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
      <ul className="mt-1.5 flex flex-col gap-1 pl-3.5 text-[11px] leading-[1.42] text-[var(--termi-text-muted)]">
        {bullets.map((line, idx) => (
          <li key={idx} className="list-disc">
            {renderInlineBold(line.replace(/^[-*•]\s+/, ""))}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <p className="mt-1.5 whitespace-pre-wrap text-[11px] leading-[1.42] text-[var(--termi-text-muted)]">
      {renderInlineBold(lines.join("\n"))}
    </p>
  );
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return err instanceof Error ? err.message : fallback;
}

export function OrbActivePanel({
  paneId,
  ptyId,
  cwd,
  shellId,
  solidSurface,
  onOpenAiSettings,
  onNotice,
}: OrbActivePanelProps) {
  const aiProvider = useConfigStore((s) => s.config.ai.provider);
  const aiBaseUrl = useConfigStore((s) => s.config.ai.base_url);
  const aiModel = useConfigStore((s) => s.config.ai.model);
  const aiRedactSecrets = useConfigStore((s) => s.config.ai.redact_secrets);
  const os = useConfigStore((s) => s.platform.os);
  const shells = useConfigStore((s) => s.shells);

  const focusInputNonce = useOrbStore((s) => s.focusInputNonce);
  const blockContext = useOrbStore((s) => s.blockContext);
  const explain = useOrbStore((s) => s.explain);
  const clearBlockContext = useOrbStore((s) => s.clearBlockContext);
  const setExplainState = useOrbStore((s) => s.setExplainState);
  const cancelExplain = useOrbStore((s) => s.cancelExplain);
  const setPending = useOrbStore((s) => s.setPending);
  const requestReviewFocus = useOrbStore((s) => s.requestReviewFocus);
  const setActivity = useOrbStore((s) => s.setActivity);
  const fireSignal = useOrbStore((s) => s.fireSignal);
  const closePopover = useOrbStore((s) => s.closePopover);

  const {
    summary,
    isLocal,
    isPlaintextRemote,
    pendingBytes,
    start: startSummary,
    confirmEgress,
    dismissEgress,
    cancel: cancelSummary,
  } = useSessionSummary(paneId);

  const [intent, setIntent] = useState("");
  const [hasKey, setHasKey] = useState(true);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [submittingSuggest, setSubmittingSuggest] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusNonceRef = useRef(0);

  const aiIsLocal = isLocalAiUrl(aiBaseUrl);
  const requiresKey = aiProvider === "anthropic" || !aiIsLocal;
  const keyMissing = requiresKey && !hasKey;
  const plaintextWarn = isPlaintextRemoteUrl(aiBaseUrl);

  const resolvedShell: ShellKind =
    shells.find((s) => s.id === shellId)?.kind ??
    (os === "windows" ? "pwsh" : "zsh");

  useEffect(() => {
    let cancelled = false;
    void hasAiApiKey(aiProvider)
      .then((present) => {
        if (!cancelled) setHasKey(present);
      })
      .catch(() => {
        if (!cancelled) setHasKey(false);
      });
    return () => {
      cancelled = true;
    };
  }, [aiProvider]);

  useEffect(() => {
    if (focusInputNonce > lastFocusNonceRef.current) {
      lastFocusNonceRef.current = focusInputNonce;
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [focusInputNonce]);

  const handleGenerate = async () => {
    const trimmed = intent.trim();
    if (!paneId || !trimmed || keyMissing || submittingSuggest) return;

    const requestId =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    setSubmittingSuggest(true);
    setPending(paneId, {
      status: "loading",
      requestId,
      trigger: "suggest",
      model: aiModel,
      intent: trimmed,
    });
    setActivity("thinking", "suggest");
    setIntent("");
    closePopover();
    requestReviewFocus();

    try {
      const suggestion = await suggestCommand({
        requestId,
        trigger: "suggest",
        intent: trimmed,
        shell: resolvedShell,
        cwd: cwd || "~",
      });
      setPending(paneId, {
        status: "ready",
        requestId,
        trigger: "suggest",
        model: aiModel,
        suggestion,
      });
      setActivity("success", null);
      fireSignal("pulse");
      requestReviewFocus();
    } catch (err) {
      const code =
        typeof err === "object" && err && "code" in err
          ? String((err as { code: unknown }).code)
          : "";
      if (code === "ai_cancelled") {
        setPending(paneId, null);
        setActivity("idle", null);
      } else {
        const msg = extractErrorMessage(err, "Failed to generate command");
        setPending(paneId, {
          status: "error",
          requestId,
          trigger: "suggest",
          model: aiModel,
          intent: trimmed,
          error: msg,
        });
        setActivity("error", null);
        fireSignal("tilt");
      }
    } finally {
      setSubmittingSuggest(false);
    }
  };

  const handleExplainBlock = async () => {
    if (!blockContext || keyMissing || explain.status === "loading") return;
    const requestId =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `exp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    setExplainState({
      status: "loading",
      requestId,
      text: "",
      error: null,
    });
    setActivity("thinking", "suggest");

    try {
      const res = await explainBlock({
        requestId,
        command: blockContext.command ?? "",
        output: blockContext.output.slice(-3072),
        exitCode: blockContext.exitCode,
        shell: resolvedShell,
        cwd: cwd || "~",
      });
      setExplainState({
        status: "done",
        requestId: null,
        text: res.text,
        error: null,
      });
      setActivity("success", null);
      fireSignal("pulse");
    } catch (err) {
      const code =
        typeof err === "object" && err && "code" in err
          ? String((err as { code: unknown }).code)
          : "";
      if (code === "ai_cancelled") {
        setExplainState({ status: "idle", requestId: null });
        setActivity("idle", null);
      } else {
        setExplainState({
          status: "error",
          requestId: null,
          error: extractErrorMessage(err, "Failed to explain output"),
        });
        setActivity("error", null);
        fireSignal("tilt");
      }
    }
  };

  const handleFixBlock = async () => {
    if (!paneId || !blockContext?.command || keyMissing) return;
    const requestId =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `fix-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    setPending(paneId, {
      status: "loading",
      requestId,
      trigger: "fix",
      model: aiModel,
      failedCommand: blockContext.command,
    });
    setActivity("thinking", "suggest");
    closePopover();
    requestReviewFocus();

    try {
      const suggestion = await suggestCommand({
        requestId,
        trigger: "fix",
        shell: resolvedShell,
        cwd: cwd || "~",
        failedCommand: blockContext.command,
        errorOutput: blockContext.output.slice(-3072),
        exitCode: blockContext.exitCode,
      });
      setPending(paneId, {
        status: "ready",
        requestId,
        trigger: "fix",
        model: aiModel,
        suggestion,
      });
      setActivity("success", null);
      fireSignal("pulse");
      requestReviewFocus();
    } catch (err) {
      const code =
        typeof err === "object" && err && "code" in err
          ? String((err as { code: unknown }).code)
          : "";
      if (code === "ai_cancelled") {
        setPending(paneId, null);
        setActivity("idle", null);
      } else {
        setPending(paneId, {
          status: "error",
          requestId,
          trigger: "fix",
          model: aiModel,
          failedCommand: blockContext.command,
          error: extractErrorMessage(err, "Failed to suggest fix"),
        });
        setActivity("error", null);
        fireSignal("tilt");
      }
    }
  };

  const handleCopySummary = async () => {
    if (!summary.text) return;
    try {
      await writeText(summary.text);
      setCopiedSummary(true);
      window.setTimeout(() => setCopiedSummary(false), 1200);
    } catch {
      onNotice("Failed to copy summary");
    }
  };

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

  return (
    <div
      role="dialog"
      aria-label="AI assistant"
      className="termi-popover-in termi-no-drag pointer-events-auto flex w-[296px] max-w-[calc(100vw-32px)] flex-col gap-2.5 rounded-[10px] border border-[var(--termi-border-strong)] p-3 text-[12px] text-[var(--termi-text)]"
      style={panelStyle}
    >
      {/* Header / Provider caption */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--termi-border)] pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconSparkles size={14} className="shrink-0 text-[var(--termi-amber-text)]" />
          <span
            className="truncate text-[11.5px] font-medium"
            style={{ fontFamily: "var(--termi-font-mono)" }}
          >
            {aiModel}
          </span>
        </div>
        <span
          className="shrink-0 text-[10.5px]"
          style={{
            color: isLocal ? "var(--termi-text-muted)" : "var(--termi-amber-text)",
          }}
        >
          {isLocal ? "local" : "cloud — leaves device"}
        </span>
      </div>

      {keyMissing && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--termi-amber-border)] bg-[var(--termi-amber-bg)] px-2 py-1.5 text-[11px] text-[var(--termi-amber-text)]">
          <span>Add an API key in Settings → AI</span>
          <button
            type="button"
            onClick={() => {
              closePopover();
              onOpenAiSettings();
            }}
            className="shrink-0 rounded border border-[var(--termi-amber-border)] px-1.5 py-0.5 text-[10.5px] font-medium hover:bg-[var(--termi-amber-bg-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-amber-border)]"
          >
            Open
          </button>
        </div>
      )}

      {plaintextWarn && (
        <p className="text-[10.5px] text-[var(--termi-amber-text)]">
          Warning: plaintext http:// remote endpoint.
        </p>
      )}

      {/* Command-block context view (from OSC 133 divider "Ask Orb") */}
      {blockContext && (
        <section className="rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] p-2">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[11px] font-medium">
              Command block
              {blockContext.exitCode !== undefined && (
                <span className="ml-1.5 text-[var(--termi-text-muted)] tabular-nums">
                  exit {blockContext.exitCode}
                </span>
              )}
            </span>
            <button
              type="button"
              aria-label="Clear block context"
              onClick={clearBlockContext}
              className="rounded p-0.5 text-[var(--termi-text-muted)] hover:bg-[var(--termi-pill-hover)] hover:text-[var(--termi-text)]"
            >
              <IconClose size={12} />
            </button>
          </div>
          {blockContext.command && (
            <pre
              className="mt-1 max-h-14 overflow-y-auto whitespace-pre-wrap break-all rounded bg-[var(--termi-kbd-bg)] px-1.5 py-1 text-[10.5px] text-[var(--termi-text)]"
              style={{ fontFamily: "var(--termi-font-mono)" }}
            >
              {blockContext.command}
            </pre>
          )}
          {blockContext.output && (
            <pre
              className="mt-1 max-h-20 overflow-y-auto whitespace-pre-wrap break-all text-[10px] text-[var(--termi-text-muted)]"
              style={{ fontFamily: "var(--termi-font-mono)" }}
            >
              {blockContext.output.slice(-600)}
            </pre>
          )}

          <div className="mt-2 flex items-center gap-1.5">
            {explain.status === "loading" ? (
              <button
                type="button"
                onClick={() => void cancelExplain()}
                className="h-6 rounded border border-[var(--termi-border-strong)] px-2 text-[11px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)]"
              >
                Cancel
              </button>
            ) : (
              <button
                type="button"
                disabled={keyMissing}
                onClick={() => void handleExplainBlock()}
                className="h-6 rounded border border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] px-2 text-[11px] font-medium hover:bg-[var(--termi-pill-hover)] disabled:opacity-45"
              >
                Explain
              </button>
            )}
            {blockContext.exitCode !== undefined &&
              blockContext.exitCode !== 0 &&
              blockContext.command && (
                <button
                  type="button"
                  disabled={keyMissing || !paneId}
                  onClick={() => void handleFixBlock()}
                  className="h-6 rounded border border-[var(--termi-amber-border)] bg-[var(--termi-amber-bg)] px-2 text-[11px] font-medium text-[var(--termi-amber-text)] hover:bg-[var(--termi-amber-bg-hover)] disabled:opacity-45"
                >
                  Fix
                </button>
              )}
          </div>

          {explain.status === "loading" && (
            <p className="mt-1.5 text-[11px] text-[var(--termi-text-muted)]">
              Explaining output…
            </p>
          )}
          {explain.status === "error" && explain.error && (
            <p className="mt-1.5 text-[11px] text-[var(--termi-amber-text)]">
              {explain.error}
            </p>
          )}
          {explain.status === "done" && explain.text && (
            <p className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap text-[11px] leading-[1.42] text-[var(--termi-text-muted)]">
              {explain.text}
            </p>
          )}
        </section>
      )}

      {/* Command generation input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleGenerate();
        }}
        className="flex flex-col gap-1.5"
      >
        <input
          ref={inputRef}
          type="text"
          value={intent}
          onChange={(e) => setIntent(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && intent === "") {
              e.preventDefault();
              closePopover();
              window.requestAnimationFrame(() => {
                window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
              });
            }
          }}
          placeholder="e.g. find files larger than 100MB"
          aria-label="Ask termi for a command"
          className="h-8 w-full rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2.5 text-[12px] text-[var(--termi-text)] placeholder:text-[var(--termi-text-muted)] focus-visible:border-[var(--termi-border-strong)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
        />
        <div className="flex items-center gap-1.5">
          <button
            type="submit"
            disabled={!intent.trim() || keyMissing || !paneId || submittingSuggest}
            className="h-7 flex-1 rounded-md border border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] px-2.5 text-[11.5px] font-medium text-[var(--termi-text)] transition-colors hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45"
          >
            Generate command
          </button>
          <button
            type="button"
            disabled={keyMissing || !paneId || !ptyId || summary.status === "streaming"}
            onClick={() => void startSummary()}
            title="Summarize recent terminal blocks"
            className="flex h-7 items-center gap-1 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2 text-[11.5px] text-[var(--termi-text-muted)] transition-colors hover:border-[var(--termi-border-strong)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45"
          >
            <IconSummary size={13} />
            <span>Summarize</span>
          </button>
        </div>
      </form>

      {/* Session summary section (owned by orbStore.summariesByPane) */}
      {(summary.pendingEgressBlocks ||
        summary.status !== "idle" ||
        summary.text ||
        summary.error) && (
        <section
          aria-label="Session summary"
          className="rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] p-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium">Session summary</span>
            <div className="flex items-center gap-1">
              {summary.text && (
                <button
                  type="button"
                  aria-label="Copy summary"
                  onClick={() => void handleCopySummary()}
                  className="flex h-5 w-5 items-center justify-center rounded text-[var(--termi-text-muted)] hover:bg-[var(--termi-pill-hover)] hover:text-[var(--termi-text)]"
                >
                  {copiedSummary ? <IconCheck size={12} /> : <IconCopy size={12} />}
                </button>
              )}
              {summary.status === "streaming" && (
                <button
                  type="button"
                  onClick={() => void cancelSummary()}
                  className="rounded border border-[var(--termi-border)] px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)]"
                >
                  Cancel
                </button>
              )}
            </div>
          </div>

          {summary.pendingEgressBlocks && (
            <div className="mt-2 rounded border border-[var(--termi-amber-border)] bg-[var(--termi-amber-bg)] p-1.5 text-[11px] leading-[1.35] text-[var(--termi-amber-text)]">
              <p className="tabular-nums">
                Sends ~{pendingBytes} B
                {aiRedactSecrets ? " (secret-redacted)" : " (redaction off)"} to{" "}
                <span className="break-all font-medium">{aiBaseUrl}</span>.
              </p>
              {isPlaintextRemote && (
                <p className="mt-1 font-medium">
                  Warning: plaintext http:// remote endpoint.
                </p>
              )}
              <div className="mt-1.5 flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void confirmEgress()}
                  className="rounded border border-[var(--termi-amber-border)] px-1.5 py-0.5 text-[10.5px] font-medium hover:bg-[var(--termi-amber-bg-hover)]"
                >
                  Send once
                </button>
                <button
                  type="button"
                  onClick={dismissEgress}
                  className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)]"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {summary.error && (
            <p className="mt-1.5 text-[11px] text-[var(--termi-amber-text)]">
              {summary.error}
            </p>
          )}

          {summary.status === "streaming" && !summary.text && (
            <p className="mt-1.5 text-[11px] text-[var(--termi-text-muted)]">
              Summarizing recent commands…
            </p>
          )}

          {summary.text && (
            <div className="max-h-44 overflow-y-auto">
              {renderSafeSummary(summary.text)}
            </div>
          )}

          {summary.meta &&
            (summary.status === "done" || summary.status === "streaming") && (
              <div className="mt-1.5 flex items-center justify-between text-[10px] tabular-nums text-[var(--termi-text-muted)]">
                <span>
                  {summary.meta.inputBytes} B
                  {summary.meta.redactedCount > 0
                    ? ` · ${summary.meta.redactedCount} redacted`
                    : ""}
                </span>
                {summary.meta.blocksUsed !== undefined && (
                  <span>{summary.meta.blocksUsed} blk</span>
                )}
              </div>
            )}
        </section>
      )}

      {/* Footer */}
      <div className="flex items-center justify-between border-t border-[var(--termi-border)] pt-2 text-[10.5px] text-[var(--termi-text-muted)]">
        <button
          type="button"
          onClick={() => {
            closePopover();
            onOpenAiSettings();
          }}
          className="hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
        >
          Configure AI…
        </button>
        <span style={{ fontFamily: "var(--termi-font-mono)" }}>?? + space</span>
      </div>
    </div>
  );
}
