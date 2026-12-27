import type { DialectHintEvent } from "../lib/ipc";

interface DialectHintProps {
  hint: DialectHintEvent | null;
  solidSurface: boolean;
  fontFamily: string;
}

export function DialectHint({ hint, solidSurface, fontFamily }: DialectHintProps) {
  if (!hint) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed bottom-3 left-3 z-40 max-w-[min(460px,calc(100vw-24px))] truncate rounded-md border border-[var(--termi-border-strong)] px-2.5 py-1 text-[11px] text-[var(--termi-text-muted)]"
      style={{
        fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
        backgroundColor: solidSurface
          ? "var(--termi-chrome-solid)"
          : "var(--termi-overlay-bg)",
        backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
        backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
        WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
        boxShadow: "var(--termi-popover-shadow)",
      }}
    >
      <span className="text-[var(--termi-text)]">{hint.rewritten}</span>
      <span aria-hidden="true" className="mx-1.5 opacity-60">
        ←
      </span>
      <span className="opacity-80">{hint.original}</span>
    </div>
  );
}
