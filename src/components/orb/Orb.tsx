import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { useConfigStore } from "../../stores/configStore";
import { useGitStore } from "../../stores/gitStore";
import { useOrbStore } from "../../stores/orbStore";
import { OrbActivePanel } from "./OrbActivePanel";
import { OrbDormantPanel } from "./OrbDormantPanel";
import { OrbShaderCanvas, type OrbCue, type OrbHandle } from "./OrbShaderCanvas";
import { ErrorBoundary } from "../ErrorBoundary";

interface OrbProps {
  paneId: string | null;
  ptyId: string | null;
  cwd: string;
  shellId: string;
  isRemote: boolean;
  solidSurface: boolean;
  onOpenAiSettings: () => void;
  onNotice: (message: string) => void;
}

export function Orb({
  paneId,
  ptyId,
  cwd,
  shellId,
  isRemote,
  solidSurface,
  onOpenAiSettings,
  onNotice,
}: OrbProps) {
  const mode = useOrbStore((s) => s.mode);
  const activity = useOrbStore((s) => s.activity);
  const popoverOpen = useOrbStore((s) => s.popoverOpen);
  const signal = useOrbStore((s) => s.signal);
  const signalNonce = useOrbStore((s) => s.signalNonce);
  const toggleMode = useOrbStore((s) => s.toggleMode);
  const openPopover = useOrbStore((s) => s.openPopover);
  const closePopover = useOrbStore((s) => s.closePopover);
  const clearSignal = useOrbStore((s) => s.clearSignal);
  const resolvedTheme = useConfigStore((s) => s.resolvedTheme);

  const hasGitStatus = useGitStore((s) =>
    paneId ? Boolean(s.panes[paneId]?.status) : false
  );
  const gitConflicted = useGitStore((s) =>
    paneId ? (s.panes[paneId]?.status?.conflicted ?? 0) : 0
  );
  const gitBehind = useGitStore((s) =>
    paneId ? (s.panes[paneId]?.status?.behind ?? 0) : 0
  );
  const gitAhead = useGitStore((s) =>
    paneId ? (s.panes[paneId]?.status?.ahead ?? 0) : 0
  );
  const gitDirtyCount = useGitStore((s) => {
    const st = paneId ? s.panes[paneId]?.status : null;
    return st ? st.staged + st.unstaged + st.untracked : 0;
  });
  const driftState = useGitStore((s) =>
    paneId ? s.panes[paneId]?.drift?.state : undefined
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const orbRef = useRef<OrbHandle | null>(null);

  // Escape & outside-click close popover and return focus to terminal.
  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        closePopover();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closePopover();
        window.requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent("termi:focus-terminal"));
        });
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen, closePopover]);

  // Forward one-shot interaction cues into the spring simulation.
  useEffect(() => {
    if (signal === "none") return;
    const cue: OrbCue = signal;
    orbRef.current?.fireCue(cue);
    clearSignal();
  }, [signal, signalNonce, clearSignal]);

  const isActive = mode === "active";
  const isThinking = activity === "thinking";
  const isLight = resolvedTheme === "light";

  let ringKind = 0;
  if (!isActive && hasGitStatus) {
    if (isThinking) {
      ringKind = 1;
    } else if (gitConflicted > 0) {
      ringKind = 2;
    } else if (driftState === "upstream_moved") {
      ringKind = 3;
    } else if (gitBehind > 0) {
      ringKind = 4;
    } else if (gitAhead > 0) {
      ringKind = 5;
    }
  }

  const handleClick = () => {
    if (!popoverOpen) {
      openPopover({ focusInput: isActive });
    } else {
      toggleMode();
    }
  };

  const updatePointer = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
    const y = -(e.clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
    orbRef.current?.setPointer(true, x, y);
  };

  const fallbackRingColor = isActive
    ? null
    : ringKind === 1
      ? "var(--termi-orb-dormant-core)"
      : ringKind === 2
        ? "var(--termi-live-danger)"
        : ringKind === 3
          ? "var(--termi-orb-drift)"
          : ringKind === 4
            ? "var(--termi-orb-drift)"
            : ringKind === 5
              ? "var(--termi-orb-dormant-mid)"
              : null;

  const svgFallback = (
    <div className="relative flex h-[44px] w-[44px] items-center justify-center">
      <svg
        width="44"
        height="44"
        viewBox="0 0 44 44"
        fill="none"
        aria-hidden="true"
        className="relative"
      >
        <defs>
          <radialGradient id="termi-orb-grad-active" cx="38%" cy="32%" r="68%">
            <stop offset="0%" stopColor="var(--termi-orb-active-core)" />
            <stop offset="52%" stopColor="var(--termi-orb-active-mid)" />
            <stop offset="100%" stopColor="var(--termi-orb-active-rim)" />
          </radialGradient>
          <radialGradient id="termi-orb-grad-dormant" cx="38%" cy="32%" r="68%">
            <stop offset="0%" stopColor="var(--termi-orb-dormant-core)" />
            <stop offset="52%" stopColor="var(--termi-orb-dormant-mid)" />
            <stop offset="100%" stopColor="var(--termi-orb-dormant-rim)" />
          </radialGradient>
        </defs>

        {fallbackRingColor && (
          <circle
            cx="22"
            cy="22"
            r="20.5"
            stroke={fallbackRingColor}
            strokeWidth="1.5"
            strokeOpacity={ringKind === 4 ? 0.6 : 0.85}
            strokeDasharray={ringKind === 1 ? "24 108" : undefined}
            strokeLinecap="round"
            className={
              ringKind === 1
                ? "termi-orb-ring-spin"
                : ringKind === 3
                  ? "termi-orb-drift"
                  : undefined
            }
          />
        )}

        <circle
          cx="22"
          cy="22"
          r="18"
          stroke={isActive ? "rgba(255,210,122,0.28)" : "var(--termi-orb-ring-track)"}
          strokeWidth="1"
        />

        <circle
          cx="22"
          cy="22"
          r="15.5"
          fill={
            isActive
              ? "url(#termi-orb-grad-active)"
              : "url(#termi-orb-grad-dormant)"
          }
          className={
            isActive ? "termi-orb-core-active" : "termi-orb-core-dormant"
          }
        />

        <ellipse
          cx="22"
          cy="22"
          rx="12"
          ry="4.5"
          stroke={isActive ? "rgba(255,244,214,0.58)" : "rgba(220,232,255,0.45)"}
          strokeWidth="1.25"
          transform="rotate(-24 22 22)"
          className={isThinking ? "termi-orb-spin" : undefined}
        />
      </svg>
    </div>
  );

  return (
    <div
      ref={containerRef}
      className="relative flex flex-col items-end gap-3"
      style={{ contain: "layout style" }}
    >
      {popoverOpen && (
        <ErrorBoundary
          label={isActive ? "AI assistant" : "Git assistant"}
          resetKey={`${isActive}-${paneId ?? "none"}`}
          onClose={closePopover}
        >
          {isActive ? (
            <OrbActivePanel
              paneId={paneId}
              ptyId={ptyId}
              cwd={cwd}
              shellId={shellId}
              solidSurface={solidSurface}
              onOpenAiSettings={onOpenAiSettings}
              onNotice={onNotice}
            />
          ) : (
            <OrbDormantPanel
              paneId={paneId}
              ptyId={ptyId}
              cwd={cwd}
              isRemote={isRemote}
              solidSurface={solidSurface}
              onNotice={onNotice}
            />
          )}
        </ErrorBoundary>
      )}

      {/* 52×52 hit target; 72×72 WebGL2 canvas overhangs invisibly for bloom/halation. */}
      <button
        type="button"
        aria-label={`AI and Git assistant (${mode}${activity !== "idle" ? `, ${activity}` : ""})`}
        aria-expanded={popoverOpen}
        onClick={handleClick}
        onContextMenu={(e) => {
          e.preventDefault();
          toggleMode();
        }}
        onPointerEnter={updatePointer}
        onPointerMove={updatePointer}
        onPointerLeave={() => {
          orbRef.current?.setPointer(false, 0, 0);
          orbRef.current?.setPress(false);
        }}
        onPointerDown={(e) => {
          updatePointer(e);
          orbRef.current?.setPress(true);
        }}
        onPointerUp={() => orbRef.current?.setPress(false)}
        onPointerCancel={() => {
          orbRef.current?.setPress(false);
          orbRef.current?.setPointer(false, 0, 0);
        }}
        className="termi-no-drag pointer-events-auto relative flex h-[52px] w-[52px] cursor-pointer items-center justify-center rounded-full focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-[var(--termi-border-strong)]"
      >
        <OrbShaderCanvas
          ref={orbRef}
          mode={mode}
          thinking={isThinking}
          ringKind={ringKind}
          isLight={isLight}
          fallback={svgFallback}
        />

        {/* Dormant dirty worktree dot (6px amber, lower-right) */}
        {!isActive && gitDirtyCount > 0 && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-[2px] bottom-[2px] h-1.5 w-1.5 rounded-full"
            style={{
              backgroundColor: "var(--termi-orb-drift)",
              boxShadow: "0 0 0 1.5px var(--termi-chrome-solid)",
            }}
          />
        )}
      </button>
    </div>
  );
}
