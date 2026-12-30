// Builds the two hierarchy views for the phone from org.json, the session
// index, herdr-core terminals, the herdr-app document and bridge hellos.
// Rules follow the desktop pi-projects mod (live(), sessionFromArgv(),
// projectSessions(), tree()).

import { orderedSessions, folderOf, type Org } from "../org-core/org.js";
import type { SessionMeta } from "./session-index.ts";
import type { AgyIndex, AgySummary } from "./agy.ts";
import type { Terminal } from "./herdr.ts";

export interface ProjectListItem {
  key: string;
  name: string;
  path: string;
  order?: number;
  pinned?: boolean;
}

export type Status = "idle" | "working" | "blocked" | "done" | "error";

export interface LiveInfo {
  address: string;
  sessionId: string | null;
  status: Status | null;
  app: string | null;
  harness: string | null;
  pi: boolean;
  space: string | null;
  tab: string | null;
  pane: string | null;
  title: string;
  created: number;
  turn: number;
  completedAt?: number;
  bridge: boolean;
  branchActions?: boolean;
  canReload?: boolean;
}

// pi --session <id> / --session-id <id>, also inside "sh -lic '...'" launch lines.
export function sessionFromArgv(argv: unknown): string | null {
  const line = (Array.isArray(argv) ? argv : []).join(" ");
  const m = line.match(/--session(?:-id)?[ =]([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return m ? m[1] : null;
}
export const runsPi = (argv: unknown): boolean => (Array.isArray(argv) ? argv : []).some((a) => /(^|\/)pi$/.test(a) || /(^|[\s;])pi\s/.test(a));

// pi titles its terminal "π - <session> - <folder>".
export function piTitle(title: string | undefined): string {
  const t = title ?? "";
  if (!/^π\s*-/.test(t)) return "";
  const body = t.replace(/^π\s*-\s*/, "");
  const end = body.lastIndexOf(" - ");
  return (end >= 0 ? body.slice(0, end) : body).trim();
}

const STATUSES = new Set(["idle", "working", "blocked", "done", "error"]);
export function statusOf(t: Terminal): Status | null {
  const raw = typeof t.status === "string" ? t.status : t.status?.state;
  return raw && STATUSES.has(raw) ? (raw as Status) : null;
}

interface PaneLoc {
  space: string;
  tab: string;
  pane: string;
}

/** terminal address → where it sits in the herdr-app layout. */
export function paneIndex(herdrApp: any): Map<string, PaneLoc> {
  const out = new Map<string, PaneLoc>();
  const walk = (node: any, space: string, tab: string) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "block" && typeof node.content?.terminal === "string") out.set(node.content.terminal, { space, tab, pane: String(node.id) });
    for (const c of Array.isArray(node.children) ? node.children : []) walk(c, space, tab);
  };
  for (const s of herdrApp?.spaces ?? []) for (const t of s.tabs ?? []) walk(t.root, s.id, t.id);
  return out;
}

export interface BridgeView {
  terminal: string;
  sessionId: string | null;
  branchActions?: boolean;
  canReload?: boolean;
}

/** Live terminals by pi session, plus agent terminals not tied to a pi session. */
export function liveSessions(terminals: Iterable<Terminal>, herdrApp: any, bridges: BridgeView[], overlay: (sid: string | null) => Status | null = () => null, agy?: AgyIndex) {
  const panes = paneIndex(herdrApp);
  const bridgeOf = new Map(bridges.map((b) => [b.terminal, b]));
  const sessions = new Map<string, LiveInfo>();
  const loose: LiveInfo[] = [];
  const all: LiveInfo[] = [];
  for (const t of terminals) {
    if (t.state && t.state !== "live") continue;
    const loc = panes.get(t.address) ?? null;
    const b = bridgeOf.get(t.address);
    const labelSid = t.labels?.["pi.session"] || null;
    const argvSid = runsPi(t.foreground?.argv) || runsPi(t.argv) ? sessionFromArgv(t.foreground?.argv) || sessionFromArgv(t.argv) : null;
    const app = (typeof t.status === "object" && t.status?.app) || null;
    const harness = t.labels?.["pi.harness"] ?? null;
    const native = !b && (app === "agy" || app === "antigravity" || harness === "agy" || harness === "antigravity");
    // Never resolve an AGY launch label as a pi session, even before its history exists.
    const sid = native ? agy?.resolve(t) ?? null : b?.sessionId || labelSid || argvSid;
    const pi = !native && !harness && (app === "pi" || Boolean(b) || runsPi(t.foreground?.argv));
    let status = statusOf(t);
    const over = overlay(sid);
    if (over) status = over;
    const info: LiveInfo = {
      address: t.address,
      sessionId: sid,
      status,
      app,
      harness,
      pi,
      space: loc?.space ?? t.labels?.["herdr.space"] ?? null,
      tab: loc?.tab ?? t.labels?.["herdr.tab"] ?? null,
      pane: loc?.pane ?? null,
      title: pi ? piTitle(t.title) || (t.title ?? "") : (sid && agy?.byId.get(sid)?.name) || t.title || "",
      created: t.created_ms ?? 0,
      turn: t.turn ?? 0,
      completedAt: status === "done" ? t.status_ms ?? undefined : undefined,
      bridge: Boolean(b),
      branchActions: b?.branchActions,
      canReload: b?.canReload === true,
    };
    all.push(info);
    if (sid) {
      const prev = sessions.get(sid);
      if (!prev || (!prev.status && info.status)) sessions.set(sid, info);
    } else if (app || harness) loose.push(info);
  }
  return { sessions, loose, all };
}

export interface TreeSession {
  id: string;
  title: string;
  kind: string;
  folderId: string | null;
  archived: boolean;
  pinned: boolean;
  mtime: number;
  created: string | null;
  parent: string | null;
  live: LiveInfo | null;
}

export interface TreeProject {
  key: string;
  name: string;
  path: string;
  pinned: boolean;
  expanded: boolean;
  spaceId: string | null;
  folders: Array<{ id: string; parentId: string | null; name: string; collapsed: boolean }>;
  sessions: TreeSession[];
}

export interface TreeSpace {
  id: string;
  name: string;
  folder: string | null;
  projectKey: string | null;
  tabs: Array<{ id: string; name: string; panes: Array<{ id: string; terminal: string; sessionId: string | null; status: Status | null; app: string | null; title: string; bridge: boolean }> }>;
}

export const sessionTitle = (s: { name?: string | null; first?: string | null }) => s.name || s.first || "未命名会话";

export function buildTree(input: {
  projects: ProjectListItem[];
  org: Org;
  index: Map<string, SessionMeta[]>;
  agy?: Map<string, AgySummary>;
  live: ReturnType<typeof liveSessions>;
  herdrApp: any;
}) {
  const { projects, org, index, live, herdrApp } = input;
  const spaces: any[] = herdrApp?.spaces ?? [];
  const spaceFor = (p: ProjectListItem) => spaces.find((s) => s.folder === p.path) ?? spaces.find((s) => s.name === p.name) ?? null;
  const spaceProject = new Map<string, string>();
  for (const p of projects) {
    const sp = spaceFor(p);
    if (sp && !spaceProject.has(sp.id)) spaceProject.set(sp.id, p.key);
  }
  const archived = new Set(org.archived);
  const pinned = new Set(org.pins.map((x) => x.id));

  const outProjects: TreeProject[] = projects.map((p) => {
    const proj = org.projects[p.key];
    const items = new Map<string, TreeSession>();
    const native = [...(input.agy?.values() ?? [])].filter((s) => s.cwd === p.path);
    const indexed = [...(index.get(p.key) ?? []), ...native].sort((a, b) => b.mtime - a.mtime);
    for (const s of indexed) {
      items.set(s.id, {
        id: s.id,
        title: sessionTitle(s),
        kind: input.agy?.has(s.id) ? "antigravity" : "pi",
        folderId: null,
        archived: false,
        pinned: false,
        mtime: s.mtime,
        created: "created" in s ? s.created : null,
        parent: s.parent,
        live: null,
      });
    }
    const mine = [...live.sessions.values(), ...live.loose].filter((info) => info.space && spaceProject.get(info.space) === p.key);
    for (const info of mine) {
      const id = info.sessionId ?? `terminal:${info.address}:${info.created}`;
      const old = items.get(id);
      if (!old && input.agy?.has(id)) continue;
      if (old) old.live = info;
      else
        items.set(id, {
          id,
          title: info.title || (info.harness ?? info.app ?? "pi"),
          kind: info.sessionId ? "pi" : (info.harness ?? info.app ?? "agent"),
          folderId: null,
          archived: false,
          pinned: false,
          mtime: info.created,
          created: null,
          parent: null,
          live: info,
        });
    }
    // Index sessions whose terminal sits in another space still show as running.
    for (const s of items.values()) if (!s.live) s.live = live.sessions.get(s.id) ?? null;
    const sessions = orderedSessions(proj, [...items.values()]);
    for (const s of sessions) {
      s.folderId = folderOf(proj, s.id);
      s.archived = archived.has(s.id);
      s.pinned = pinned.has(s.id);
    }
    return {
      key: p.key,
      name: p.name,
      path: p.path,
      pinned: Boolean(p.pinned),
      expanded: org.expanded.includes(p.key),
      spaceId: spaceFor(p)?.id ?? null,
      folders: (proj?.folders ?? []).map((f) => ({ id: f.id, parentId: f.parentId ?? null, name: f.name, collapsed: Boolean(f.collapsed) })),
      sessions,
    };
  });

  const pins = org.pins.filter((pin) => projects.some((p) => p.key === pin.key)).map((pin) => ({ id: pin.id, key: pin.key ?? "", name: pin.name ?? "" }));

  const byAddress = new Map(live.all.map((i) => [i.address, i]));
  const outSpaces: TreeSpace[] = spaces.map((s) => ({
    id: s.id,
    name: s.name ?? "",
    folder: s.folder ?? null,
    projectKey: spaceProject.get(s.id) ?? null,
    tabs: (s.tabs ?? []).map((t: any) => {
      const panes: TreeSpace["tabs"][number]["panes"] = [];
      const walk = (n: any) => {
        if (!n || typeof n !== "object") return;
        if (n.type === "block" && typeof n.content?.terminal === "string") {
          const info = byAddress.get(n.content.terminal);
          panes.push({ id: String(n.id), terminal: n.content.terminal, sessionId: info?.sessionId ?? null, status: info?.status ?? null, app: info?.app ?? null, title: info?.title ?? "", bridge: info?.bridge ?? false });
        }
        for (const c of Array.isArray(n.children) ? n.children : []) walk(c);
      };
      walk(t.root);
      return { id: t.id, name: t.name ?? "", panes };
    }),
  }));

  return { projects: outProjects, pins, spaces: outSpaces, pinsCollapsed: org.pinsCollapsed, archivedCollapsed: org.archivedCollapsed };
}
