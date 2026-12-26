import type { IMarker, Terminal } from "@xterm/xterm";
import type { PromptState, SummaryBlock } from "./ipc";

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

export interface OscCallbacks {
  onCwd?: (update: DecodedOsc7) => void;
  onPrompt?: (update: Osc133Update) => void;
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
}

const MAX_MARKERS = 64;
const utf8Encoder = new TextEncoder();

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
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return decoder.decode(encoded.subarray(encoded.byteLength - maxBytes));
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
 * with marker-based command boundary recording (zero scrollback stored in JS state).
 * Authoritative `isRemote` and `inAltScreen` flags continue to sync from Rust's `pty://state`.
 */
export function attachOscParser(
  terminal: Terminal,
  callbacks: OscCallbacks
): { sliceLastBlocks: BlockSlicer; dispose: () => void } {
  const boundaries: CommandBoundary[] = [];
  let pendingPromptMarker: IMarker | null = null;

  const pruneMarkers = () => {
    while (boundaries.length > MAX_MARKERS) {
      const dropped = boundaries.shift();
      dropped?.start.dispose();
      dropped?.end?.dispose();
      dropped?.promptStart?.dispose();
    }
  };

  const safeMarker = (): IMarker | null => {
    try {
      return terminal.registerMarker(0) ?? null;
    } catch {
      return null;
    }
  };

  const osc7 = terminal.parser.registerOscHandler(7, (data) => {
    const decoded = decodeOsc7(data);
    if (decoded) {
      callbacks.onCwd?.(decoded);
    }
    return true;
  });

  const osc133 = terminal.parser.registerOscHandler(133, (data) => {
    const update = parseOsc133(data);
    if (update) {
      if (update.kind === "A") {
        pendingPromptMarker?.dispose();
        pendingPromptMarker = safeMarker();
      } else if (update.kind === "C") {
        const prev = boundaries[boundaries.length - 1];
        if (prev && prev.running && !prev.end) {
          prev.running = false;
          prev.end = safeMarker();
        }
        const start = safeMarker();
        if (start) {
          boundaries.push({
            start,
            end: null,
            promptStart: pendingPromptMarker,
            running: true,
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
        }
      }
      callbacks.onPrompt?.(update);
    }
    return true;
  });

  const sliceLastBlocks: BlockSlicer = (maxBlocks, maxBytes) => {
    const safeMaxBlocks = Math.max(1, maxBlocks);
    const safeMaxBytes = Math.max(256, maxBytes);
    const buf = terminal.buffer.active;

    if (boundaries.length === 0) {
      // Fallback when shell hasn't emitted OSC 133 yet: tail recent buffer lines.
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
    dispose: () => {
      osc7.dispose();
      osc133.dispose();
      pendingPromptMarker?.dispose();
      pendingPromptMarker = null;
      for (const b of boundaries) {
        b.start.dispose();
        b.end?.dispose();
        b.promptStart?.dispose();
      }
      boundaries.length = 0;
    },
  };
}
