import { memo, useEffect, useRef } from "react";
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

const MAX_LIVE_WEBGL_TERMINALS = 7;
let liveWebglTerminals = 0;

function acquireWebglSlot(): boolean {
  if (liveWebglTerminals >= MAX_LIVE_WEBGL_TERMINALS) return false;
  liveWebglTerminals += 1;
  return true;
}

function releaseWebglSlot() {
  liveWebglTerminals = Math.max(0, liveWebglTerminals - 1);
}

function isWindowVisible(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

interface TerminalPaneProps {
  tabId: string;
  pane: LeafPane;
  isTabActive: boolean;
  isPaneFocused: boolean;
  showFocusRing?: boolean;
}

function buildXtermTheme(theme: "dark" | "light") {
  if (theme === "light") {
    // Warm Alabaster light palette harmonized with frosted chrome.
    return {
      background: "rgba(0,0,0,0)",
      foreground: "#262421",
      cursor: "#C2622A",
      cursorAccent: "#FAF8F4",
      selectionBackground: "rgba(194, 98, 42, 0.22)",
      selectionInactiveBackground: "rgba(194, 98, 42, 0.12)",
      black: "#3A3834",
      red: "#B8453A",
      green: "#4B7D55",
      yellow: "#9A6A12",
      blue: "#2F6DA8",
      magenta: "#8A4F9A",
      cyan: "#2F7C86",
      white: "#E8E4DC",
      brightBlack: "#7A766E",
      brightRed: "#D05C4F",
      brightGreen: "#5F9468",
      brightYellow: "#B37E1C",
      brightBlue: "#3F82C0",
      brightMagenta: "#A064B0",
      brightCyan: "#3E95A0",
      brightWhite: "#FBF9F4",
    };
  }
  // Dark Obsidian palette: warm terracotta/amber accents, muted sage, ice blues, coral errors.
  return {
    background: "rgba(0,0,0,0)",
    foreground: "#ECEAE6",
    cursor: "#F5C070",
    cursorAccent: "#141216",
    selectionBackground: "rgba(245, 192, 112, 0.24)",
    selectionInactiveBackground: "rgba(245, 192, 112, 0.12)",
    black: "#2A2927",
    red: "#F0786C",
    green: "#8FBF8F",
    yellow: "#E8B568",
    blue: "#7FB2E5",
    magenta: "#C79BD6",
    cyan: "#7FC8C9",
    white: "#D9D6D0",
    brightBlack: "#6B6862",
    brightRed: "#FF9B8E",
    brightGreen: "#B0D6AC",
    brightYellow: "#F5C97A",
    brightBlue: "#A3CBF2",
    brightMagenta: "#DCB6E8",
    brightCyan: "#9EDCDD",
    brightWhite: "#FAF8F4",
  };
}

export const TerminalPane = memo(function TerminalPane({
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
  const needsFitRef = useRef(false);
  const isRemoteRef = useRef(pane.isRemote);
  const inAltScreenRef = useRef(pane.inAltScreen);
  const runningRef = useRef(pane.promptState === "running");
  const prefixStateRef = useRef(createPrefixInversionState());
  const syncDecorationsRef = useRef<
    ((enabled: boolean, inAltScreen: boolean) => void) | null
  >(null);

  const fontFamily = useConfigStore((s) => s.config.appearance.font_family);
  const fontSize = useConfigStore((s) => s.config.appearance.font_size);
  const lineHeight = useConfigStore((s) => s.config.appearance.line_height);
  const vibrancy = useConfigStore((s) => s.config.appearance.vibrancy);
  const opacity = useConfigStore((s) => s.config.appearance.opacity);
  const cursorStyle = useConfigStore((s) => s.config.terminal.cursor_style);
  const cursorBlink = useConfigStore((s) => s.config.terminal.cursor_blink);
  const scrollback = useConfigStore((s) => s.config.terminal.scrollback);
  const blockDividers = useConfigStore((s) => s.config.terminal.block_dividers);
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
    term.options.fontFamily = `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    term.options.fontSize = fontSize;
    term.options.lineHeight = lineHeight;
    term.options.cursorStyle = cursorStyle;
    term.options.cursorBlink = cursorBlink && isTabActive && isWindowVisible();
    term.options.scrollback = scrollback;
    term.options.theme = buildXtermTheme(resolvedTheme);
  }, [
    fontFamily,
    fontSize,
    lineHeight,
    cursorStyle,
    cursorBlink,
    scrollback,
    resolvedTheme,
    isTabActive,
  ]);

  // Pause cursor blink animation for inactive tabs, blurred windows, and hidden documents.
  useEffect(() => {
    const syncBlink = () => {
      const term = terminalRef.current;
      if (!term) return;
      const blink =
        useConfigStore.getState().config.terminal.cursor_blink &&
        isTabActiveRef.current &&
        isWindowVisible();
      if (term.options.cursorBlink !== blink) {
        term.options.cursorBlink = blink;
      }
    };
    syncBlink();
    document.addEventListener("visibilitychange", syncBlink);
    window.addEventListener("focus", syncBlink);
    window.addEventListener("blur", syncBlink);
    return () => {
      document.removeEventListener("visibilitychange", syncBlink);
      window.removeEventListener("focus", syncBlink);
      window.removeEventListener("blur", syncBlink);
    };
  }, [isTabActive, cursorBlink]);

  // Keep OSC 133 command-block decorations synced with live toggle & alt-screen state.
  useEffect(() => {
    syncDecorationsRef.current?.(blockDividers, pane.inAltScreen);
    if (pane.inAltScreen) {
      prefixStateRef.current = clearPromptState();
    }
  }, [blockDividers, pane.inAltScreen]);

  // Refit & focus when tab/pane becomes active (including deferred fits from hidden resizes).
  useEffect(() => {
    if (!isTabActive) return;
    const term = terminalRef.current;
    const fit = fitAddonRef.current;
    if (fit) {
      needsFitRef.current = false;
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
      fontFamily: `"${fontFamily}", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`,
      fontSize,
      lineHeight,
      cursorStyle,
      cursorBlink: cursorBlink && isTabActiveRef.current && isWindowVisible(),
      scrollback,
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

    // WebGL GPU renderer with bounded context pool so WKWebView never evicts the Orb canvas.
    let webglSlotHeld = false;
    if (acquireWebglSlot()) {
      webglSlotHeld = true;
      try {
        const webglAddon = new WebglAddon();
        const releaseSlot = () => {
          if (webglSlotHeld) {
            webglSlotHeld = false;
            releaseWebglSlot();
          }
        };
        webglAddon.onContextLoss(() => {
          webglAddon.dispose();
          releaseSlot();
        });
        term.loadAddon(webglAddon);
      } catch {
        if (webglSlotHeld) {
          webglSlotHeld = false;
          releaseWebglSlot();
        }
        // Fallback to default renderer automatically.
      }
    }

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    const oscParser = attachOscParser(term, {
      onCwd: ({ path, host }) => {
        updatePaneOsc(tabId, pane.paneId, { cwd: path, host });
      },
      onPromptSync: ({ kind }) => {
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
      },
      onPrompt: ({ promptState, incrementPromptSeq, lastExitCode }) => {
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
        return;
      }
      if (!isTabActiveRef.current) {
        needsFitRef.current = true;
        return;
      }
      scheduleResize();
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
      if (webglSlotHeld) {
        webglSlotHeld = false;
        releaseWebglSlot();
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

  const solidSurface = !vibrancy || opacity >= 0.999;

  return (
    <div
      onMouseDown={() => setActivePane(tabId, pane.paneId)}
      className="relative h-full w-full min-h-[80px] min-w-[120px] overflow-hidden"
      style={{
        contain: "layout style paint",
        backgroundColor: solidSurface
          ? "rgb(var(--termi-canvas-rgb))"
          : `rgba(var(--termi-canvas-rgb), ${opacity})`,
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
});
