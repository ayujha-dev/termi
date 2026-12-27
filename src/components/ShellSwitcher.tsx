import { useEffect, useRef, useState } from "react";
import type { ShellInfo } from "../lib/ipc";

export interface ShellMenuPosition {
  left: number;
  top: number;
}

interface ShellSwitcherProps {
  open: boolean;
  position: ShellMenuPosition;
  mode: "switch" | "new-tab";
  shells: ShellInfo[];
  currentShellId?: string;
  activeCwd?: string;
  solidSurface: boolean;
  fontFamily: string;
  onClose: () => void;
  onSelectShell: (shellId: string, cwd?: string) => void;
  onNewTabInCwd?: () => void;
}

function shortCwd(cwd?: string): string {
  if (!cwd || cwd === "~") return "~";
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…/${parts.slice(-2).join("/")}`;
}

export function ShellSwitcher({
  open,
  position,
  mode,
  shells,
  currentShellId,
  activeCwd,
  solidSurface,
  fontFamily,
  onClose,
  onSelectShell,
  onNewTabInCwd,
}: ShellSwitcherProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const actions = (() => {
    const list: Array<{
      id: string;
      label: string;
      subtitle?: string;
      isCurrent?: boolean;
      run: () => void;
    }> = [];

    if (mode === "new-tab" && onNewTabInCwd) {
      list.push({
        id: "__inherit_cwd__",
        label: `New tab in ${shortCwd(activeCwd)}`,
        subtitle: "default shell",
        run: () => onNewTabInCwd(),
      });
    }

    for (const sh of shells) {
      list.push({
        id: sh.id,
        label: sh.label,
        subtitle: sh.isDefault ? "default" : undefined,
        isCurrent: mode === "switch" && sh.id === currentShellId,
        run: () =>
          onSelectShell(
            sh.id,
            mode === "new-tab" && activeCwd && activeCwd !== "~"
              ? activeCwd
              : undefined
          ),
      });
    }

    return list;
  })();

  useEffect(() => {
    if (!open) return;
    const currentIdx = actions.findIndex((a) => a.isCurrent);
    setSelectedIndex(currentIdx >= 0 ? currentIdx : 0);
    const id = window.requestAnimationFrame(() => {
      containerRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, currentShellId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        onClose();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [open, onClose]);

  if (!open) return null;

  const clampedLeft = Math.max(
    10,
    Math.min(position.left, window.innerWidth - 230)
  );

  const closeAndRefocus = () => {
    onClose();
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeAndRefocus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (actions.length === 0) return;
      setSelectedIndex((i) => (i + 1) % actions.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (actions.length === 0) return;
      setSelectedIndex((i) => (i - 1 + actions.length) % actions.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = actions[selectedIndex];
      if (target) {
        target.run();
        closeAndRefocus();
      }
    }
  };

  return (
    <div
      ref={containerRef}
      role="menu"
      tabIndex={-1}
      aria-label={mode === "switch" ? "Switch shell" : "New tab options"}
      onKeyDown={handleKeyDown}
      className="termi-no-drag termi-popover-in fixed z-40 w-[220px] overflow-hidden rounded-md border border-[var(--termi-border-strong)] p-1 focus:outline-none"
      style={
        {
          left: clampedLeft,
          top: position.top,
          "--termi-popover-origin": "top left",
          backgroundColor: solidSurface
            ? "var(--termi-chrome-solid)"
            : "var(--termi-overlay-bg)",
          backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
          backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
          WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
          boxShadow: "var(--termi-popover-shadow)",
        } as React.CSSProperties
      }
    >
      <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--termi-text-muted)]">
        {mode === "switch" ? "Switch tab shell" : "New tab"}
      </div>

      {actions.length === 0 ? (
        <div className="px-2 py-2 text-[11.5px] text-[var(--termi-text-muted)]">
          No shells detected
        </div>
      ) : (
        actions.map((action, index) => {
          const isSelected = index === selectedIndex;
          return (
            <div key={action.id}>
              {mode === "new-tab" && index === 1 && (
                <div className="my-1 border-t border-[var(--termi-border)]" />
              )}
              <button
                type="button"
                role="menuitem"
                onMouseEnter={() => setSelectedIndex(index)}
                onClick={() => {
                  action.run();
                  closeAndRefocus();
                }}
                className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] ${
                  isSelected
                    ? "bg-[var(--termi-tab-active)] text-[var(--termi-text)]"
                    : "text-[var(--termi-text-muted)] hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)]"
                }`}
              >
                <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                  {action.isCurrent ? (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                    >
                      <path
                        d="M3.25 8.5L6.5 11.75L12.75 4.75"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : action.id === "__inherit_cwd__" ? (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                      className="opacity-70"
                    >
                      <path
                        d="M2.25 4.25C2.25 3.69772 2.69772 3.25 3.25 3.25H6.2L7.5 4.75H12.75C13.3023 4.75 13.75 5.19772 13.75 5.75V11.75C13.75 12.3023 13.3023 12.75 12.75 12.75H3.25C2.69772 12.75 2.25 12.3023 2.25 11.75V4.25Z"
                        stroke="currentColor"
                        strokeWidth="1.25"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                      className="opacity-65"
                    >
                      <path
                        d="M3.5 5L6.5 8L3.5 11M8 11H12.5"
                        stroke="currentColor"
                        strokeWidth="1.3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </span>
                <span
                  className="min-w-0 flex-1 truncate"
                  style={
                    action.id === "__inherit_cwd__"
                      ? {
                          fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
                          fontSize: "11.5px",
                        }
                      : undefined
                  }
                >
                  {action.label}
                </span>
                {action.subtitle && (
                  <span className="shrink-0 text-[10.5px] text-[var(--termi-text-muted)]">
                    {action.subtitle}
                  </span>
                )}
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}
