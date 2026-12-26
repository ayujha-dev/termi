import type { Terminal } from "@xterm/xterm";
import type { PromptState } from "./ipc";

export interface DecodedOsc7 {
  path: string;
  host?: string;
}

export interface Osc133Update {
  promptState: PromptState;
  incrementPromptSeq?: boolean;
  lastExitCode?: number;
}

export interface OscCallbacks {
  onCwd?: (update: DecodedOsc7) => void;
  onPrompt?: (update: Osc133Update) => void;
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
      return { promptState: "prompt", incrementPromptSeq: true };
    case "B":
      return { promptState: "input" };
    case "C":
      return { promptState: "running" };
    case "D": {
      const codeRaw = parts[1]?.trim();
      const parsedCode =
        codeRaw !== undefined && codeRaw !== "" && /^-?\d+$/.test(codeRaw)
          ? Number.parseInt(codeRaw, 10)
          : undefined;
      return { promptState: "prompt", lastExitCode: parsedCode };
    }
    default:
      return null;
  }
}

/**
 * Registers xterm.js OSC 7 (CWD) and OSC 133 (prompt/command/exit) handlers
 * so the active tab chrome updates immediately as sequences render.
 * Authoritative `isRemote` and `inAltScreen` flags continue to sync from Rust's `pty://state`.
 */
export function attachOscParser(
  terminal: Terminal,
  callbacks: OscCallbacks
): { dispose: () => void } {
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
      callbacks.onPrompt?.(update);
    }
    return true;
  });

  return {
    dispose: () => {
      osc7.dispose();
      osc133.dispose();
    },
  };
}
