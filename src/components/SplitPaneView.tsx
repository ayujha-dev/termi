import { useRef, type PointerEvent as ReactPointerEvent } from "react";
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
}

export function SplitPaneView({
  tabId,
  node,
  activePaneId,
  isTabActive,
}: SplitPaneViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const updateSplitRatio = useTabsStore((s) => s.updateSplitRatio);

  if (node.type === "leaf") {
    return (
      <TerminalPane
        tabId={tabId}
        pane={node}
        isTabActive={isTabActive}
        isPaneFocused={node.paneId === activePaneId}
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

    const onMove = (moveEvent: PointerEvent) => {
      const nextRatio = isVertical
        ? (moveEvent.clientX - rect.left) / rect.width
        : (moveEvent.clientY - rect.top) / rect.height;
      updateSplitRatio(tabId, node.id, clampRatio(nextRatio));
    };

    const onUp = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
    };

    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  };

  const firstPct = `${(node.ratio * 100).toFixed(2)}%`;
  const secondPct = `${((1 - node.ratio) * 100).toFixed(2)}%`;

  return (
    <div
      ref={containerRef}
      className={`flex h-full w-full min-h-0 min-w-0 ${
        isVertical ? "flex-row" : "flex-col"
      }`}
    >
      <div
        className="min-h-0 min-w-0 overflow-hidden"
        style={
          isVertical
            ? { width: firstPct, height: "100%" }
            : { height: firstPct, width: "100%" }
        }
      >
        <SplitPaneView
          tabId={tabId}
          node={node.first}
          activePaneId={activePaneId}
          isTabActive={isTabActive}
        />
      </div>

      <div
        role="separator"
        aria-orientation={isVertical ? "vertical" : "horizontal"}
        onPointerDown={handleDividerPointerDown}
        className={`shrink-0 bg-[var(--termi-border)] transition-colors hover:bg-[var(--termi-border-strong)] ${
          isVertical
            ? "h-full w-px cursor-col-resize"
            : "h-px w-full cursor-row-resize"
        }`}
      />

      <div
        className="min-h-0 min-w-0 overflow-hidden"
        style={
          isVertical
            ? { width: secondPct, height: "100%" }
            : { height: secondPct, width: "100%" }
        }
      >
        <SplitPaneView
          tabId={tabId}
          node={node.second}
          activePaneId={activePaneId}
          isTabActive={isTabActive}
        />
      </div>
    </div>
  );
}
