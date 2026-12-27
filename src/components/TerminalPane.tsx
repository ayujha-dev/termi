import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";

import { killPty, resizePty, spawnPty, writePty } from "../lib/ipc";
import { attachOscParser, registerPaneBlockSlicer } from "../lib/oscParser";
import {
  clearPromptState,
  createPrefixInversionState,
  resetForPrompt,
  stepPrefixInversion,
} from "../lib/prefixInversion";
import { useConfigStore } from "../stores/configStore";
import { useOrbStore } from "../stores/orbStore";
import { useTabsStore, type LeafPane } from "../stores/tabsStore";

interface TerminalPaneProps {
  tabId: string;
  pane: LeafPane;
  isTabActive: boolean;
  isPaneFocused: boolean;
  showFocusRing?: boolean;
}

function buildXtermTheme(theme: "dark" | "light") {
  if (theme === "light") {
    return {
      background: "rgba(0,0,0,0)",
      foreground: "#18181b",
      cursor: "#18181b",
      selectionBackground: "rgba(24, 24, 27, 0.16)",
      black: "#27272a",
      red: "#dc2626",
      green: "#16a34a",
      yellow: "#ca8a04",
      blue: "#2563eb",
      magenta: "#9333ea",
      cyan: "#0891b2",
      white: "#f4f4f5",
    };
  }
  return {
    background: "rgba(0,0,0,0)",
    foreground: "#e4e4e7",
    cursor: "#e4e4e7",
    selectionBackground: "rgba(228, 228, 231, 0.2)",
    black: "#27272a",
    red: "#f87171",
    green: "#4ade80",
    yellow: "#facc15",
    blue: "#60a5fa",
    magenta: "#c084fc",
    cyan: "#22d3ee",
    white: "#f4f4f5",
  };
}

export function TerminalPane({
  tabId,
  pane,
  isTabActive,
  isPaneFocused,
  showFocusRing = false,
}: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const isTabActiveRef = useRef(isTabActive);
  const isRemoteRef = useRef(pane.isRemote);
  const inAltScreenRef = useRef(pane.inAltScreen);
  const runningRef = useRef(pane.promptState === "running");
  const prefixStateRef = useRef(createPrefixInversionState());
  const syncDecorationsRef = useRef<
    ((enabled: boolean, inAltScreen: boolean) => void) | null
  >(null);

  const appearance = useConfigStore((s) => s.config.appearance);
  const terminalCfg = useConfigStore((s) => s.config.terminal);
  const resolvedTheme = useConfigStore((s) => s.resolvedTheme);

  const setActivePane = useTabsStore((s) => s.setActivePane);
  const setPanePty = useTabsStore((s) => s.setPanePty);
  const updatePaneOsc = useTabsStore((s) => s.updatePaneOsc);
  const restartPane = useTabsStore((s) => s.restartPane);
  const closePane = useTabsStore((s) => s.closePane);
  const setPaneTitle = useTabsStore((s) => s.setPaneTitle);

  isTabActiveRef.current = isTabActive;
  isRemoteRef.current = pane.isRemote;
  inAltScreenRef.current = pane.inAltScreen;
  runningRef.current = pane.promptState === "running";

  // Keep live terminal options synced with config & theme.
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.fontFamily = `"${appearance.font_family}", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    term.options.fontSize = appearance.font_size;
    term.options.lineHeight = appearance.line_height;
    term.options.cursorStyle = terminalCfg.cursor_style;
    term.options.cursorBlink = terminalCfg.cursor_blink;
    term.options.scrollback = terminalCfg.scrollback;
    term.options.theme = buildXtermTheme(resolvedTheme);
  }, [appearance, terminalCfg, resolvedTheme]);

  // Keep OSC 133 command-block decorations synced with live toggle & alt-screen state.
  useEffect(() => {
    syncDecorationsRef.current?.(terminalCfg.block_dividers, pane.inAltScreen);
    if (pane.inAltScreen) {
      prefixStateRef.current = clearPromptState();
    }
  }, [terminalCfg.block_dividers, pane.inAltScreen]);

  // Refit & focus when tab/pane becomes active.
  useEffect(() => {
    if (!isTabActive) return;
    const term = terminalRef.current;
    const fit = fitAddonRef.current;
    if (fit) {
      try {
        fit.fit();
        const dims = fit.proposeDimensions();
        const ptyId = ptyIdRef.current;
        if (
          ptyId &&
          dims &&
          dims.cols >= 2 &&
          dims.rows >= 2 &&
          (lastSizeRef.current?.cols !== dims.cols ||
            lastSizeRef.current?.rows !== dims.rows)
        ) {
          lastSizeRef.current = { cols: dims.cols, rows: dims.rows };
          void resizePty(ptyId, dims.cols, dims.rows).catch(() => {});
        }
      } catch {
        // Ignore transient fit failure before layout completes.
      }
    }
    if (isPaneFocused && !pane.exited) {
      term?.focus();
    }
  }, [isTabActive, isPaneFocused, pane.exited]);

  // Mount xterm.js + spawn PTY (re-runs only when paneId or spawnNonce changes).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let resizeTimer: number | null = null;
    let rafId: number | null = null;
    const encoder = new TextEncoder();

    const term = new Terminal({
      allowTransparency: true,
      allowProposedApi: true,
      fontFamily: `"${appearance.font_family}", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`,
      fontSize: appearance.font_size,
      lineHeight: appearance.line_height,
      cursorStyle: terminalCfg.cursor_style,
      cursorBlink: terminalCfg.cursor_blink,
      scrollback: terminalCfg.scrollback,
      theme: buildXtermTheme(resolvedTheme),
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        void openUrl(uri).catch(() => {});
      })
    );

    term.open(host);

    // WebGL GPU renderer with graceful canvas fallback on error/context loss.
    try {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => {
        webglAddon.dispose();
      });
      term.loadAddon(webglAddon);
    } catch {
      // Fallback to default canvas renderer automatically.
    }

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    const oscParser = attachOscParser(term, {
      onCwd: ({ path, host }) => {
        updatePaneOsc(tabId, pane.paneId, { cwd: path, host });
      },
      onPrompt: ({ kind, promptState, incrementPromptSeq, lastExitCode }) => {
        if (kind === "A" || kind === "B") {
          runningRef.current = false;
          prefixStateRef.current = inAltScreenRef.current
            ? clearPromptState()
            : resetForPrompt();
        } else if (kind === "C") {
          runningRef.current = true;
          prefixStateRef.current = clearPromptState();
        } else if (kind === "D") {
          runningRef.current = false;
          prefixStateRef.current = clearPromptState();
        }
        updatePaneOsc(tabId, pane.paneId, {
          promptState,
          incrementPromptSeq,
          lastExitCode,
        });
      },
      onAskOrb: (blockContext) => {
        const orb = useOrbStore.getState();
        orb.setMode("active");
        orb.openPopover({ blockContext });
      },
    });
    syncDecorationsRef.current = oscParser.syncDecorations;
    oscParser.syncDecorations(
      useConfigStore.getState().config.terminal.block_dividers,
      inAltScreenRef.current
    );
    const unregisterSlicer = registerPaneBlockSlicer(
      pane.paneId,
      oscParser.sliceLastBlocks
    );

    const titleDisposable = term.onTitleChange((title) => {
      if (title.trim()) setPaneTitle(tabId, pane.paneId, title.trim());
    });

    const dataDisposable = term.onData((text) => {
      const activePtyId = ptyIdRef.current;
      if (!activePtyId) return;

      const step = stepPrefixInversion(prefixStateRef.current, text, {
        isRemote: isRemoteRef.current,
        inAltScreen: inAltScreenRef.current,
        running: runningRef.current,
      });
      prefixStateRef.current = step.next;

      if (step.triggered) {
        if (step.eraseSequence) {
          void writePty(activePtyId, encoder.encode(step.eraseSequence)).catch(
            () => {}
          );
        }
        const orb = useOrbStore.getState();
        orb.setMode("active");
        orb.openPopover({ focusInput: true });
        return;
      }

      if (!step.suppressByte) {
        void writePty(activePtyId, encoder.encode(text)).catch(() => {});
      }
    });

    const binaryDisposable = term.onBinary((raw) => {
      const activePtyId = ptyIdRef.current;
      if (!activePtyId) return;
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        bytes[i] = raw.charCodeAt(i) & 0xff;
      }
      void writePty(activePtyId, bytes).catch(() => {});
    });

    const clientPtyId = `pty-${pane.paneId}-${pane.spawnNonce}`;

    const trySpawn = () => {
      if (cancelled || ptyIdRef.current) return;
      try {
        fitAddon.fit();
      } catch {
        return;
      }
      const dims = fitAddon.proposeDimensions();
      if (!dims || dims.cols < 2 || dims.rows < 2) return;

      ptyIdRef.current = clientPtyId;
      lastSizeRef.current = { cols: dims.cols, rows: dims.rows };

      void spawnPty({
        ptyId: clientPtyId,
        tabId,
        paneId: pane.paneId,
        shellId: pane.shellId === "auto" ? undefined : pane.shellId,
        cwd: pane.cwd === "~" ? undefined : pane.cwd,
        cols: dims.cols,
        rows: dims.rows,
        onData: (chunk) => {
          if (!cancelled) {
            term.write(chunk);
          }
        },
      })
        .then((res) => {
          if (cancelled) {
            void killPty(res.ptyId).catch(() => {});
            return;
          }
          setPanePty(tabId, pane.paneId, res.ptyId, res.shellId);
          if (isTabActiveRef.current) {
            term.focus();
          }
        })
        .catch((err) => {
          ptyIdRef.current = null;
          if (!cancelled) {
            const msg =
              typeof err === "object" && err && "message" in err
                ? String((err as { message: unknown }).message)
                : String(err);
            term.writeln(`\r\n\x1b[31m[termi] failed to spawn shell: ${msg}\x1b[0m`);
          }
        });
    };

    const scheduleResize = () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          if (cancelled || !isTabActiveRef.current) return;
          if (!ptyIdRef.current) {
            trySpawn();
            return;
          }
          try {
            fitAddon.fit();
            const dims = fitAddon.proposeDimensions();
            if (
              dims &&
              dims.cols >= 2 &&
              dims.rows >= 2 &&
              (lastSizeRef.current?.cols !== dims.cols ||
                lastSizeRef.current?.rows !== dims.rows)
            ) {
              lastSizeRef.current = { cols: dims.cols, rows: dims.rows };
              void resizePty(ptyIdRef.current, dims.cols, dims.rows).catch(
                () => {}
              );
            }
          } catch {
            // Ignore resize failures during layout teardown.
          }
        });
      }, 50);
    };

    const observer = new ResizeObserver(() => {
      if (!ptyIdRef.current) {
        trySpawn();
      } else {
        scheduleResize();
      }
    });
    observer.observe(host);

    // Attempt immediate spawn if container already has valid dimensions.
    requestAnimationFrame(() => {
      trySpawn();
    });

    return () => {
      cancelled = true;
      observer.disconnect();
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      unregisterSlicer();
      syncDecorationsRef.current = null;
      oscParser.dispose();
      titleDisposable.dispose();
      dataDisposable.dispose();
      binaryDisposable.dispose();
      const spawnedId = ptyIdRef.current;
      ptyIdRef.current = null;
      if (spawnedId) {
        void killPty(spawnedId).catch(() => {});
      }
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, pane.paneId, pane.spawnNonce]);

  // Restore terminal focus when floating overlays close.
  useEffect(() => {
    if (!isTabActive || !isPaneFocused || pane.exited) return;
    const onRestoreFocus = () => {
      terminalRef.current?.focus();
    };
    window.addEventListener("termi:focus-terminal", onRestoreFocus);
    return () =>
      window.removeEventListener("termi:focus-terminal", onRestoreFocus);
  }, [isTabActive, isPaneFocused, pane.exited]);

  // Handle Enter / Esc when process has exited.
  useEffect(() => {
    if (!pane.exited || !isTabActive || !isPaneFocused) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLButtonElement) return;
      if (e.key === "Enter") {
        e.preventDefault();
        restartPane(tabId, pane.paneId);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePane(tabId, pane.paneId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pane.exited, isTabActive, isPaneFocused, restartPane, closePane, tabId, pane.paneId]);

  const solidSurface = !appearance.vibrancy || appearance.opacity >= 0.999;

  return (
    <div
      onMouseDown={() => setActivePane(tabId, pane.paneId)}
      className="relative h-full w-full min-h-[80px] min-w-[120px] overflow-hidden"
      style={{
        backgroundColor: solidSurface
          ? "rgb(var(--termi-canvas-rgb))"
          : `rgba(var(--termi-canvas-rgb), ${appearance.opacity})`,
        boxShadow:
          showFocusRing && isPaneFocused
            ? "inset 0 0 0 1px var(--termi-focus-ring)"
            : "none",
      }}
    >
      <div ref={hostRef} className="termi-xterm-host h-full w-full" />

      {pane.exited && (
        <div
          role="status"
          className="pointer-events-auto absolute inset-x-0 bottom-0 flex items-center justify-between border-t border-[var(--termi-border)] bg-[var(--termi-chrome-solid)] px-3 py-1.5 text-[11.5px] text-[var(--termi-text-muted)]"
        >
          <span className="flex items-center gap-1.5 tabular-nums">
            <span>Process exited (code {pane.exitCode ?? "?"}).</span>
            <kbd className="rounded border border-[var(--termi-border)] bg-[var(--termi-kbd-bg)] px-1.5 py-px font-mono text-[10.5px] text-[var(--termi-text)]">
              Enter
            </kbd>
            <span>to restart</span>
            <span aria-hidden="true" className="opacity-40">
              ·
            </span>
            <kbd className="rounded border border-[var(--termi-border)] bg-[var(--termi-kbd-bg)] px-1.5 py-px font-mono text-[10.5px] text-[var(--termi-text)]">
              Esc
            </kbd>
            <span>to close</span>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => restartPane(tabId, pane.paneId)}
              className="rounded px-2 py-0.5 text-[var(--termi-text)] transition-colors hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
            >
              Restart
            </button>
            <button
              type="button"
              onClick={() => closePane(tabId, pane.paneId)}
              className="rounded px-2 py-0.5 transition-colors hover:bg-[var(--termi-pill-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--termi-border-strong)]"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
