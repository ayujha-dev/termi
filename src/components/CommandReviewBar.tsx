import { useEffect, useRef, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  suggestCommand,
  writePty,
  type PromptState,
  type RiskLevel,
  type ShellKind,
} from "../lib/ipc";
import { useConfigStore } from "../stores/configStore";
import { useOrbStore } from "../stores/orbStore";
import { IconCheck, IconChevronDown, IconCopy, IconShield } from "./icons";

interface CommandReviewBarProps {
  paneId: string | null;
  ptyId: string | null;
  cwd: string;
  shellId: string;
  promptState: PromptState;
  inAltScreen: boolean;
  solidSurface: boolean;
  fontFamily: string;
  onNotice: (message: string) => void;
}

const encoder = new TextEncoder();

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function riskBadgeStyle(level: RiskLevel): React.CSSProperties {
  if (level === "CRITICAL" || level === "DANGEROUS") {
    return {
      color: "var(--termi-live-danger)",
      backgroundColor: "var(--termi-danger-bg)",
      borderColor: "var(--termi-danger-border)",
    };
  }
  if (level === "MODERATE") {
    return {
      color: "var(--termi-amber-text)",
      backgroundColor: "var(--termi-amber-bg)",
      borderColor: "var(--termi-amber-border)",
    };
  }
  return {
    color: "var(--termi-text-muted)",
    backgroundColor: "var(--termi-pill-bg)",
    borderColor: "var(--termi-border)",
  };
}

export function CommandReviewBar({
  paneId,
  ptyId,
  cwd,
  shellId,
  promptState,
  inAltScreen,
  solidSurface,
  fontFamily,
  onNotice,
}: CommandReviewBarProps) {
  const pending = useOrbStore((s) =>
    paneId ? (s.pendingByPane[paneId] ?? null) : null
  );
  const focusReviewNonce = useOrbStore((s) => s.focusReviewNonce);
  const setPending = useOrbStore((s) => s.setPending);
  const cancelSuggest = useOrbStore((s) => s.cancelSuggest);
  const setActivity = useOrbStore((s) => s.setActivity);
  const fireSignal = useOrbStore((s) => s.fireSignal);

  const os = useConfigStore((s) => s.platform.os);
  const shells = useConfigStore((s) => s.shells);

  const [copied, setCopied] = useState(false);
  const [showViolations, setShowViolations] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  const lastFocusNonceRef = useRef(0);

  useEffect(() => {
    setShowViolations(false);
  }, [pending?.requestId]);

  useEffect(() => {
    if (!pending || focusReviewNonce <= lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusReviewNonce;
    window.requestAnimationFrame(() => {
      const btn = barRef.current?.querySelector<HTMLButtonElement>(
        "button:not(:disabled)"
      );
      btn?.focus();
    });
  }, [focusReviewNonce, pending]);

  useEffect(() => {
    if (!pending || !paneId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && barRef.current?.contains(document.activeElement)) {
        e.preventDefault();
        setPending(paneId, null);
        window.requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pending, paneId, setPending]);

  if (!pending || !paneId) return null;

  const dismiss = () => {
    setPending(paneId, null);
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
    });
  };

  const resolvedShell: ShellKind =
    shells.find((s) => s.id === shellId)?.kind ??
    (os === "windows" ? "pwsh" : "zsh");

  const handleRetry = async () => {
    if (pending.status !== "error") return;
    const requestId =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setPending(paneId, {
      status: "loading",
      requestId,
      trigger: pending.trigger,
      model: pending.model,
      intent: pending.intent,
      failedCommand: pending.failedCommand,
    });
    setActivity("thinking", "suggest");
    try {
      const suggestion = await suggestCommand({
        requestId,
        trigger: pending.trigger,
        intent: pending.intent,
        failedCommand: pending.failedCommand,
        shell: resolvedShell,
        cwd: cwd || "~",
      });
      setPending(paneId, {
        status: "ready",
        requestId,
        trigger: pending.trigger,
        model: pending.model,
        suggestion,
      });
      setActivity("success", null);
      fireSignal("pulse");
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : "Request failed";
      setPending(paneId, {
        status: "error",
        requestId,
        trigger: pending.trigger,
        model: pending.model,
        intent: pending.intent,
        failedCommand: pending.failedCommand,
        error: msg,
      });
      setActivity("error", null);
      fireSignal("tilt");
    }
  };

  const overlayStyle: React.CSSProperties = {
    "--termi-popover-origin": "bottom center",
    backgroundColor: solidSurface
      ? "var(--termi-chrome-solid)"
      : "var(--termi-overlay-bg)",
    backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
    backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
    WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
    boxShadow: "var(--termi-popover-shadow)",
  } as React.CSSProperties;

  if (pending.status === "loading") {
    return (
      <div
        ref={barRef}
        role="region"
        aria-label="Command suggestion"
        className="termi-popover-in termi-no-drag absolute bottom-4 left-1/2 z-50 flex w-[min(640px,calc(100%-32px))] -translate-x-1/2 items-center justify-between gap-3 rounded-[10px] border border-[var(--termi-border-strong)] p-3 text-[12px] text-[var(--termi-text)]"
        style={overlayStyle}
      >
        <span className="truncate text-[var(--termi-text-muted)]">
          Asking <span style={{ fontFamily: "var(--termi-font-mono)" }}>{pending.model}</span>…
        </span>
        <button
          type="button"
          onClick={() => void cancelSuggest(paneId)}
          className="h-7 shrink-0 rounded-md border border-[var(--termi-border)] px-2.5 text-[11.5px] text-[var(--termi-text-muted)] hover:border-[var(--termi-border-strong)] hover:text-[var(--termi-text)]"
        >
          Cancel
        </button>
      </div>
    );
  }

  if (pending.status === "error") {
    return (
      <div
        ref={barRef}
        role="region"
        aria-label="Command suggestion"
        className="termi-popover-in termi-no-drag absolute bottom-4 left-1/2 z-50 flex w-[min(640px,calc(100%-32px))] -translate-x-1/2 items-center justify-between gap-3 rounded-[10px] border border-[var(--termi-amber-border)] p-3 text-[12px] text-[var(--termi-text)]"
        style={overlayStyle}
      >
        <span className="min-w-0 flex-1 truncate text-[var(--termi-amber-text)]">
          {pending.error}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleRetry()}
            className="h-7 rounded-md border border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] px-2.5 text-[11.5px] font-medium hover:bg-[var(--termi-pill-hover)]"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={dismiss}
            className="h-7 rounded-md border border-[var(--termi-border)] px-2.5 text-[11.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)]"
          >
            Dismiss
          </button>
        </div>
      </div>
    );
  }

  const { suggestion } = pending;
  const promptReady = promptState === "prompt" || promptState === "input";
  const controlUnsafe = hasControlChars(suggestion.command);
  const canStage =
    Boolean(ptyId) &&
    suggestion.canInsert &&
    !controlUnsafe &&
    promptReady &&
    !inAltScreen;

  let disabledReason: string | undefined;
  if (!ptyId) disabledReason = "No active terminal session";
  else if (suggestion.risk.isBlocked) disabledReason = "Blocked: critical risk";
  else if (suggestion.secrets.length > 0)
    disabledReason = "Disabled: command contains a credential";
  else if (controlUnsafe)
    disabledReason = "Disabled: contains control characters or newlines";
  else if (inAltScreen) disabledReason = "Disabled while full-screen TUI is active";
  else if (!promptReady) disabledReason = "Disabled while a command is running";

  // Hard safety rule: Insert writes raw bytes only — NEVER appends \r or \n.
  const handleInsert = async () => {
    if (!canStage || !ptyId) return;
    if (hasControlChars(suggestion.command)) return;
    try {
      await writePty(ptyId, encoder.encode(suggestion.command));
      fireSignal("pulse");
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "Failed to insert command");
    } finally {
      // Always dismiss on Insert.
      dismiss();
    }
  };

  const handleCopy = async () => {
    const textToCopy =
      suggestion.secrets.length > 0
        ? suggestion.secrets.map((s) => `${s.secretType}: ${s.masked}`).join("\n")
        : suggestion.command;
    try {
      await writeText(textToCopy);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      onNotice("Failed to copy command");
    }
  };

  return (
    <div
      ref={barRef}
      role="region"
      aria-label="Command suggestion"
      className="termi-popover-in termi-no-drag absolute bottom-4 left-1/2 z-50 flex w-[min(640px,calc(100%-32px))] -translate-x-1/2 flex-col gap-2 rounded-[10px] border border-[var(--termi-border-strong)] p-3 text-[12px] text-[var(--termi-text)]"
      style={overlayStyle}
    >
      {/* Row 1: risk pill, summary, expandable violations */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium tracking-[0.02em]"
            style={riskBadgeStyle(suggestion.risk.level)}
          >
            <IconShield size={11} />
            {suggestion.risk.level}
          </span>
          <span className="truncate text-[11.5px] text-[var(--termi-text-muted)]">
            {suggestion.summary}
          </span>
        </div>
        {suggestion.risk.violations.length > 0 && (
          <button
            type="button"
            aria-expanded={showViolations}
            onClick={() => setShowViolations((v) => !v)}
            className="flex shrink-0 items-center gap-1 text-[10.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)]"
          >
            <span>{suggestion.risk.violations.length} check(s)</span>
            <IconChevronDown
              size={12}
              style={{
                transform: showViolations ? "rotate(180deg)" : "rotate(0deg)",
                transition: "transform 120ms ease-out",
              }}
            />
          </button>
        )}
      </div>

      {showViolations && suggestion.risk.violations.length > 0 && (
        <ul className="flex flex-col gap-1 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2.5 py-1.5 text-[11px] text-[var(--termi-text-muted)]">
          {suggestion.risk.violations.map((v, idx) => (
            <li key={`${v.ruleId}-${idx}`} className="flex items-start gap-2">
              <span
                className="shrink-0 text-[10px]"
                style={{ fontFamily: "var(--termi-font-mono)" }}
              >
                {v.ruleId}
              </span>
              <span>{v.message}</span>
            </li>
          ))}
        </ul>
      )}

      {/* Row 2: command preview + secret warning */}
      <pre
        className="select-text whitespace-pre-wrap break-all rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2.5 py-2 text-[12px] text-[var(--termi-text)]"
        style={{
          fontFamily: `"${fontFamily}", var(--termi-font-mono)`,
        }}
      >
        {suggestion.command}
      </pre>

      {suggestion.secrets.length > 0 && (
        <p className="text-[11px] text-[var(--termi-live-danger)]">
          Contains a credential:{" "}
          <span style={{ fontFamily: "var(--termi-font-mono)" }}>
            {suggestion.secrets.map((s) => s.masked).join(", ")}
          </span>{" "}
          — insertion disabled.
        </p>
      )}

      {/* Row 3: flags breakdown + notes */}
      {(suggestion.flagsBreakdown.length > 0 || suggestion.notes) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {suggestion.flagsBreakdown.map((f, idx) => (
            <span
              key={`${f.flag}-${idx}`}
              className="rounded border border-[var(--termi-border)] bg-[var(--termi-kbd-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--termi-text-muted)]"
            >
              <span
                className="text-[var(--termi-text)]"
                style={{ fontFamily: "var(--termi-font-mono)" }}
              >
                {f.flag}
              </span>
              {f.description ? ` — ${f.description}` : ""}
            </span>
          ))}
          {suggestion.notes && (
            <span className="text-[10.5px] text-[var(--termi-text-muted)]">
              {suggestion.notes}
            </span>
          )}
        </div>
      )}

      {/* Row 4: actions (NO Execute button anywhere) */}
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="truncate text-[10.5px] text-[var(--termi-text-muted)]">
          {disabledReason ?? "Review in prompt and press Enter yourself."}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={!canStage}
            title={disabledReason ?? "Insert raw command into prompt"}
            onClick={() => void handleInsert()}
            className="h-7 rounded-md border border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] px-2.5 text-[11.5px] font-medium text-[var(--termi-text)] transition-colors hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            Insert at prompt
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="flex h-7 items-center gap-1 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2.5 text-[11.5px] text-[var(--termi-text-muted)] hover:border-[var(--termi-border-strong)] hover:text-[var(--termi-text)]"
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          <button
            type="button"
            onClick={dismiss}
            className="h-7 rounded-md px-2 text-[11.5px] text-[var(--termi-text-muted)] hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)]"
          >
            Dismiss
          </button>
        </div>
      </div>
    </div>
  );
}
