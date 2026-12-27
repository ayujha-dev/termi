import { useCallback, useEffect, useRef, useState } from "react";
import {
  confirmPendingCommand,
  type ConfirmDecision,
  type DialectConfirmEvent,
} from "../lib/ipc";

interface DialectConfirmBarProps {
  event: DialectConfirmEvent | null;
  solidSurface: boolean;
  fontFamily: string;
  onDismiss: () => void;
  onNotice: (message: string) => void;
}

export function DialectConfirmBar({
  event,
  solidSurface,
  fontFamily,
  onDismiss,
  onNotice,
}: DialectConfirmBarProps) {
  const [busy, setBusy] = useState<ConfirmDecision | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const runBtnRef = useRef<HTMLButtonElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  const isDestructive = event?.safety === "destructive";

  const handleDecision = useCallback(
    async (decision: ConfirmDecision) => {
      if (!event) return;
      setBusy(decision);
      try {
        await confirmPendingCommand(event.confirmationId, decision);
        onDismiss();
      } catch (err) {
        const msg =
          typeof err === "object" && err && "message" in err
            ? String((err as { message: unknown }).message)
            : "Confirmation expired";
        onNotice(msg);
        onDismiss();
      } finally {
        setBusy(null);
        window.requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
        });
      }
    },
    [event, onDismiss, onNotice]
  );

  // Move focus into the bar when it opens; default to Cancel on destructive commands.
  useEffect(() => {
    if (!event) return;
    const id = window.requestAnimationFrame(() => {
      if (isDestructive) {
        cancelBtnRef.current?.focus();
      } else {
        runBtnRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(id);
  }, [event, isDestructive]);

  // Escape always cancels while the confirmation bar is open.
  useEffect(() => {
    if (!event) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        void handleDecision("cancel");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [event, handleDecision]);

  if (!event) return null;

  const monoStyle = {
    fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
  };

  const handleBarKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const buttons = Array.from(
      dialogRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []
    );
    if (buttons.length === 0) return;
    e.preventDefault();
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const delta = e.key === "ArrowRight" ? 1 : -1;
    const nextIdx = (idx + delta + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
  };

  return (
    <div
      ref={dialogRef}
      role="alertdialog"
      aria-label="Confirm translated command"
      onKeyDown={handleBarKeyDown}
      className="termi-no-drag termi-popover-in absolute right-3 bottom-3 left-3 z-40 mx-auto max-w-[680px] rounded-md border px-3 py-2.5 text-[12px] text-[var(--termi-text)]"
      style={
        {
          "--termi-popover-origin": "bottom center",
          backgroundColor: solidSurface
            ? "var(--termi-chrome-solid)"
            : "var(--termi-overlay-bg)",
          backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
          borderColor: isDestructive
            ? "var(--termi-amber-border)"
            : "var(--termi-border-strong)",
          backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
          WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
          boxShadow: "var(--termi-popover-shadow)",
        } as React.CSSProperties
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className="rounded border px-1.5 py-0.5 text-[10.5px] font-medium capitalize"
            style={
              isDestructive
                ? {
                    backgroundColor: "var(--termi-amber-bg)",
                    borderColor: "var(--termi-amber-border)",
                    color: "var(--termi-amber-text)",
                  }
                : {
                    backgroundColor: "var(--termi-pill-bg)",
                    borderColor: "var(--termi-border)",
                    color: "var(--termi-text-muted)",
                  }
            }
          >
            {event.safety}
          </span>
          <span className="text-[11.5px] text-[var(--termi-text-muted)]">
            {event.explanation || "Confirm translated command before running"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            ref={runBtnRef}
            type="button"
            disabled={busy !== null}
            onClick={() => void handleDecision("run_translated")}
            className="h-6 rounded-md border px-2.5 text-[11.5px] font-medium transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-50"
            style={
              isDestructive
                ? {
                    backgroundColor: "var(--termi-amber-bg)",
                    borderColor: "var(--termi-amber-border)",
                    color: "var(--termi-amber-text)",
                  }
                : {
                    backgroundColor: "var(--termi-tab-active)",
                    borderColor: "var(--termi-border-strong)",
                    color: "var(--termi-text)",
                  }
            }
          >
            {busy === "run_translated" ? "Running…" : "Run"}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleDecision("run_raw")}
            className="h-6 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2 text-[11.5px] text-[var(--termi-text-muted)] transition-colors hover:border-[var(--termi-border-strong)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-50"
          >
            Run Raw
          </button>
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={busy !== null}
            onClick={() => void handleDecision("cancel")}
            className="h-6 rounded-md px-2 text-[11.5px] text-[var(--termi-text-muted)] transition-colors hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
      </div>

      <div
        className="mt-2 flex flex-col gap-1 rounded border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2.5 py-1.5 text-[11.5px]"
        style={monoStyle}
      >
        <div className="truncate text-[var(--termi-text-muted)]" title={event.original}>
          {event.original}
        </div>
        <div className="flex items-center gap-1.5 truncate text-[var(--termi-text)]" title={event.rewritten}>
          <span aria-hidden="true" className="text-[var(--termi-text-muted)]">
            →
          </span>
          <span className="truncate">{event.rewritten}</span>
        </div>
      </div>
    </div>
  );
}
