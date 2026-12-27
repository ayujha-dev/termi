import { create } from "zustand";
import {
  gitCheckRemoteDrift,
  gitFetch,
  gitListBranches,
  gitPull,
  gitPush,
  gitRemoteWebInfo,
  gitSwitchBranch,
  listenGitDrift,
  listenGitStatus,
  watchRepo,
  type BranchInfo,
  type GitActionResult,
  type GitDriftResult,
  type GitStatus,
  type RemoteWebInfo,
} from "../lib/ipc";
import { useConfigStore } from "./configStore";
import { useOrbStore } from "./orbStore";

export interface PaneGitState {
  status: GitStatus | null;
  drift: GitDriftResult | null;
  busyAction: string | null;
  lastResult: GitActionResult | null;
  terminalFallbackCmd: string | null;
  branches: BranchInfo[] | null;
  branchesLoading: boolean;
  remoteWebInfo: RemoteWebInfo | null;
  remoteWebInfoLoading: boolean;
  watchKey: string | null;
}

export function createEmptyPaneGitState(): PaneGitState {
  return {
    status: null,
    drift: null,
    busyAction: null,
    lastResult: null,
    terminalFallbackCmd: null,
    branches: null,
    branchesLoading: false,
    remoteWebInfo: null,
    remoteWebInfoLoading: false,
    watchKey: null,
  };
}

export function formatGitFallbackCmd(action: "fetch" | "pull" | "push"): string {
  return `git ${action}`;
}

interface GitState {
  panes: Record<string, PaneGitState>;
  ensurePane: (
    paneId: string,
    cwd: string | null,
    isRemote: boolean,
    enabled: boolean
  ) => Promise<void>;
  refreshStatus: (paneId: string, cwd: string) => Promise<void>;
  removePane: (paneId: string) => void;
  fetch: (cwd: string, paneId: string) => Promise<GitActionResult>;
  pull: (cwd: string, paneId: string) => Promise<GitActionResult>;
  push: (cwd: string, paneId: string) => Promise<GitActionResult>;
  checkDrift: (
    cwd: string,
    force: boolean,
    paneId: string
  ) => Promise<GitDriftResult>;
  switchBranch: (
    cwd: string,
    branch: string,
    paneId: string
  ) => Promise<GitActionResult>;
  loadBranches: (cwd: string, paneId: string) => Promise<void>;
  loadRemoteWebInfo: (cwd: string, paneId: string) => Promise<void>;
}

function patchPane(
  panes: Record<string, PaneGitState>,
  paneId: string,
  patch: Partial<PaneGitState>
): Record<string, PaneGitState> {
  const cur = panes[paneId] ?? createEmptyPaneGitState();
  return {
    ...panes,
    [paneId]: { ...cur, ...patch },
  };
}

function notifyOrbGitResult(ok: boolean) {
  const orb = useOrbStore.getState();
  if (ok) {
    orb.setActivity("success", null);
    orb.fireSignal("shockwave");
  } else {
    orb.setActivity("error", null);
    orb.fireSignal("tilt");
  }
}

export const useGitStore = create<GitState>((set, get) => ({
  panes: {},

  ensurePane: async (paneId, cwd, isRemote, enabled) => {
    const effectiveCwd = cwd && cwd !== "~" ? cwd : null;
    const key = `${effectiveCwd ?? ""}:${isRemote ? 1 : 0}:${enabled ? 1 : 0}`;
    const existing = get().panes[paneId];

    if (!enabled || isRemote || !effectiveCwd) {
      if (existing?.watchKey && existing.watchKey !== key) {
        void watchRepo(paneId, null).catch(() => {});
      }
      set((s) => ({
        panes: patchPane(s.panes, paneId, {
          status: null,
          drift: null,
          lastResult: null,
          terminalFallbackCmd: null,
          branches: null,
          remoteWebInfo: null,
          watchKey: key,
        }),
      }));
      return;
    }

    if (existing?.watchKey === key) return;

    const prevRoot = existing?.status?.repoRoot ?? null;
    set((s) => ({
      panes: patchPane(s.panes, paneId, {
        watchKey: key,
        drift: existing?.status ? existing.drift : null,
        lastResult: null,
        terminalFallbackCmd: null,
        branches: null,
        remoteWebInfo: null,
      }),
    }));

    try {
      const next = await watchRepo(paneId, effectiveCwd);
      // Guard against stale async responses after cwd/pane changes.
      if (get().panes[paneId]?.watchKey !== key) return;

      if (!next && prevRoot) {
        void watchRepo(paneId, null).catch(() => {});
      } else if (next && prevRoot && next.repoRoot !== prevRoot) {
        // Switching directly between two repos: ensure old root watch is released cleanly.
        void watchRepo(paneId, null)
          .then(() => {
            if (get().panes[paneId]?.watchKey === key) {
              return watchRepo(paneId, effectiveCwd);
            }
            return null;
          })
          .then((rewatched) => {
            if (rewatched && get().panes[paneId]?.watchKey === key) {
              set((s) => ({
                panes: patchPane(s.panes, paneId, { status: rewatched }),
              }));
            }
          })
          .catch(() => {});
      }

      set((s) => ({
        panes: patchPane(s.panes, paneId, {
          status: next,
          ...(next && prevRoot && next.repoRoot !== prevRoot
            ? { drift: null, branches: null, remoteWebInfo: null }
            : {}),
        }),
      }));
    } catch {
      if (get().panes[paneId]?.watchKey === key) {
        set((s) => ({
          panes: patchPane(s.panes, paneId, { status: null }),
        }));
      }
    }
  },

  refreshStatus: async (paneId, cwd) => {
    const gitCfg = useConfigStore.getState().config.git;
    if (!gitCfg.enabled || !cwd || cwd === "~") return;
    const expectedKey = get().panes[paneId]?.watchKey;
    try {
      const next = await watchRepo(paneId, cwd);
      if (get().panes[paneId]?.watchKey === expectedKey) {
        set((s) => ({
          panes: patchPane(s.panes, paneId, { status: next }),
        }));
      }
    } catch {
      // Ignore transient refresh failures.
    }
  },

  removePane: (paneId) => {
    void watchRepo(paneId, null).catch(() => {});
    set((s) => {
      if (!(paneId in s.panes)) return {};
      const next = { ...s.panes };
      delete next[paneId];
      return { panes: next };
    });
  },

  checkDrift: async (cwd, force, paneId) => {
    const res = await gitCheckRemoteDrift(cwd, force, paneId);
    if (res.state !== "skipped_cooldown") {
      set((s) => ({
        panes: patchPane(s.panes, paneId, { drift: res }),
      }));
    }
    return res;
  },

  fetch: async (cwd, paneId) => {
    const orb = useOrbStore.getState();
    set((s) => ({
      panes: patchPane(s.panes, paneId, {
        busyAction: "fetch",
        terminalFallbackCmd: null,
      }),
    }));
    orb.setActivity("thinking", "git");

    try {
      const res = await gitFetch(cwd);
      set((s) => ({
        panes: patchPane(s.panes, paneId, {
          lastResult: res,
          terminalFallbackCmd: res.authRequired
            ? formatGitFallbackCmd("fetch")
            : null,
        }),
      }));
      if (res.ok) {
        await get().refreshStatus(paneId, cwd);
        await get().checkDrift(cwd, true, paneId).catch(() => {});
      }
      notifyOrbGitResult(res.ok);
      return res;
    } catch (err) {
      notifyOrbGitResult(false);
      throw err;
    } finally {
      set((s) => ({
        panes: patchPane(s.panes, paneId, { busyAction: null }),
      }));
    }
  },

  pull: async (cwd, paneId) => {
    const orb = useOrbStore.getState();
    const strategy = useConfigStore.getState().config.git.pull_strategy;
    set((s) => ({
      panes: patchPane(s.panes, paneId, {
        busyAction: "pull",
        terminalFallbackCmd: null,
      }),
    }));
    orb.setActivity("thinking", "git");

    try {
      const res = await gitPull(cwd, strategy);
      const needsFallback =
        res.authRequired || res.conflictedFiles.length > 0 || res.driftDetected;
      set((s) => ({
        panes: patchPane(s.panes, paneId, {
          lastResult: res,
          terminalFallbackCmd: needsFallback
            ? formatGitFallbackCmd("pull")
            : null,
        }),
      }));
      await get().refreshStatus(paneId, cwd);
      if (res.ok) {
        await get().checkDrift(cwd, true, paneId).catch(() => {});
      }
      notifyOrbGitResult(res.ok);
      return res;
    } catch (err) {
      notifyOrbGitResult(false);
      throw err;
    } finally {
      set((s) => ({
        panes: patchPane(s.panes, paneId, { busyAction: null }),
      }));
    }
  },

  push: async (cwd, paneId) => {
    const orb = useOrbStore.getState();
    set((s) => ({
      panes: patchPane(s.panes, paneId, {
        busyAction: "push",
        terminalFallbackCmd: null,
      }),
    }));
    orb.setActivity("thinking", "git");

    try {
      const res = await gitPush(cwd);
      const status = get().panes[paneId]?.status;
      set((s) => ({
        panes: patchPane(s.panes, paneId, {
          lastResult: res,
          terminalFallbackCmd: res.authRequired
            ? formatGitFallbackCmd("push")
            : null,
          ...(res.driftDetected
            ? {
                drift: {
                  state: "upstream_moved",
                  remote: status?.remote,
                  branch: status?.branch,
                  checkedAtMs: Date.now(),
                },
              }
            : {}),
        }),
      }));
      if (res.ok) {
        await get().refreshStatus(paneId, cwd);
        await get().checkDrift(cwd, true, paneId).catch(() => {});
      }
      notifyOrbGitResult(res.ok);
      return res;
    } catch (err) {
      notifyOrbGitResult(false);
      throw err;
    } finally {
      set((s) => ({
        panes: patchPane(s.panes, paneId, { busyAction: null }),
      }));
    }
  },

  switchBranch: async (cwd, branch, paneId) => {
    const orb = useOrbStore.getState();
    set((s) => ({
      panes: patchPane(s.panes, paneId, {
        busyAction: "switch",
        terminalFallbackCmd: null,
      }),
    }));
    orb.setActivity("thinking", "git");

    try {
      const res = await gitSwitchBranch(cwd, branch);
      set((s) => ({
        panes: patchPane(s.panes, paneId, { lastResult: res }),
      }));
      await get().refreshStatus(paneId, cwd);
      if (res.ok) {
        await get().loadBranches(cwd, paneId).catch(() => {});
        await get().loadRemoteWebInfo(cwd, paneId).catch(() => {});
        await get().checkDrift(cwd, false, paneId).catch(() => {});
      }
      notifyOrbGitResult(res.ok);
      return res;
    } catch (err) {
      const message =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : err instanceof Error
            ? err.message
            : "Branch switch failed";
      const failed: GitActionResult = {
        ok: false,
        action: "switch",
        driftDetected: false,
        authRequired: false,
        message,
        conflictedFiles: [],
      };
      set((s) => ({
        panes: patchPane(s.panes, paneId, { lastResult: failed }),
      }));
      notifyOrbGitResult(false);
      return failed;
    } finally {
      set((s) => ({
        panes: patchPane(s.panes, paneId, { busyAction: null }),
      }));
    }
  },

  loadBranches: async (cwd, paneId) => {
    set((s) => ({
      panes: patchPane(s.panes, paneId, { branchesLoading: true }),
    }));
    try {
      const branches = await gitListBranches(cwd);
      set((s) => ({
        panes: patchPane(s.panes, paneId, {
          branches,
          branchesLoading: false,
        }),
      }));
    } catch {
      set((s) => ({
        panes: patchPane(s.panes, paneId, { branchesLoading: false }),
      }));
    }
  },

  loadRemoteWebInfo: async (cwd, paneId) => {
    set((s) => ({
      panes: patchPane(s.panes, paneId, { remoteWebInfoLoading: true }),
    }));
    try {
      const remoteWebInfo = await gitRemoteWebInfo(cwd);
      set((s) => ({
        panes: patchPane(s.panes, paneId, {
          remoteWebInfo,
          remoteWebInfoLoading: false,
        }),
      }));
    } catch {
      set((s) => ({
        panes: patchPane(s.panes, paneId, { remoteWebInfoLoading: false }),
      }));
    }
  },
}));

let listenersBootstrapped = false;

export function bootstrapGitListeners(): void {
  if (listenersBootstrapped) return;
  listenersBootstrapped = true;

  void listenGitStatus((ev) => {
    useGitStore.setState((s) => {
      if (!(ev.paneId in s.panes)) return {};
      return { panes: patchPane(s.panes, ev.paneId, { status: ev.status }) };
    });
  });

  void listenGitDrift((ev) => {
    if (ev.drift.state === "skipped_cooldown") return;
    useGitStore.setState((s) => {
      if (!(ev.paneId in s.panes)) return {};
      return { panes: patchPane(s.panes, ev.paneId, { drift: ev.drift }) };
    });
  });
}
