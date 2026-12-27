export interface CoalescedCwdUpdate {
  path: string;
  host?: string;
}

export interface CoalescedPromptUpdate {
  kind: "A" | "B" | "C" | "D";
  promptState: "prompt" | "input" | "running";
  incrementPromptSeq?: boolean;
  lastExitCode?: number;
}

export interface FlushedPromptUpdate {
  promptState: "prompt" | "input" | "running";
  incrementPromptSeq: number;
  lastExitCode?: number;
}

export interface OscCoalescerCallbacks {
  onCwd?: (update: CoalescedCwdUpdate) => void;
  onPrompt?: (update: FlushedPromptUpdate) => void;
}

export interface OscCoalescerOptions {
  delayMs?: number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

export interface OscCoalescer {
  pushCwd: (update: CoalescedCwdUpdate) => void;
  pushPrompt: (update: CoalescedPromptUpdate) => void;
  dispose: () => void;
}

export function createOscCoalescer(
  callbacks: OscCoalescerCallbacks,
  options: OscCoalescerOptions = {}
): OscCoalescer {
  const delayMs = options.delayMs ?? 32;
  const setTimer =
    options.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => window.clearTimeout(id));

  let timerId: number | null = null;
  let disposed = false;

  let hasLastCwd = false;
  let lastCwdPath = "";
  let lastCwdHost: string | undefined;
  let pendingCwd: CoalescedCwdUpdate | null = null;

  let pendingPrompt: FlushedPromptUpdate | null = null;

  const flush = () => {
    timerId = null;
    if (disposed) return;

    const cwd = pendingCwd;
    pendingCwd = null;
    if (cwd) {
      hasLastCwd = true;
      lastCwdPath = cwd.path;
      lastCwdHost = cwd.host;
      callbacks.onCwd?.(cwd);
    }

    const prompt = pendingPrompt;
    pendingPrompt = null;
    if (prompt) {
      callbacks.onPrompt?.(prompt);
    }
  };

  const schedule = () => {
    if (disposed || timerId !== null) return;
    timerId = setTimer(flush, delayMs);
  };

  return {
    pushCwd(update) {
      if (disposed) return;
      if (
        !pendingCwd &&
        hasLastCwd &&
        update.path === lastCwdPath &&
        update.host === lastCwdHost
      ) {
        return;
      }
      pendingCwd = update;
      schedule();
    },

    pushPrompt(update) {
      if (disposed) return;
      const inc = update.incrementPromptSeq ? 1 : 0;
      if (!pendingPrompt) {
        pendingPrompt = {
          promptState: update.promptState,
          incrementPromptSeq: inc,
          lastExitCode: update.lastExitCode,
        };
      } else {
        pendingPrompt.promptState = update.promptState;
        pendingPrompt.incrementPromptSeq += inc;
        if (update.lastExitCode !== undefined) {
          pendingPrompt.lastExitCode = update.lastExitCode;
        }
      }
      schedule();
    },

    dispose() {
      disposed = true;
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      pendingCwd = null;
      pendingPrompt = null;
    },
  };
}
