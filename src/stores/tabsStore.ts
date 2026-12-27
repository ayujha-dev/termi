import { create } from "zustand";
import { killPty, type PromptState, type PtyStateEvent } from "../lib/ipc";
import { useGitStore } from "./gitStore";
import { useOrbStore } from "./orbStore";

export type SplitDirection = "horizontal" | "vertical";

export interface LeafPane {
  type: "leaf";
  paneId: string;
  ptyId: string | null;
  shellId: string;
  cwd: string;
  host?: string;
  isRemote: boolean;
  promptState: PromptState;
  inAltScreen: boolean;
  promptSeq: number;
  lastExitCode?: number;
  title: string;
  exitCode?: number | null;
  exited: boolean;
  spawnNonce: number;
}

export interface SplitPane {
  type: "split";
  id: string;
  direction: SplitDirection;
  ratio: number;
  first: PaneNode;
  second: PaneNode;
}

export type PaneNode = LeafPane | SplitPane;

export interface Tab {
  id: string;
  root: PaneNode;
  activePaneId: string;
}

let seq = 1;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export function clampRatio(ratio: number): number {
  return Math.min(0.85, Math.max(0.15, ratio));
}

function makeLeaf(shellId = "auto", cwd = "~"): LeafPane {
  return {
    type: "leaf",
    paneId: nextId("pane"),
    ptyId: null,
    shellId,
    cwd,
    isRemote: false,
    promptState: "prompt",
    inAltScreen: false,
    promptSeq: 0,
    title: "shell",
    exitCode: undefined,
    exited: false,
    spawnNonce: 1,
  };
}

function makeTab(shellId = "auto", cwd = "~"): Tab {
  const leaf = makeLeaf(shellId, cwd);
  return {
    id: nextId("tab"),
    root: leaf,
    activePaneId: leaf.paneId,
  };
}

export function findLeaf(node: PaneNode, paneId: string): LeafPane | null {
  if (node.type === "leaf") {
    return node.paneId === paneId ? node : null;
  }
  return findLeaf(node.first, paneId) ?? findLeaf(node.second, paneId);
}

export function firstLeaf(node: PaneNode): LeafPane {
  if (node.type === "leaf") return node;
  return firstLeaf(node.first);
}

export function collectPaneIds(node: PaneNode, out: string[] = []): string[] {
  if (node.type === "leaf") {
    out.push(node.paneId);
    return out;
  }
  collectPaneIds(node.first, out);
  collectPaneIds(node.second, out);
  return out;
}

function collectPtyIds(node: PaneNode, out: string[] = []): string[] {
  if (node.type === "leaf") {
    if (node.ptyId) out.push(node.ptyId);
    return out;
  }
  collectPtyIds(node.first, out);
  collectPtyIds(node.second, out);
  return out;
}

function updateLeaf(
  node: PaneNode,
  paneId: string,
  updater: (leaf: LeafPane) => LeafPane
): PaneNode {
  if (node.type === "leaf") {
    return node.paneId === paneId ? updater(node) : node;
  }
  const first = updateLeaf(node.first, paneId, updater);
  const second = updateLeaf(node.second, paneId, updater);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

function updateLeafByPty(
  node: PaneNode,
  ptyId: string,
  updater: (leaf: LeafPane) => LeafPane
): PaneNode {
  if (node.type === "leaf") {
    return node.ptyId === ptyId ? updater(node) : node;
  }
  const first = updateLeafByPty(node.first, ptyId, updater);
  const second = updateLeafByPty(node.second, ptyId, updater);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

function splitNode(
  node: PaneNode,
  targetPaneId: string,
  direction: SplitDirection,
  newLeaf: LeafPane
): PaneNode {
  if (node.type === "leaf") {
    if (node.paneId !== targetPaneId) return node;
    return {
      type: "split",
      id: nextId("split"),
      direction,
      ratio: 0.5,
      first: node,
      second: newLeaf,
    };
  }
  const first = splitNode(node.first, targetPaneId, direction, newLeaf);
  const second = splitNode(node.second, targetPaneId, direction, newLeaf);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

function removeLeaf(
  node: PaneNode,
  targetPaneId: string
): { next: PaneNode | null; removedPtyId: string | null } {
  if (node.type === "leaf") {
    if (node.paneId === targetPaneId) {
      return { next: null, removedPtyId: node.ptyId };
    }
    return { next: node, removedPtyId: null };
  }

  const left = removeLeaf(node.first, targetPaneId);
  if (left.removedPtyId !== null || left.next !== node.first) {
    return {
      next: left.next ? { ...node, first: left.next } : node.second,
      removedPtyId: left.removedPtyId,
    };
  }

  const right = removeLeaf(node.second, targetPaneId);
  if (right.removedPtyId !== null || right.next !== node.second) {
    return {
      next: right.next ? { ...node, second: right.next } : node.first,
      removedPtyId: right.removedPtyId,
    };
  }

  return { next: node, removedPtyId: null };
}

function setSplitRatioInTree(
  node: PaneNode,
  splitId: string,
  ratio: number
): PaneNode {
  if (node.type === "leaf") return node;
  if (node.id === splitId) {
    return { ...node, ratio: clampRatio(ratio) };
  }
  const first = setSplitRatioInTree(node.first, splitId, ratio);
  const second = setSplitRatioInTree(node.second, splitId, ratio);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

function safeKill(ptyId: string | null) {
  if (ptyId) {
    void killPty(ptyId).catch(() => {});
  }
}

function cleanupPaneStores(paneId: string) {
  useGitStore.getState().removePane(paneId);
  useOrbStore.getState().removePane(paneId);
}

interface TabsState {
  tabs: Tab[];
  activeTabId: string;
  isResizingPane: boolean;
  setResizingPane: (resizing: boolean) => void;
  createTab: (options?: { shellId?: string; cwd?: string }) => void;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  cycleTab: (delta: 1 | -1) => void;
  selectTabIndex: (index: number) => void;
  setActivePane: (tabId: string, paneId: string) => void;
  splitActivePane: (direction: SplitDirection) => void;
  closePane: (tabId: string, paneId: string) => void;
  updateSplitRatio: (tabId: string, splitId: string, ratio: number) => void;
  setPanePty: (
    tabId: string,
    paneId: string,
    ptyId: string,
    shellId: string
  ) => void;
  markPtyExited: (ptyId: string, exitCode: number | null) => void;
  updatePaneStateByPty: (event: PtyStateEvent) => void;
  updatePaneOsc: (
    tabId: string,
    paneId: string,
    patch: {
      cwd?: string;
      host?: string;
      promptState?: PromptState;
      incrementPromptSeq?: number | boolean;
      lastExitCode?: number;
    }
  ) => void;
  switchPaneShell: (tabId: string, paneId: string, shellId: string) => void;
  restartPane: (tabId: string, paneId: string) => void;
  setPaneTitle: (tabId: string, paneId: string, title: string) => void;
}

const initialTab = makeTab();

export const useTabsStore = create<TabsState>((set, get) => ({
  tabs: [initialTab],
  activeTabId: initialTab.id,
  isResizingPane: false,
  setResizingPane: (isResizingPane) => set({ isResizingPane }),

  createTab: (options) => {
    const tab = makeTab(options?.shellId ?? "auto", options?.cwd ?? "~");
    set((state) => ({
      tabs: [...state.tabs, tab],
      activeTabId: tab.id,
    }));
  },

  closeTab: (tabId) => {
    const state = get();
    const target = state.tabs.find((t) => t.id === tabId);
    if (!target) return;

    for (const ptyId of collectPtyIds(target.root)) {
      safeKill(ptyId);
    }
    for (const paneId of collectPaneIds(target.root)) {
      cleanupPaneStores(paneId);
    }

    const remaining = state.tabs.filter((t) => t.id !== tabId);
    if (remaining.length === 0) {
      const fresh = makeTab();
      set({ tabs: [fresh], activeTabId: fresh.id });
      return;
    }

    const nextActive =
      state.activeTabId === tabId
        ? remaining[Math.max(0, state.tabs.indexOf(target) - 1)].id
        : state.activeTabId;
    set({ tabs: remaining, activeTabId: nextActive });
  },

  setActiveTab: (tabId) => {
    if (get().tabs.some((t) => t.id === tabId)) {
      set({ activeTabId: tabId });
    }
  },

  cycleTab: (delta) => {
    const { tabs, activeTabId } = get();
    if (tabs.length < 2) return;
    const idx = tabs.findIndex((t) => t.id === activeTabId);
    const nextIdx = (idx + delta + tabs.length) % tabs.length;
    set({ activeTabId: tabs[nextIdx].id });
  },

  selectTabIndex: (index) => {
    const { tabs } = get();
    if (index >= 0 && index < tabs.length) {
      set({ activeTabId: tabs[index].id });
    }
  },

  setActivePane: (tabId, paneId) => {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId ? { ...tab, activePaneId: paneId } : tab
      ),
    }));
  },

  splitActivePane: (direction) => {
    const state = get();
    const activeTab = state.tabs.find((t) => t.id === state.activeTabId);
    if (!activeTab) return;
    const activeLeaf = findLeaf(activeTab.root, activeTab.activePaneId);
    const sibling = makeLeaf(
      activeLeaf?.shellId ?? "auto",
      activeLeaf?.cwd ?? "~"
    );

    set({
      tabs: state.tabs.map((tab) =>
        tab.id === activeTab.id
          ? {
              ...tab,
              root: splitNode(tab.root, activeTab.activePaneId, direction, sibling),
              activePaneId: sibling.paneId,
            }
          : tab
      ),
    });
  },

  closePane: (tabId, paneId) => {
    const state = get();
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab) return;

    const { next, removedPtyId } = removeLeaf(tab.root, paneId);
    safeKill(removedPtyId);
    cleanupPaneStores(paneId);

    if (!next) {
      get().closeTab(tabId);
      return;
    }

    const nextActivePaneId = findLeaf(next, tab.activePaneId)
      ? tab.activePaneId
      : firstLeaf(next).paneId;

    set({
      tabs: state.tabs.map((t) =>
        t.id === tabId
          ? { ...t, root: next, activePaneId: nextActivePaneId }
          : t
      ),
    });
  },

  updateSplitRatio: (tabId, splitId, ratio) => {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId
          ? { ...tab, root: setSplitRatioInTree(tab.root, splitId, ratio) }
          : tab
      ),
    }));
  },

  setPanePty: (tabId, paneId, ptyId, shellId) => {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId
          ? {
              ...tab,
              root: updateLeaf(tab.root, paneId, (leaf) => ({
                ...leaf,
                ptyId,
                shellId,
                title: leaf.title === "shell" ? shellId : leaf.title,
                exited: false,
                exitCode: undefined,
              })),
            }
          : tab
      ),
    }));
  },

  markPtyExited: (ptyId, exitCode) => {
    set((state) => ({
      tabs: state.tabs.map((tab) => ({
        ...tab,
        root: updateLeafByPty(tab.root, ptyId, (leaf) => ({
          ...leaf,
          exited: true,
          exitCode,
        })),
      })),
    }));
  },

  updatePaneStateByPty: (event) => {
    set((state) => {
      let changed = false;
      const nextTabs = state.tabs.map((tab) => {
        const nextRoot = updateLeafByPty(tab.root, event.ptyId, (leaf) => {
          const nextCwd = event.cwd || leaf.cwd;
          const nextPromptSeq = Math.max(leaf.promptSeq, event.promptSeq);
          const nextExit =
            event.lastExitCode !== undefined
              ? event.lastExitCode
              : leaf.lastExitCode;
          if (
            nextCwd === leaf.cwd &&
            event.host === leaf.host &&
            event.isRemote === leaf.isRemote &&
            event.promptState === leaf.promptState &&
            event.inAltScreen === leaf.inAltScreen &&
            nextPromptSeq === leaf.promptSeq &&
            nextExit === leaf.lastExitCode
          ) {
            return leaf;
          }
          return {
            ...leaf,
            cwd: nextCwd,
            host: event.host,
            isRemote: event.isRemote,
            promptState: event.promptState,
            inAltScreen: event.inAltScreen,
            promptSeq: nextPromptSeq,
            lastExitCode: nextExit,
          };
        });
        if (nextRoot === tab.root) return tab;
        changed = true;
        return { ...tab, root: nextRoot };
      });
      return changed ? { tabs: nextTabs } : state;
    });
  },

  updatePaneOsc: (tabId, paneId, patch) => {
    set((state) => {
      let changed = false;
      const seqDelta =
        typeof patch.incrementPromptSeq === "number"
          ? patch.incrementPromptSeq
          : patch.incrementPromptSeq
            ? 1
            : 0;
      const nextTabs = state.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const nextRoot = updateLeaf(tab.root, paneId, (leaf) => {
          const nextCwd = patch.cwd !== undefined ? patch.cwd : leaf.cwd;
          const nextHost = patch.host !== undefined ? patch.host : leaf.host;
          const nextPromptState =
            patch.promptState !== undefined
              ? patch.promptState
              : leaf.promptState;
          const nextPromptSeq = leaf.promptSeq + seqDelta;
          const nextExit =
            patch.lastExitCode !== undefined
              ? patch.lastExitCode
              : leaf.lastExitCode;
          if (
            nextCwd === leaf.cwd &&
            nextHost === leaf.host &&
            nextPromptState === leaf.promptState &&
            nextPromptSeq === leaf.promptSeq &&
            nextExit === leaf.lastExitCode
          ) {
            return leaf;
          }
          return {
            ...leaf,
            cwd: nextCwd,
            host: nextHost,
            promptState: nextPromptState,
            promptSeq: nextPromptSeq,
            lastExitCode: nextExit,
          };
        });
        if (nextRoot === tab.root) return tab;
        changed = true;
        return { ...tab, root: nextRoot };
      });
      return changed ? { tabs: nextTabs } : state;
    });
  },

  switchPaneShell: (tabId, paneId, shellId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    const leaf = tab ? findLeaf(tab.root, paneId) : null;
    if (!leaf) return;
    if (leaf.shellId === shellId && !leaf.exited) return;
    if (leaf.ptyId) {
      safeKill(leaf.ptyId);
    }

    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              root: updateLeaf(t.root, paneId, (cur) => ({
                ...cur,
                ptyId: null,
                shellId,
                title: shellId,
                promptState: "prompt",
                inAltScreen: false,
                exited: false,
                exitCode: undefined,
                spawnNonce: cur.spawnNonce + 1,
              })),
            }
          : t
      ),
    }));
  },

  restartPane: (tabId, paneId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    const leaf = tab ? findLeaf(tab.root, paneId) : null;
    if (leaf?.ptyId) {
      safeKill(leaf.ptyId);
    }

    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              root: updateLeaf(t.root, paneId, (cur) => ({
                ...cur,
                ptyId: null,
                exited: false,
                exitCode: undefined,
                spawnNonce: cur.spawnNonce + 1,
              })),
            }
          : t
      ),
    }));
  },

  setPaneTitle: (tabId, paneId, title) => {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId
          ? {
              ...tab,
              root: updateLeaf(tab.root, paneId, (leaf) =>
                leaf.title === title ? leaf : { ...leaf, title }
              ),
            }
          : tab
      ),
    }));
  },
}));
