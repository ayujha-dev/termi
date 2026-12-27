import { useEffect, useMemo, useRef, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  cdToDirectory,
  listDirectories,
  type DirectoryEntry,
  type ListDirectoriesResult,
} from "../lib/ipc";

interface DirectoryDropdownProps {
  open: boolean;
  onClose: () => void;
  anchorAlign: "left" | "right";
  initialCwd: string;
  ptyId: string | null;
  isRemote: boolean;
  solidSurface: boolean;
  fontFamily: string;
  onNotice: (message: string) => void;
}

interface FlatItem {
  group: "Parent" | "Siblings" | "Children";
  entry: DirectoryEntry;
}

function renderHighlighted(text: string, query: string) {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <span className="font-semibold text-[var(--termi-text)]">
        {text.slice(idx, idx + q.length)}
      </span>
      {text.slice(idx + q.length)}
    </>
  );
}

export function DirectoryDropdown({
  open,
  onClose,
  anchorAlign,
  initialCwd,
  ptyId,
  isRemote,
  solidSurface,
  fontFamily,
  onNotice,
}: DirectoryDropdownProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [data, setData] = useState<ListDirectoriesResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!open) return;
    setFilter("");
    setActiveIndex(0);
    const id = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    if (!open || isRemote) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    listDirectories(initialCwd, filter.trim() || undefined, showHidden)
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setActiveIndex(0);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          const msg =
            typeof err === "object" && err && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err);
          setError(msg);
          setData(null);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, initialCwd, filter, showHidden, isRemote]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [open, onClose]);

  const items = useMemo<FlatItem[]>(() => {
    if (!data) return [];
    const list: FlatItem[] = [];
    if (data.parent) {
      list.push({ group: "Parent", entry: data.parent });
    }
    for (const entry of data.siblings) {
      list.push({ group: "Siblings", entry });
    }
    for (const entry of data.children) {
      list.push({ group: "Children", entry });
    }
    return list;
  }, [data]);

  const closeAndRefocus = () => {
    onClose();
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
    });
  };

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-dir-index="${activeIndex}"]`
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, items.length]);

  const handleSelect = async (entry: DirectoryEntry) => {
    if (!ptyId) {
      closeAndRefocus();
      return;
    }

    try {
      const res = await cdToDirectory(ptyId, entry.path);
      if (res.executed) {
        closeAndRefocus();
        return;
      }
      if (res.copiedPath) {
        await writeText(res.copiedPath).catch(() => {});
      }
      const label =
        res.reason === "command_running"
          ? "Shell busy — copied path"
          : res.reason === "alt_screen_active"
            ? "TUI active — copied path"
            : res.reason === "preview_mode"
              ? "Preview mode — copied path"
              : "Remote session — copied path";
      onNotice(label);
      closeAndRefocus();
    } catch {
      onNotice("Could not change directory");
      closeAndRefocus();
    }
  };

  if (!open) return null;

  const sections: Array<{
    group: FlatItem["group"];
    rows: Array<{ item: FlatItem; index: number }>;
  }> = [];
  let cursor = 0;
  for (const group of ["Parent", "Siblings", "Children"] as const) {
    const rows = items
      .filter((i) => i.group === group)
      .map((item) => ({ item, index: cursor++ }));
    if (rows.length > 0) sections.push({ group, rows });
  }

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Directory navigator"
      className="termi-no-drag termi-popover-in fixed top-[42px] z-50 w-[360px] max-w-[calc(100vw-20px)] overflow-hidden rounded-md border border-[var(--termi-border-strong)] text-[12px]"
      style={
        {
          [anchorAlign]: 10,
          "--termi-popover-origin":
            anchorAlign === "left" ? "top left" : "top right",
          backgroundColor: solidSurface
            ? "var(--termi-chrome-solid)"
            : "var(--termi-overlay-bg)",
          backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
          backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
          WebkitBackdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
          boxShadow: "var(--termi-popover-shadow)",
        } as React.CSSProperties
      }
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          closeAndRefocus();
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          if (items.length > 0) {
            setActiveIndex((i) => (i + 1) % items.length);
          }
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          if (items.length > 0) {
            setActiveIndex((i) => (i - 1 + items.length) % items.length);
          }
        } else if (e.key === "Enter" && items[activeIndex]) {
          e.preventDefault();
          void handleSelect(items[activeIndex].entry);
        }
      }}
    >
      <div className="flex items-center gap-2 border-b border-[var(--termi-border)] px-3 py-2">
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0 text-[var(--termi-text-muted)]"
        >
          <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.25" />
          <path d="M10.5 10.5L13.75 13.75" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter folders…"
          disabled={isRemote}
          className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--termi-text)] placeholder:text-[var(--termi-text-muted)] focus:outline-none"
          style={{
            fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
          }}
        />
        <button
          type="button"
          onClick={() => setShowHidden((v) => !v)}
          title="Toggle hidden folders"
          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10.5px] transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] ${
            showHidden
              ? "border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] text-[var(--termi-text)]"
              : "border-[var(--termi-border)] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)]"
          }`}
        >
          .*
        </button>
      </div>

      <div ref={listRef} className="max-h-[340px] overflow-y-auto p-1">
        {isRemote ? (
          <p className="px-2.5 py-4 text-[11.5px] text-[var(--termi-text-muted)]">
            Remote session detected. Local directory browsing is disabled.
          </p>
        ) : error ? (
          <p className="px-2.5 py-3 text-[11.5px] text-[var(--termi-text-muted)]">
            {error}
          </p>
        ) : loading && !data ? (
          <p className="px-2.5 py-3 text-[11.5px] text-[var(--termi-text-muted)]">
            Reading folders…
          </p>
        ) : sections.length === 0 ? (
          <p className="px-2.5 py-3 text-[11.5px] text-[var(--termi-text-muted)]">
            No matching folders
          </p>
        ) : (
          sections.map(({ group, rows }) => (
            <div key={group} className="mb-1.5 last:mb-0">
              <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--termi-text-muted)]">
                {group}
              </div>
              {rows.map(({ item, index }) => {
                const selected = index === activeIndex;
                return (
                  <button
                    key={`${group}:${item.entry.path}`}
                    data-dir-index={index}
                    type="button"
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => void handleSelect(item.entry)}
                    className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] ${
                      selected
                        ? "bg-[var(--termi-tab-active)] text-[var(--termi-text)]"
                        : "text-[var(--termi-text-muted)] hover:bg-[var(--termi-tab-hover)]"
                    }`}
                  >
                    <span
                      className="min-w-0 flex-1 truncate text-[11.5px]"
                      style={{
                        fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, monospace`,
                      }}
                    >
                      {group === "Parent" ? (
                        <>.. ({renderHighlighted(item.entry.name, filter)})</>
                      ) : (
                        renderHighlighted(item.entry.name, filter)
                      )}
                    </span>
                    {item.entry.isGitRepo && (
                      <span
                        className={`shrink-0 rounded border px-1.5 py-px font-mono text-[10px] ${
                          selected
                            ? "border-[var(--termi-border-strong)] text-[var(--termi-text)]"
                            : "border-[var(--termi-border)] text-[var(--termi-text-muted)]"
                        }`}
                      >
                        git
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))
        )}

        {data?.truncated && (
          <p className="px-2 pt-1 text-[10.5px] text-[var(--termi-text-muted)]">
            Showing first 200 folders per section. Type to filter.
          </p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-[var(--termi-border)] px-3 py-1.5 text-[10.5px] text-[var(--termi-text-muted)]">
        <span className="truncate pr-2 font-mono">{data?.current.path ?? initialCwd}</span>
        <span className="shrink-0 tabular-nums">↑↓ · Enter · Esc</span>
      </div>
    </div>
  );
}
