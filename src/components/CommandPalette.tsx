import { useEffect, useMemo, useRef, useState } from "react";

export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  actions: PaletteAction[];
  solidSurface: boolean;
  fontFamily: string;
  onClose: () => void;
}

export function CommandPalette({
  open,
  actions,
  solidSurface,
  fontFamily,
  onClose,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        (a.hint && a.hint.toLowerCase().includes(q))
    );
  }, [actions, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${activeIndex}"]`
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, filtered.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        window.requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
        });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const runSelected = (action?: PaletteAction) => {
    if (!action) return;
    onClose();
    action.run();
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
    });
  };

  return (
    <div
      className="termi-no-drag fixed inset-0 z-50 flex items-start justify-center pt-[72px]"
      style={{ backgroundColor: "var(--termi-scrim-subtle)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="termi-popover-in flex w-[min(460px,calc(100vw-32px))] flex-col overflow-hidden rounded-md border border-[var(--termi-border-strong)] text-[var(--termi-text)]"
        style={
          {
            "--termi-popover-origin": "top center",
            backgroundColor: solidSurface
              ? "var(--termi-chrome-solid)"
              : "var(--termi-overlay-bg)",
            backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
            backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
            WebkitBackdropFilter: solidSurface
              ? "none"
              : "var(--termi-glass-blur)",
            boxShadow: "var(--termi-popover-shadow)",
          } as React.CSSProperties
        }
      >
        <input
          ref={inputRef}
          type="text"
          placeholder="Type a command…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveIndex((i) =>
                filtered.length ? (i + 1) % filtered.length : 0
              );
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveIndex((i) =>
                filtered.length ? (i - 1 + filtered.length) % filtered.length : 0
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              runSelected(filtered[activeIndex]);
            }
          }}
          className="h-10 w-full border-b border-[var(--termi-border)] bg-transparent px-3 text-[12.5px] text-[var(--termi-text)] placeholder:text-[var(--termi-text-muted)] focus:outline-none"
        />

        <div ref={listRef} role="listbox" aria-label="Commands" className="max-h-[300px] overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <p className="px-2 py-3 text-center text-[11.5px] text-[var(--termi-text-muted)]">
              No matching commands
            </p>
          ) : (
            filtered.map((action, idx) => {
              const active = idx === activeIndex;
              return (
                <button
                  key={action.id}
                  data-palette-index={idx}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => runSelected(action)}
                  className="flex h-8 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12px] transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                  style={{
                    backgroundColor: active
                      ? "var(--termi-tab-active)"
                      : "transparent",
                    color: active
                      ? "var(--termi-text)"
                      : "var(--termi-text-muted)",
                  }}
                >
                  <span className="truncate">{action.label}</span>
                  {action.hint && (
                    <span
                      className="shrink-0 truncate text-[10.5px] opacity-75"
                      style={{
                        fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
                      }}
                    >
                      {action.hint}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--termi-border)] px-3 py-1.5 text-[10.5px] text-[var(--termi-text-muted)]">
          <span className="truncate tabular-nums">
            {filtered.length} {filtered.length === 1 ? "command" : "commands"}
          </span>
          <span className="shrink-0 tabular-nums">↑↓ · Enter · Esc</span>
        </div>
      </div>
    </div>
  );
}
