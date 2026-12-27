import { isLocalAiUrl, isPlaintextRemoteUrl } from "./aiUrl";
import { useConfigStore } from "../stores/configStore";
import {
  EMPTY_SUMMARY_STATE,
  estimateBlockBytes,
  useOrbStore,
} from "../stores/orbStore";

export function useSessionSummary(paneId: string | null) {
  const aiBaseUrl = useConfigStore((s) => s.config.ai.base_url);
  const storedSummary = useOrbStore((s) =>
    paneId ? s.summariesByPane[paneId] : undefined
  );
  const summary = storedSummary ?? EMPTY_SUMMARY_STATE;
  const startSummary = useOrbStore((s) => s.startSummary);
  const confirmSummaryEgress = useOrbStore((s) => s.confirmSummaryEgress);
  const dismissSummaryEgress = useOrbStore((s) => s.dismissSummaryEgress);
  const cancelSummary = useOrbStore((s) => s.cancelSummary);

  return {
    summary,
    isLocal: isLocalAiUrl(aiBaseUrl),
    isPlaintextRemote: isPlaintextRemoteUrl(aiBaseUrl),
    pendingBytes: summary.pendingEgressBlocks
      ? estimateBlockBytes(summary.pendingEgressBlocks)
      : 0,
    start: () => (paneId ? startSummary(paneId) : Promise.resolve()),
    confirmEgress: () =>
      paneId ? confirmSummaryEgress(paneId) : Promise.resolve(),
    dismissEgress: () => {
      if (paneId) dismissSummaryEgress(paneId);
    },
    cancel: () => (paneId ? cancelSummary(paneId) : Promise.resolve()),
  };
}
