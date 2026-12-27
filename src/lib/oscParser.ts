import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import type { PromptState, SummaryBlock } from "./ipc";
import { createOscCoalescer, type FlushedPromptUpdate } from "./oscCoalesce";

export interface DecodedOsc7 {
  path: string;
  host?: string;
}

export interface Osc133Update {
  kind: "A" | "B" | "C" | "D";
  promptState: PromptState;
  incrementPromptSeq?: boolean;
  lastExitCode?: number;
}

export interface BlockAskContext {
  command?: string;
  output: string;
  exitCode?: number;
}

export interface OscCallbacks {
  onCwd?: (update: DecodedOsc7) => void;
  onPrompt?: (update: FlushedPromptUpdate) => void;
  /** Runs synchronously on OSC 133 for latency-sensitive prefix-inversion refs. */
  onPromptSync?: (update: Osc133Update) => void;
  onAskOrb?: (ctx: BlockAskContext) => void;
}

export type BlockSlicer = (maxBlocks: number, maxBytes: number) => SummaryBlock[];

const paneSlicers = new Map<string, BlockSlicer>();

export function registerPaneBlockSlicer(
  paneId: string,
  slicer: BlockSlicer
): () => void {
  paneSlicers.set(paneId, slicer);
  return () => {
    if (paneSlicers.get(paneId) === slicer) {
      paneSlicers.delete(paneId);
    }
  };
}

export function slicePaneBlocks(
  paneId: string | null | undefined,
  maxBlocks: number,
  maxBytes: number
): SummaryBlock[] {
  if (!paneId) return [];
  const slicer = paneSlicers.get(paneId);
  return slicer ? slicer(maxBlocks, maxBytes) : [];
}

interface CommandBoundary {
  start: IMarker;
  end: IMarker | null;
  promptStart: IMarker | null;
  exitCode?: number;
  running: boolean;
  startedAtMs?: number;
  endedAtMs?: number;
  durationMs?: number;
  decoration?: IDecoration;
  metaEl?: HTMLElement | null;
}

const MAX_MARKERS = 64;
const COPY_CAP_BYTES = 64 * 1024;
const ASK_ORB_CAP_BYTES = 4 * 1024;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function formatDuration(durationMs?: number): string | null {
  if (durationMs === undefined || durationMs < 50) return null;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${(durationMs / 60_000).toFixed(1)}m`;
}

function readBufferLines(
  terminal: Terminal,
  startLine: number,
  endLine: number
): string {
  const buf = terminal.buffer.active;
  const clampedStart = Math.max(0, startLine);
  const clampedEnd = Math.min(buf.length - 1, endLine);
  if (clampedEnd < clampedStart) return "";
  const lines: string[] = [];
  for (let i = clampedStart; i <= clampedEnd; i += 1) {
    const line = buf.getLine(i);
    if (line) {
      lines.push(line.translateToString(true));
    }
  }
  return lines.join("\n").trimEnd();
}

function truncateTailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = utf8Encoder.encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  return utf8Decoder.decode(encoded.subarray(encoded.byteLength - maxBytes));
}

function normalizeOsc7Path(rawPath: string): string {
  // Windows file:///C:/Users/dev -> C:/Users/dev
  if (
    rawPath.length >= 3 &&
    rawPath[0] === "/" &&
    /[A-Za-z]/.test(rawPath[1]) &&
    rawPath[2] === ":"
  ) {
    return rawPath.slice(1);
  }
  // Git Bash MSYS /c/Users/dev -> C:/Users/dev
  if (
    rawPath.length >= 2 &&
    rawPath[0] === "/" &&
    /[A-Za-z]/.test(rawPath[1]) &&
    (rawPath.length === 2 || rawPath[2] === "/")
  ) {
    const rest = rawPath.slice(2);
    return rest ? `${rawPath[1].toUpperCase()}:${rest}` : `${rawPath[1].toUpperCase()}:/`;
  }
  return rawPath;
}

export function decodeOsc7(payload: string): DecodedOsc7 | null {
  const trimmed = payload.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "file:") return null;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  const host = parsed.hostname ? parsed.hostname : undefined;
  return {
    path: normalizeOsc7Path(decodedPath),
    host,
  };
}

export function parseOsc133(payload: string): Osc133Update | null {
  const trimmed = payload.trim();
  if (!trimmed) return null;

  const parts = trimmed.split(";");
  const kind = parts[0];

  switch (kind) {
    case "A":
      return { kind: "A", promptState: "prompt", incrementPromptSeq: true };
    case "B":
      return { kind: "B", promptState: "input" };
    case "C":
      return { kind: "C", promptState: "running" };
    case "D": {
      const codeRaw = parts[1]?.trim();
      const parsedCode =
        codeRaw !== undefined && codeRaw !== "" && /^-?\d+$/.test(codeRaw)
          ? Number.parseInt(codeRaw, 10)
          : undefined;
      return { kind: "D", promptState: "prompt", lastExitCode: parsedCode };
    }
    default:
      return null;
  }
}

/**
 * Registers xterm.js OSC 7 (CWD) and OSC 133 (prompt/command/exit) handlers
 * with marker-based command boundary recording and optional divider decorations.
 */
export function attachOscParser(
  terminal: Terminal,
  callbacks: OscCallbacks
): {
  sliceLastBlocks: BlockSlicer;
  syncDecorations: (enabled: boolean, inAltScreen: boolean) => void;
  dispose: () => void;
} {
  const boundaries: CommandBoundary[] = [];
  let pendingPromptMarker: IMarker | null = null;
  let decorationsEnabled = true;
  let altScreenActive = false;

  const readBoundaryContent = (
    b: CommandBoundary,
    outputByteCap: number
  ): { command?: string; output: string } => {
    if (b.start.isDisposed || b.start.line < 0) return { output: "" };
    const buf = terminal.buffer.active;
    const startLine = b.start.line;
    const endLine =
      b.end && !b.end.isDisposed && b.end.line >= startLine
        ? b.end.line
        : buf.length - 1;

    let command: string | undefined;
    if (b.promptStart && !b.promptStart.isDisposed && b.promptStart.line >= 0) {
      const cmdText = readBufferLines(
        terminal,
        b.promptStart.line,
        Math.max(b.promptStart.line, startLine)
      );
      if (cmdText.trim()) command = cmdText.trim().slice(0, 400);
    }

    const rawOutput = readBufferLines(terminal, startLine, endLine);
    return {
      command,
      output: truncateTailBytes(rawOutput, outputByteCap),
    };
  };

  const attachDecoration = (b: CommandBoundary) => {
    if (
      !decorationsEnabled ||
      altScreenActive ||
      b.decoration ||
      !b.end ||
      b.end.isDisposed ||
      b.start.isDisposed
    ) {
      return;
    }

    let decoration: IDecoration | undefined;
    try {
      decoration = terminal.registerDecoration({
        marker: b.end,
        layer: "top",
        x: 0,
        width: Math.max(1, terminal.cols),
        height: 1,
      });
    } catch {
      return;
    }
    if (!decoration) return;

    b.decoration = decoration;

    let mounted = false;
    const mountDom = (el: HTMLElement) => {
      // Build DOM once per decoration; onRender fires again on scroll/resize.
      if (mounted) return;
      mounted = true;
      el.classList.add("termi-block-row");
      b.metaEl = el;

      const line = document.createElement("div");
      line.className = "termi-block-divider";
      el.appendChild(line);

      const meta = document.createElement("div");
      meta.className = "termi-block-meta";

      const dot = document.createElement("span");
      dot.className = "termi-block-dot";
      if (b.exitCode === 0) {
        dot.style.backgroundColor = "var(--termi-live-success)";
        dot.title = "exit 0";
      } else if (b.exitCode !== undefined) {
        dot.style.backgroundColor = "var(--termi-live-danger)";
        dot.title = `exit ${b.exitCode}`;
      } else {
        dot.style.backgroundColor = "var(--termi-live-warn)";
        dot.title = "exit unknown";
      }
      meta.appendChild(dot);

      const formatted = formatDuration(b.durationMs);
      if (formatted) {
        const dur = document.createElement("span");
        dur.className = "termi-block-duration";
        dur.textContent = formatted;
        meta.appendChild(dur);
      }

      const actions = document.createElement("span");
      actions.className = "termi-block-actions";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "termi-block-btn";
      copyBtn.textContent = "Copy";
      copyBtn.setAttribute("aria-label", "Copy command block");
      copyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const { command, output } = readBoundaryContent(b, COPY_CAP_BYTES);
        const text = command ? `${command}\n${output}` : output;
        void writeText(text)
          .then(() => {
            copyBtn.textContent = "Copied";
            window.setTimeout(() => {
              copyBtn.textContent = "Copy";
            }, 1000);
          })
          .catch(() => {});
      });
      actions.appendChild(copyBtn);

      if (callbacks.onAskOrb) {
        const askBtn = document.createElement("button");
        askBtn.type = "button";
        askBtn.className = "termi-block-btn";
        askBtn.textContent = "Ask Orb";
        askBtn.setAttribute("aria-label", "Ask Orb about this command block");
        askBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const { command, output } = readBoundaryContent(b, ASK_ORB_CAP_BYTES);
          callbacks.onAskOrb?.({ command, output, exitCode: b.exitCode });
        });
        actions.appendChild(askBtn);
      }

      meta.appendChild(actions);
      el.appendChild(meta);
    };

    decoration.onRender((el) => {
      mountDom(el);
    });
    decoration.onDispose(() => {
      b.metaEl = null;
      b.decoration = undefined;
    });
  };

  const disposeDecoration = (b: CommandBoundary) => {
    b.decoration?.dispose();
    b.decoration = undefined;
    b.metaEl = null;
  };

  const syncDecorations = (enabled: boolean, inAltScreen: boolean) => {
    decorationsEnabled = enabled;
    altScreenActive = inAltScreen;

    if (!enabled || inAltScreen) {
      for (const b of boundaries) {
        disposeDecoration(b);
      }
      return;
    }

    for (const b of boundaries) {
      if (!b.running && b.end && !b.end.isDisposed && !b.start.isDisposed) {
        attachDecoration(b);
      }
    }
  };

  const pruneMarkers = () => {
    while (boundaries.length > MAX_MARKERS) {
      const dropped = boundaries.shift();
      if (dropped) {
        disposeDecoration(dropped);
        dropped.start.dispose();
        dropped.end?.dispose();
        dropped.promptStart?.dispose();
      }
    }
  };

  const safeMarker = (): IMarker | null => {
    try {
      return terminal.registerMarker(0) ?? null;
    } catch {
      return null;
    }
  };

  const coalescer = createOscCoalescer({
    onCwd: callbacks.onCwd,
    onPrompt: callbacks.onPrompt,
  });

  const osc7 = terminal.parser.registerOscHandler(7, (data) => {
    const decoded = decodeOsc7(data);
    if (decoded) {
      coalescer.pushCwd(decoded);
    }
    return true;
  });

  const osc133 = terminal.parser.registerOscHandler(133, (data) => {
    const update = parseOsc133(data);
    if (update) {
      const now = performance.now();
      if (update.kind === "A") {
        pendingPromptMarker?.dispose();
        pendingPromptMarker = safeMarker();
      } else if (update.kind === "C") {
        const prev = boundaries[boundaries.length - 1];
        if (prev && prev.running && !prev.end) {
          prev.running = false;
          prev.end = safeMarker();
          prev.endedAtMs = now;
          if (prev.startedAtMs !== undefined && now >= prev.startedAtMs) {
            prev.durationMs = now - prev.startedAtMs;
          }
          attachDecoration(prev);
        }
        const start = safeMarker();
        if (start) {
          boundaries.push({
            start,
            end: null,
            promptStart: pendingPromptMarker,
            running: true,
            startedAtMs: now,
          });
          pendingPromptMarker = null;
          pruneMarkers();
        }
      } else if (update.kind === "D") {
        const current = boundaries[boundaries.length - 1];
        if (current && current.running) {
          current.running = false;
          current.end = safeMarker();
          current.exitCode = update.lastExitCode;
          current.endedAtMs = now;
          if (current.startedAtMs !== undefined && now >= current.startedAtMs) {
            current.durationMs = now - current.startedAtMs;
          }
          attachDecoration(current);
        }
      }
      callbacks.onPromptSync?.(update);
      coalescer.pushPrompt(update);
    }
    return true;
  });

  const sliceLastBlocks: BlockSlicer = (maxBlocks, maxBytes) => {
    const safeMaxBlocks = Math.max(1, maxBlocks);
    const safeMaxBytes = Math.max(256, maxBytes);
    const buf = terminal.buffer.active;

    if (boundaries.length === 0) {
      const start = Math.max(0, buf.length - 120);
      const raw = readBufferLines(terminal, start, buf.length - 1);
      if (!raw.trim()) return [];
      return [{ output: truncateTailBytes(raw, safeMaxBytes), running: false }];
    }

    const picked = boundaries.slice(-safeMaxBlocks);
    const result: SummaryBlock[] = [];
    let usedBytes = 0;

    for (let i = picked.length - 1; i >= 0; i -= 1) {
      const b = picked[i];
      if (b.start.isDisposed || b.start.line < 0) continue;
      const startLine = b.start.line;
      const endLine =
        b.end && !b.end.isDisposed && b.end.line >= startLine
          ? b.end.line
          : buf.length - 1;

      let command: string | undefined;
      if (b.promptStart && !b.promptStart.isDisposed && b.promptStart.line >= 0) {
        const cmdText = readBufferLines(
          terminal,
          b.promptStart.line,
          Math.max(b.promptStart.line, startLine)
        );
        if (cmdText.trim()) command = cmdText.trim().slice(0, 400);
      }

      const rawOutput = readBufferLines(terminal, startLine, endLine);
      const remaining = safeMaxBytes - usedBytes;
      if (remaining <= 0) break;

      const output = truncateTailBytes(rawOutput, remaining);
      usedBytes += utf8Encoder.encode(output).byteLength;
      if (command) usedBytes += utf8Encoder.encode(command).byteLength;

      result.unshift({
        command,
        output,
        exitCode: b.exitCode,
        running: b.running,
      });
      if (usedBytes >= safeMaxBytes) break;
    }

    return result;
  };

  return {
    sliceLastBlocks,
    syncDecorations,
    dispose: () => {
      coalescer.dispose();
      osc7.dispose();
      osc133.dispose();
      pendingPromptMarker?.dispose();
      pendingPromptMarker = null;
      for (const b of boundaries) {
        disposeDecoration(b);
        b.start.dispose();
        b.end?.dispose();
        b.promptStart?.dispose();
      }
      boundaries.length = 0;
    },
  };
}
