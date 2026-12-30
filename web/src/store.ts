// App-wide state: the hierarchy tree and live terminal status, kept fresh from SSE.

import { useSyncExternalStore } from "react";
import { api, events } from "./api";
import { phoneStatus, turnKey, type TurnMark } from "./navigation";
import type { LiveInfo, Tree } from "./types";

export interface Toast {
  id: number;
  title: string;
  body: string;
  url: string;
}

interface State {
  tree: Tree | null;
  treeError: string | null;
  live: LiveInfo[];
  bySession: Map<string, LiveInfo>;
  byAddress: Map<string, LiveInfo>;
  connected: boolean;
  /** Sessions started from the phone until their bridge says hello; a fork already has history. */
  launches: Map<string, { project: string; error?: string; fork?: boolean }>;
  toasts: Toast[];
}

let state: State = { tree: null, treeError: null, live: [], bySession: new Map(), byAddress: new Map(), connected: false, launches: new Map(), toasts: [] };
const listeners = new Set<() => void>();

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useStore<T>(pick: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => pick(state));
}

export function trackLaunch(sid: string, project: string, error?: string, fork = false) {
  if (state.bySession.get(sid)?.bridge) return;
  const launches = new Map(state.launches);
  launches.set(sid, { project, error, fork });
  set({ launches });
}

const MARKS_KEY = "hm.agentTurns";
const marks = new Map<string, TurnMark>();
try {
  for (const [key, status] of JSON.parse(localStorage.getItem(MARKS_KEY) ?? "[]")) {
    if (typeof key === "string" && (status === "done" || status === "idle" || (Number.isSafeInteger(status) && status > 0))) marks.set(key, status);
  }
} catch { /* Storage is optional. */ }

function saveMarks() {
  while (marks.size > 256) marks.delete(marks.keys().next().value!);
  try { localStorage.setItem(MARKS_KEY, JSON.stringify([...marks])); } catch { /* Keep in memory. */ }
}

export function acknowledge(item: LiveInfo) {
  const current = state.byAddress.get(item.address);
  if (current?.status !== "done" || turnKey(current) !== turnKey(item)) return;
  marks.set(turnKey(item), "idle");
  saveMarks();
  setLive(state.live);
}

function setLive(items: LiveInfo[], patch: Partial<State> = {}) {
  // SSE sends a whole snapshot even when only one row changed.
  let changed = false;
  items = items.map((i) => {
    const key = turnKey(i);
    const before = marks.get(key);
    const status = phoneStatus(i, marks);
    const mark = marks.get(key);
    if (before !== mark) changed = true;
    const completedAt = typeof mark === "number" ? mark : undefined;
    if (status !== i.status || completedAt !== i.completedAt) i = { ...i, status, completedAt };
    const next = state.byAddress.get(i.address);
    return next && (Object.keys(i) as (keyof LiveInfo)[]).every((k) => next[k] === i[k]) ? next : i;
  });
  if (changed) saveMarks();
  const bySession = new Map<string, LiveInfo>();
  for (const i of items) if (i.sessionId && (!bySession.has(i.sessionId) || (!bySession.get(i.sessionId)!.status && i.status))) bySession.set(i.sessionId, i);
  const launches = new Map(state.launches);
  for (const [id] of launches) if (bySession.get(id)?.bridge) launches.delete(id);
  set({ ...patch, live: items, bySession, byAddress: new Map(items.map((i) => [i.address, i])), launches });
}

let loading: Promise<void> | null = null;
export function loadTree(): Promise<void> {
  if (loading) return loading;
  const live = state.live;
  loading = api<Tree>("/api/tree")
    .then((tree) => {
      // A newer SSE snapshot or a check tap can overtake the tree request.
      if (live === state.live) setLive(tree.live, { tree, treeError: null });
      else set({ tree, treeError: null });
    })
    .catch((e) => set({ treeError: String(e.message ?? e) }))
    .finally(() => (loading = null));
  return loading;
}

let toastId = 0;
export function toast(t: Omit<Toast, "id">) {
  const item = { ...t, id: ++toastId };
  set({ toasts: [...state.toasts.slice(-2), item] });
  setTimeout(() => set({ toasts: state.toasts.filter((x) => x.id !== item.id) }), 6000);
}
export function dismissToast(id: number) {
  set({ toasts: state.toasts.filter((x) => x.id !== id) });
}

let started = false;
export function startStore() {
  if (started) return;
  started = true;
  events.on("tree", (d) => {
    if (!state.tree || d.rev !== state.tree.rev) void loadTree();
  });
  events.on("live", (d) => setLive(d.items ?? []));
  events.on("resync", () => void loadTree());
  events.on("notify", (d) => {
    const here = location.hash === `#/s/${encodeURIComponent(d.sessionId ?? "")}`;
    if (!here || document.visibilityState !== "visible") toast({ title: d.title, body: d.body, url: d.url });
  });
  events.onStatus((ok) => set({ connected: ok }));
  void loadTree();
}
