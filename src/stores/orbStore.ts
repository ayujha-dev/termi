import { create } from "zustand";
import {
  cancelAiRequest,
  summarizeSession,
  type CommandSuggestion,
  type SummaryBlock,
} from "../lib/ipc";
import { isLocalAiUrl } from "../lib/aiUrl";
import { slicePaneBlocks } from "../lib/oscParser";
import { useConfigStore } from "./configStore";
import { findLeaf, useTabsStore } from "./tabsStore";

export type OrbMode = "active" | "dormant";
export type OrbActivity = "idle" | "thinking" | "success" | "error";
export type OrbSignal = "none" | "pulse" | "tilt" | "shockwave";

export type PendingSuggestion =
  | {
      status: "loading";
      requestId: string;
      trigger: "suggest" | "fix";
      model: string;
      intent?: string;
      failedCommand?: string;
    }
  | {
      status: "ready";
      requestId: string;
      trigger: "suggest" | "fix";
      model: string;
      suggestion: CommandSuggestion;
    }
  | {
      status: "error";
      requestId: string;
      trigger: "suggest" | "fix";
      model: string;
      intent?: string;
      failedCommand?: string;
      error: string;
    };

export interface SummaryMeta {
  inputBytes: number;
  redactedCount: number;
  blocksUsed?: number;
}

export interface PaneSummaryState {
  status: "idle" | "streaming" | "done" | "error";
  summaryId: string | null;
  text: string;
  error: string | null;
  egressAckedUrl: string | null;
  pendingEgressBlocks: SummaryBlock[] | null;
  meta: SummaryMeta | null;
}

export interface BlockContext {
  command?: string;
  output: string;
  exitCode?: number;
}

export interface ExplainState {
  status: "idle" | "loading" | "done" | "error";
  requestId: string | null;
  text: string;
  error: string | null;
}

const utf8Encoder = new TextEncoder();

export function estimateBlockBytes(blocks: SummaryBlock[]): number {
  return blocks.reduce(
    (sum, b) =>
      sum +
      utf8Encoder.encode(b.output).byteLength +
      (b.command ? utf8Encoder.encode(b.command).byteLength : 0),
    0
  );
}

export const EMPTY_SUMMARY_STATE: PaneSummaryState = Object.freeze({
  status: "idle",
  summaryId: null,
  text: "",
  error: null,
  egressAckedUrl: null,
  pendingEgressBlocks: null,
  meta: null,
});

export function createEmptySummaryState(): PaneSummaryState {
  return { ...EMPTY_SUMMARY_STATE };
}

function getPtyIdForPane(paneId: string): string | null {
  const { tabs } = useTabsStore.getState();
  for (const tab of tabs) {
    const leaf = findLeaf(tab.root, paneId);
    if (leaf) return leaf.ptyId;
  }
  return null;
}

function patchPaneSummary(
  prev: Record<string, PaneSummaryState>,
  paneId: string,
  patch: Partial<PaneSummaryState>
): Record<string, PaneSummaryState> {
  const cur = prev[paneId] ?? createEmptySummaryState();
  return {
    ...prev,
    [paneId]: { ...cur, ...patch },
  };
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return err instanceof Error ? err.message : fallback;
}

interface OrbState {
  mode: OrbMode;
  activity: OrbActivity;
  activityKind: "suggest" | "summary" | "git" | null;
  popoverOpen: boolean;
  focusInputNonce: number;
  focusReviewNonce: number;
  signal: OrbSignal;
  signalNonce: number;
  blockContext: BlockContext | null;
  explain: ExplainState;
  pendingByPane: Record<string, PendingSuggestion>;
  summariesByPane: Record<string, PaneSummaryState>;

  setMode: (mode: OrbMode) => void;
  toggleMode: () => void;
  setActivity: (activity: OrbActivity, kind?: OrbState["activityKind"]) => void;
  fireSignal: (signal: Exclude<OrbSignal, "none">) => void;
  clearSignal: () => void;
  openPopover: (opts?: {
    blockContext?: BlockContext | null;
    focusInput?: boolean;
  }) => void;
  closePopover: () => void;
  clearBlockContext: () => void;
  setExplainState: (patch: Partial<ExplainState>) => void;
  cancelExplain: () => Promise<void>;
  setPending: (paneId: string, pending: PendingSuggestion | null) => void;
  requestReviewFocus: () => void;
  cancelSuggest: (paneId: string) => Promise<void>;
  startSummary: (paneId: string, blocksOverride?: SummaryBlock[]) => Promise<void>;
  confirmSummaryEgress: (paneId: string) => Promise<void>;
  dismissSummaryEgress: (paneId: string) => void;
  cancelSummary: (paneId: string) => Promise<void>;
  removePane: (paneId: string) => void;
}

const DEFAULT_EXPLAIN: ExplainState = {
  status: "idle",
  requestId: null,
  text: "",
  error: null,
};

export const useOrbStore = create<OrbState>((set, get) => ({
  mode: "active",
  activity: "idle",
  activityKind: null,
  popoverOpen: false,
  focusInputNonce: 0,
  focusReviewNonce: 0,
  signal: "none",
  signalNonce: 0,
  blockContext: null,
  explain: DEFAULT_EXPLAIN,
  pendingByPane: {},
  summariesByPane: {},

  setMode: (mode) => set({ mode }),

  toggleMode: () =>
    set((s) => ({ mode: s.mode === "active" ? "dormant" : "active" })),

  setActivity: (activity, kind = null) =>
    set({ activity, activityKind: activity === "idle" ? null : kind }),

  fireSignal: (signal) =>
    set((s) => ({ signal, signalNonce: s.signalNonce + 1 })),

  clearSignal: () => set({ signal: "none" }),

  openPopover: (opts) =>
    set((s) => {
      const nextBlockContext =
        opts && "blockContext" in opts ? (opts.blockContext ?? null) : s.blockContext;
      const contextChanged =
        opts && "blockContext" in opts && opts.blockContext !== s.blockContext;
      return {
        popoverOpen: true,
        blockContext: nextBlockContext,
        explain: contextChanged ? DEFAULT_EXPLAIN : s.explain,
        focusInputNonce: opts?.focusInput
          ? s.focusInputNonce + 1
          : s.focusInputNonce,
      };
    }),

  closePopover: () => set({ popoverOpen: false }),

  clearBlockContext: () =>
    set((s) => {
      if (s.explain.requestId && s.explain.status === "loading") {
        void cancelAiRequest("explain", s.explain.requestId).catch(() => {});
      }
      return { blockContext: null, explain: DEFAULT_EXPLAIN };
    }),

  setExplainState: (patch) =>
    set((s) => ({ explain: { ...s.explain, ...patch } })),

  cancelExplain: async () => {
    const reqId = get().explain.requestId;
    if (reqId) {
      await cancelAiRequest("explain", reqId).catch(() => {});
    }
    set((s) => ({
      activity: s.activityKind === "suggest" ? "idle" : s.activity,
      activityKind: s.activityKind === "suggest" ? null : s.activityKind,
      explain: { ...s.explain, status: "idle", requestId: null },
    }));
  },

  setPending: (paneId, pending) =>
    set((s) => {
      const next = { ...s.pendingByPane };
      if (pending === null) {
        delete next[paneId];
      } else {
        next[paneId] = pending;
      }
      return { pendingByPane: next };
    }),

  requestReviewFocus: () =>
    set((s) => ({ focusReviewNonce: s.focusReviewNonce + 1 })),

  cancelSuggest: async (paneId) => {
    const pending = get().pendingByPane[paneId];
    if (pending && pending.status === "loading") {
      await cancelAiRequest("cmd", pending.requestId).catch(() => {});
    }
    get().setPending(paneId, null);
    set((s) =>
      s.activityKind === "suggest" ? { activity: "idle", activityKind: null } : {}
    );
  },

  startSummary: async (paneId, blocksOverride) => {
    const aiCfg = useConfigStore.getState().config.ai;
    const ptyId = getPtyIdForPane(paneId);
    if (!ptyId) {
      set((s) => ({
        summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
          status: "error",
          error: "No active terminal session.",
          pendingEgressBlocks: null,
        }),
      }));
      return;
    }

    const blocks =
      blocksOverride ??
      slicePaneBlocks(paneId, aiCfg.max_osc_blocks, aiCfg.max_input_bytes);
    if (blocks.length === 0) {
      set((s) => ({
        summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
          status: "error",
          error: "No terminal output captured yet.",
          pendingEgressBlocks: null,
        }),
      }));
      return;
    }

    const current = get().summariesByPane[paneId] ?? createEmptySummaryState();
    const isLocal = isLocalAiUrl(aiCfg.base_url);
    if (!isLocal && current.egressAckedUrl !== aiCfg.base_url) {
      set((s) => ({
        summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
          pendingEgressBlocks: blocks,
          error: null,
        }),
      }));
      return;
    }

    if (current.summaryId && current.status === "streaming") {
      void cancelAiRequest("summary", current.summaryId).catch(() => {});
    }

    const summaryId = `sum-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({
      activity: "thinking",
      activityKind: "summary",
      summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
        status: "streaming",
        summaryId,
        text: "",
        error: null,
        pendingEgressBlocks: null,
        meta: {
          inputBytes: estimateBlockBytes(blocks),
          redactedCount: 0,
        },
      }),
    }));

    try {
      await summarizeSession({
        summaryId,
        ptyId,
        blocks,
        onEvent: (ev) => {
          const latest = get().summariesByPane[paneId];
          if (!latest || latest.summaryId !== summaryId) return;

          if (ev.type === "started") {
            set((s) => ({
              summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
                meta: {
                  inputBytes: ev.inputBytes,
                  redactedCount: ev.redactedCount,
                },
              }),
            }));
          } else if (ev.type === "delta") {
            set((s) => {
              const cur = s.summariesByPane[paneId];
              if (!cur || cur.summaryId !== summaryId) return {};
              return {
                summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
                  text: cur.text + ev.text,
                }),
              };
            });
          } else if (ev.type === "done") {
            set((s) => ({
              activity: "success",
              activityKind: null,
              signal: "pulse",
              signalNonce: s.signalNonce + 1,
              summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
                status: "done",
                summaryId: null,
                meta: {
                  inputBytes: ev.inputBytes,
                  redactedCount: ev.redactedCount,
                  blocksUsed: ev.blocksUsed,
                },
              }),
            }));
          } else if (ev.type === "error") {
            set((s) => ({
              activity: "error",
              activityKind: null,
              signal: "tilt",
              signalNonce: s.signalNonce + 1,
              summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
                status: "error",
                summaryId: null,
                error: ev.message,
              }),
            }));
          }
        },
      });
    } catch (err) {
      const latest = get().summariesByPane[paneId];
      if (!latest || latest.summaryId !== summaryId) return;
      set((s) => ({
        activity: "error",
        activityKind: null,
        signal: "tilt",
        signalNonce: s.signalNonce + 1,
        summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
          status: "error",
          summaryId: null,
          error: extractErrorMessage(err, "Failed to summarize session"),
        }),
      }));
    }
  },

  confirmSummaryEgress: async (paneId) => {
    const aiCfg = useConfigStore.getState().config.ai;
    const cur = get().summariesByPane[paneId];
    const blocks = cur?.pendingEgressBlocks;
    if (!blocks) return;
    set((s) => ({
      summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
        egressAckedUrl: aiCfg.base_url,
        pendingEgressBlocks: null,
      }),
    }));
    await get().startSummary(paneId, blocks);
  },

  dismissSummaryEgress: (paneId) =>
    set((s) => ({
      summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
        pendingEgressBlocks: null,
      }),
    })),

  cancelSummary: async (paneId) => {
    const cur = get().summariesByPane[paneId];
    if (!cur) return;
    const id = cur.summaryId;
    set((s) => ({
      activity: s.activityKind === "summary" ? "idle" : s.activity,
      activityKind: s.activityKind === "summary" ? null : s.activityKind,
      summariesByPane: patchPaneSummary(s.summariesByPane, paneId, {
        summaryId: null,
        status: cur.text ? "done" : "idle",
      }),
    }));
    if (id) {
      await cancelAiRequest("summary", id).catch(() => {});
    }
  },

  removePane: (paneId) => {
    const state = get();
    const summary = state.summariesByPane[paneId];
    if (summary?.summaryId) {
      void cancelAiRequest("summary", summary.summaryId).catch(() => {});
    }
    const pending = state.pendingByPane[paneId];
    if (pending?.status === "loading") {
      void cancelAiRequest("cmd", pending.requestId).catch(() => {});
    }
    set((s) => {
      const nextPending = { ...s.pendingByPane };
      delete nextPending[paneId];
      const nextSummaries = { ...s.summariesByPane };
      delete nextSummaries[paneId];
      return {
        pendingByPane: nextPending,
        summariesByPane: nextSummaries,
      };
    });
  },
}));
