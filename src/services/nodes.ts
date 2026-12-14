import { useSyncExternalStore } from "react";
import { backend } from "./backend";
import type { NodeStatus, NodeSummary } from "../types/domain";

/**
 * Saved remote nodes and their live status, shared by the session form, the tab bar, quick
 * connect and the settings page. Each window keeps its own copy; the backend is the source of
 * truth (`node_list`, `node-status`).
 */

/** A pane asked for a node's password (its connection failed with `node_auth_required`). */
export interface NodeAuthRequest {
  id: string;
  /** Why: the backend's message (e.g. the node no longer trusts this computer). */
  reason?: string;
}

interface NodeStore {
  nodes: NodeSummary[];
  status: Record<string, NodeStatus>;
  /** The password prompt this window shows, if any. */
  auth: NodeAuthRequest | null;
}

let state: NodeStore = { nodes: [], status: {}, auth: null };
const listeners = new Set<() => void>();
/** Panes waiting for a node's password: reconnected once it is entered. */
const waiting = new Map<string, Map<string, () => void>>();
let started = false;

function set(patch: Partial<NodeStore>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

function start() {
  if (started) return;
  started = true;
  void nodeStore.refresh().then(() => nodeStore.refreshStatus());
  void backend
    .onNodeStatus((s) => {
      set({
        status: { ...state.status, [s.id]: s },
        nodes: state.nodes.map((n) => (n.id === s.id ? { ...n, online: s.online } : n)),
      });
    })
    .catch(() => undefined);
}

function subscribe(listener: () => void) {
  start();
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Whether a connection to this node waits for its owner to confirm it ("等待对方确认…"). */
export function isWaitingForOwner(status: NodeStatus | undefined): boolean {
  return Boolean(status?.waiting && !status.online && !status.error);
}

export function useNodeStore(): NodeStore {
  return useSyncExternalStore(subscribe, () => state);
}

export const nodeStore = {
  /** Saved nodes as last loaded (for code outside React, e.g. quick connect). */
  get nodes(): NodeSummary[] {
    start();
    return state.nodes;
  },
  async refresh() {
    try {
      set({ nodes: await backend.nodeList() });
    } catch {
      // No backend (plain browser) or nodes.json unreadable: keep what we have.
    }
  },
  /** Fetch the live status of the saved nodes (the settings page). */
  async refreshStatus() {
    const list = await Promise.all(state.nodes.map((n) => backend.nodeStatus(n.id).catch(() => null)));
    const status = { ...state.status };
    for (const s of list) if (s) status[s.id] = s;
    set({ status });
  },
  /** Saved or replaced after a successful login. */
  upsert(node: NodeSummary, status?: NodeStatus) {
    const nodes = state.nodes.some((n) => n.id === node.id) ? state.nodes.map((n) => (n.id === node.id ? node : n)) : [...state.nodes, node];
    set({ nodes, status: status ? { ...state.status, [node.id]: status } : state.status });
  },
  async rename(id: string, name: string) {
    await backend.nodeRename(id, name);
    set({ nodes: state.nodes.map((n) => (n.id === id ? { ...n, name: name.trim() } : n)) });
  },
  /** Sets (or with an empty string clears) a saved node's direct (LAN) address. */
  async setDirect(id: string, direct: string) {
    await backend.nodeSetDirect(id, direct);
    // The backend normalizes the address (`host` gains the default port); take its version.
    set({ nodes: await backend.nodeList() });
  },
  async remove(id: string) {
    await backend.nodeRemove(id);
    const status = { ...state.status };
    delete status[id];
    set({ nodes: state.nodes.filter((n) => n.id !== id), status });
  },
  /**
   * A pane needs `id`'s password: show the prompt (once per node) and run `retry` after a
   * successful login. `key` (the pane) replaces an earlier request of the same pane.
   */
  requestAuth(id: string, key: string, retry: () => void, reason?: string) {
    const panes = waiting.get(id) ?? new Map<string, () => void>();
    panes.set(key, retry);
    waiting.set(id, panes);
    if (!state.auth) set({ auth: { id, reason } });
  },
  /** The prompt closed: after a login (`ok`) the waiting panes reconnect; then the next node's prompt shows. */
  finishAuth(ok: boolean) {
    const current = state.auth;
    if (!current) return;
    const panes = waiting.get(current.id);
    waiting.delete(current.id);
    if (ok) panes?.forEach((retry) => retry());
    const next = waiting.keys().next();
    set({ auth: next.done ? null : { id: next.value } });
  },
};
