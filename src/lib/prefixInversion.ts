export type PrefixBuffer = "" | "?" | "??";

export interface PrefixInversionState {
  atEmptyPrompt: boolean;
  prefix: PrefixBuffer;
}

export interface PrefixInversionContext {
  isRemote: boolean;
  inAltScreen: boolean;
  running: boolean;
}

export interface PrefixInversionResult {
  next: PrefixInversionState;
  triggered: boolean;
  suppressByte: boolean;
  eraseSequence?: string;
}

export function createPrefixInversionState(): PrefixInversionState {
  return { atEmptyPrompt: false, prefix: "" };
}

export function resetForPrompt(): PrefixInversionState {
  return { atEmptyPrompt: true, prefix: "" };
}

export function clearPromptState(): PrefixInversionState {
  return { atEmptyPrompt: false, prefix: "" };
}

/**
 * Pure column-0 `?? ` prefix-inversion matcher.
 * Tracks only exact single-byte transitions "" -> "?" -> "??" -> " ".
 * Any other byte (leading space, escape sequence, Backspace, Enter, paste > 1 byte)
 * disables interception until the next OSC 133 prompt start.
 */
export function stepPrefixInversion(
  state: PrefixInversionState,
  data: string,
  ctx: PrefixInversionContext
): PrefixInversionResult {
  if (ctx.isRemote || ctx.inAltScreen || ctx.running || !state.atEmptyPrompt) {
    return {
      next: state.prefix ? { atEmptyPrompt: false, prefix: "" } : state,
      triggered: false,
      suppressByte: false,
    };
  }

  if (data.length !== 1) {
    return {
      next: { atEmptyPrompt: false, prefix: "" },
      triggered: false,
      suppressByte: false,
    };
  }

  if (state.prefix === "" && data === "?") {
    return {
      next: { atEmptyPrompt: true, prefix: "?" },
      triggered: false,
      suppressByte: false,
    };
  }

  if (state.prefix === "?" && data === "?") {
    return {
      next: { atEmptyPrompt: true, prefix: "??" },
      triggered: false,
      suppressByte: false,
    };
  }

  if (state.prefix === "??" && data === " ") {
    return {
      next: { atEmptyPrompt: false, prefix: "" },
      triggered: true,
      suppressByte: true,
      eraseSequence: "\x7f\x7f",
    };
  }

  return {
    next: { atEmptyPrompt: false, prefix: "" },
    triggered: false,
    suppressByte: false,
  };
}
