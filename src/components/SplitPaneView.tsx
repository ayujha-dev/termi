import { memo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  clampRatio,
  useTabsStore,
  type PaneNode,
} from "../stores/tabsStore";
import { TerminalPane } from "./TerminalPane";

interface SplitPaneViewProps {
  tabId: string;
  node: PaneNode;
  activePaneId: string;
  isTabActive: boolean;
  isSplit?: boolean;
}

export const SplitPaneView = memo(function SplitPaneView({
  tabId,
  node,
  activePaneId,
  isTabActive,
  isSplit = false,
}: SplitPaneViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const updateSplitRatio = useTabsStore((s) => s.updateSplitRatio);
  const setResizingPane = useTabsStore((s) => s.setResizingPane);

  if (node.type === "leaf") {
    return (
      <TerminalPane
        tabId={tabId}
        pane={node}
        isTabActive={isTabActive}
        isPaneFocused={node.paneId === activePaneId}
        showFocusRing={isSplit}
      />
    );
  }

  const isVertical = node.direction === "vertical";

  const handleDividerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setIsDragging(true);
    setResizingPane(true);

    const onMove = (moveEvent: PointerEvent) => {
      const nextRatio = isVertical
        ? (moveEvent.clientX - rect.left) / rect.width
        : (moveEvent.clientY - rect.top) / rect.height;
      updateSplitRatio(tabId, node.id, clampRatio(nextRatio));
    };

    const onUp = () => {
      setIsDragging(false);
      setResizingPane(false);
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
    };

    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  };

  const ratioPct = Math.round(node.ratio * 100);

  const handleDividerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.08 : 0.03;
    const decKey = isVertical ? "ArrowLeft" : "ArrowUp";
    const incKey = isVertical ? "ArrowRight" : "ArrowDown";
    if (e.key === decKey) {
      e.preventDefault();
      updateSplitRatio(tabId, node.id, clampRatio(node.ratio - step));
    } else if (e.key === incKey) {
      e.preventDefault();
      updateSplitRatio(tabId, node.id, clampRatio(node.ratio + step));
    } else if (e.key === "Home") {
      e.preventDefault();
      updateSplitRatio(tabId, node.id, 0.5);
    }
  };

  return (
    <div
      ref={containerRef}
      className={`flex h-full w-full min-h-0 min-w-0 ${
        isVertical ? "flex-row" : "flex-col"
      }`}
    >
      <div
        className="min-h-0 min-w-0 overflow-hidden"
        style={{
          flex: `${node.ratio} 1 0%`,
        }}
      >
        <SplitPaneView
          tabId={tabId}
          node={node.first}
          activePaneId={activePaneId}
          isTabActive={isTabActive}
          isSplit
        />
      </div>

      {/* Rendered hairline stays 1 px while the invisible hit area spans 9 px. */}
      <div
        role="separator"
        tabIndex={0}
        aria-label="Resize pane"
        aria-orientation={isVertical ? "vertical" : "horizontal"}
        aria-valuemin={15}
        aria-valuemax={85}
        aria-valuenow={ratioPct}
        onPointerDown={handleDividerPointerDown}
        onDoubleClick={() => updateSplitRatio(tabId, node.id, 0.5)}
        onKeyDown={handleDividerKeyDown}
        className={`group relative shrink-0 transition-colors duration-150 focus-visible:outline-none ${
          isVertical
            ? "h-full w-px cursor-col-resize"
            : "h-px w-full cursor-row-resize"
        } ${
          isDragging
            ? "bg-[var(--termi-divider-hover)]"
            : "bg-[var(--termi-border)] hover:bg-[var(--termi-divider-hover)] focus-visible:bg-[var(--termi-divider-hover)]"
        }`}
      >
        <div
          aria-hidden="true"
          className={`absolute z-20 ${
            isVertical
              ? "inset-y-0 -left-1 w-[9px]"
              : "inset-x-0 -top-1 h-[9px]"
          }`}
        />
      </div>

      <div
        className="min-h-0 min-w-0 overflow-hidden"
        style={{
          flex: `${1 - node.ratio} 1 0%`,
        }}
      >
        <SplitPaneView
          tabId={tabId}
          node={node.second}
          activePaneId={activePaneId}
          isTabActive={isTabActive}
          isSplit
        />
      </div>
    </div>
  );
});
