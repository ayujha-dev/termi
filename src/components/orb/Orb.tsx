import { useEffect, useRef, useState } from "react";
import { useGitStore } from "../../stores/gitStore";
import { useOrbStore } from "../../stores/orbStore";
import { OrbActivePanel } from "./OrbActivePanel";
import { OrbDormantPanel } from "./OrbDormantPanel";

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

  const paneGit = useGitStore((s) => (paneId ? s.panes[paneId] : undefined));
  const status = paneGit?.status ?? null;
  const drift = paneGit?.drift ?? null;

  const [pressed, setPressed] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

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

  const isActive = mode === "active";
  const isThinking = activity === "thinking";
  const dirtyCount = status
    ? status.staged + status.unstaged + status.untracked
    : 0;

  let dormantRingColor: string | null = null;
  let dormantRingClass = "";
  let dormantRingOpacity = 0.85;

  if (!isActive && status) {
    if (isThinking) {
      dormantRingColor = "var(--termi-orb-dormant-core)";
      dormantRingClass = "termi-orb-ring-spin";
    } else if (status.conflicted > 0) {
      dormantRingColor = "var(--termi-live-danger)";
    } else if (drift?.state === "upstream_moved") {
      dormantRingColor = "var(--termi-orb-drift)";
      dormantRingClass = "termi-orb-drift";
    } else if (status.behind > 0) {
      dormantRingColor = "var(--termi-orb-drift)";
      dormantRingOpacity = 0.6;
    } else if (status.ahead > 0) {
      dormantRingColor = "var(--termi-orb-dormant-mid)";
    }
  }

  const handleClick = () => {
    if (!popoverOpen) {
      openPopover({ focusInput: isActive });
    } else {
      toggleMode();
    }
  };

  return (
    <div ref={containerRef} className="relative flex flex-col items-end gap-2">
      {popoverOpen &&
        (isActive ? (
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
        ))}

      {/* 44×44 visual inside 52×52 hit target */}
      <button
        type="button"
        aria-label={`AI and Git assistant (${mode}${activity !== "idle" ? `, ${activity}` : ""})`}
        aria-expanded={popoverOpen}
        onClick={handleClick}
        onContextMenu={(e) => {
          e.preventDefault();
          toggleMode();
        }}
        onPointerDown={() => setPressed(true)}
        onPointerUp={() => setPressed(false)}
        onPointerLeave={() => setPressed(false)}
        className="termi-no-drag pointer-events-auto relative flex h-[52px] w-[52px] cursor-pointer items-center justify-center rounded-full focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-[var(--termi-border-strong)]"
        style={{
          transform: pressed ? "scale(0.96)" : "scale(1)",
          transition: "transform 120ms ease-out",
        }}
      >
        <div
          key={signal === "tilt" ? `tilt-${signalNonce}` : "orb-shell"}
          onAnimationEnd={() => {
            if (signal === "tilt") clearSignal();
          }}
          className={`relative flex h-[44px] w-[44px] items-center justify-center rounded-full ${
            signal === "tilt" ? "termi-orb-signal-tilt" : ""
          }`}
        >
          {/* Ambient glow layer (blur <= 8px) */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-full"
            style={{
              background: isActive
                ? "radial-gradient(circle, rgba(255,156,46,0.34) 0%, rgba(212,114,34,0) 72%)"
                : "radial-gradient(circle, var(--termi-orb-dormant-glow) 0%, rgba(44,70,128,0) 72%)",
              filter: "blur(6px)",
            }}
          />

          {/* Transient success pulse / git shockwave ring */}
          {signal === "pulse" && (
            <span
              key={`pulse-${signalNonce}`}
              aria-hidden="true"
              onAnimationEnd={clearSignal}
              className="termi-orb-signal-pulse pointer-events-none absolute inset-0 rounded-full border-2"
              style={{ borderColor: "var(--termi-orb-success)" }}
            />
          )}
          {signal === "shockwave" && (
            <span
              key={`shock-${signalNonce}`}
              aria-hidden="true"
              onAnimationEnd={clearSignal}
              className="termi-orb-signal-shockwave pointer-events-none absolute inset-0 rounded-full border"
              style={{ borderColor: "var(--termi-orb-dormant-core)" }}
            />
          )}

          {/* 2D SVG Orb */}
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

            {/* Outer state ring (dormant git status or thinking arc) */}
            {!isActive && dormantRingColor && (
              <circle
                cx="22"
                cy="22"
                r="20.5"
                stroke={dormantRingColor}
                strokeWidth="1.5"
                strokeOpacity={dormantRingOpacity}
                strokeDasharray={isThinking ? "24 108" : undefined}
                strokeLinecap="round"
                className={dormantRingClass}
              />
            )}

            {/* Inner subtle track */}
            <circle
              cx="22"
              cy="22"
              r="18"
              stroke={
                isActive ? "rgba(255,210,122,0.28)" : "var(--termi-orb-ring-track)"
              }
              strokeWidth="1"
            />

            {/* Main sphere body */}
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

            {/* Orbit / thinking band */}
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

          {/* Dormant dirty worktree dot (6px amber, lower-right) */}
          {!isActive && dirtyCount > 0 && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-[2px] bottom-[2px] h-1.5 w-1.5 rounded-full"
              style={{
                backgroundColor: "var(--termi-orb-drift)",
                boxShadow: "0 0 0 1.5px var(--termi-chrome-solid)",
              }}
            />
          )}
        </div>
      </button>
    </div>
  );
}
