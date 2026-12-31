import type { LiveInfo, Model, RunState, Tree, TreeProject, TreeSession } from "./types";

export const isAgySession = (sid: string) => sid.startsWith("antigravity:");

export function chatId(live?: LiveInfo | null) {
  return live?.sessionId && (live.pi || isAgySession(live.sessionId)) ? live.sessionId : null;
}

// Index both IDs: loose agents may only have a terminal address.
export function sessionIndex(projects: TreeProject[]) {
  const byId = new Map<string, { project: TreeProject; session: TreeSession }>();
  const byAddress = new Map<string, TreeSession>();
  for (const project of projects) {
    for (const session of project.sessions) {
      byId.set(session.id, { project, session });
      if (session.live) byAddress.set(session.live.address, session);
    }
  }
  return { byId, byAddress };
}

export function matches(query: string, ...fields: (string | undefined)[]) {
  const text = fields.join(" ").toLocaleLowerCase();
  return query.trim().toLocaleLowerCase().split(/\s+/).every((word) => text.includes(word));
}

// A run snapshot can arrive before the POST returns. Compare model identities, not JS objects.
export function applyModelSelection(run: RunState | null, previous: Model | null, selected: Model): RunState {
  if (run?.model && (run.model.provider !== previous?.provider || run.model.id !== previous?.id)) return run;
  return { ...(run ?? { running: false, prompt: null, thinkingLevel: null }), model: selected };
}

export function modelChoices(models: Model[], current: Model | null, query: string) {
  // Let “gpt5” and “gpt-5” match the same name, without losing multi-word search.
  const words = query.replace(/[._-]/g, "");
  const choices = words.trim() ? models.filter((m) => matches(words,
    m.name?.replace(/[\s._-]/g, ""), `${m.provider}/${m.id}`.replace(/[\s._-]/g, ""),
  )) : models;
  const selected = choices.find((m) => m.provider === current?.provider && m.id === current.id);
  return { choices: selected ? [selected, ...choices.filter((m) => m !== selected)] : choices, selected };
}

// iOS can keep reporting portrait screen dimensions in landscape. Never stretch a split window or keyboard viewport.
export function standaloneHeight(screen: Pick<Screen, "width" | "height">, width: number, height: number) {
  const full = width === screen.width ? screen.height : width === screen.height ? screen.width : 0;
  return full >= height && full - height < 90 ? full : null;
}

// Positive pointer motion is down (or right on a wide layout), shrinking the trailing panel.
export function panelPercent(startPx: number, movementPx: number, availablePx: number, min: number, max: number) {
  return Math.max(min, Math.min(max, (startPx - movementPx) * 100 / availablePx));
}

// A terminal can be reused, and the phone can sleep through a whole working → done cycle.
export function turnKey(item: LiveInfo) {
  return JSON.stringify([item.address, item.created, item.sessionId, item.turn ?? 0]);
}

// A timestamp is an unchecked completion; older browsers stored just "done".
export type TurnMark = "idle" | "done" | number;

// Keep a completion until explicitly checked on this device, even if the desktop goes idle.
export function phoneStatus(item: LiveInfo, marks: Map<string, TurnMark>) {
  const key = turnKey(item);
  if (item.status !== "idle" && item.status !== "done") {
    marks.delete(key);
    return item.status;
  }
  const mark = marks.get(key);
  if (mark === "idle") return "idle";
  if (typeof mark === "number") return "done";
  if (item.status === "done") marks.set(key, item.completedAt || "done");
  return mark ?? item.status;
}

const states = ["blocked", "error", "working", "done", "idle"] as const;
export function agentGroups(tree: Tree, live: LiveInfo[]) {
  const { byId, byAddress } = sessionIndex(tree.projects);
  const spaces = new Map(tree.spaces.map((s) => [s.id, s]));
  const rows = live.filter((item) => item.pi || item.app || item.harness).map((item) => {
    const match = item.sessionId ? byId.get(item.sessionId) : undefined;
    const session = match?.session ?? byAddress.get(item.address);
    const space = spaces.get(item.space ?? "");
    const tab = space?.tabs.find((t) => t.id === item.tab);
    return {
      item,
      status: item.status ?? "idle",
      project: match?.project.name ?? space?.name,
      title: match?.session.title || tab?.name || item.title || session?.title || item.address,
      time: session?.mtime || item.created,
    };
  }).sort((a, b) => b.time - a.time);
  const groups = states.map((status) => {
    let group = rows.filter(row => row.status === status);
    // Keep the clock view on last activity, independent of the completion list.
    if (status === "done") group = group.map(row => ({ ...row, time: row.item.completedAt || row.time }))
      .sort((a, b) => b.time - a.time || a.item.address.localeCompare(b.item.address));
    return { status, rows: group };
  }).filter(g => g.rows.length);
  return { groups, recent: rows };
}

export type SessionDrop = { anchorId: string; after: boolean } | { folderId: string | null };

// Send the whole project order, including rows beyond the first ten in each folder.
export function sessionMove(p: TreeProject, sid: string, drop: SessionDrop) {
  const sessions = p.sessions.filter((s) => !s.id.startsWith("terminal:"));
  const source = sessions.find((s) => s.id === sid);
  if (!source || source.archived) return null;
  const anchor = "anchorId" in drop ? sessions.find((s) => s.id === drop.anchorId) : null;
  if ("anchorId" in drop && (!anchor || anchor === source || anchor.archived)) return null;
  const folderId = "folderId" in drop ? drop.folderId : anchor!.folderId;
  if (folderId !== null && !p.folders.some((f) => f.id === folderId)) return null;
  const siblings = sessions.filter((s) => !s.archived && s.folderId === folderId);
  const after = "after" in drop && drop.after;
  const at = anchor ? siblings.indexOf(anchor) + Number(after) : 0;
  const from = siblings.indexOf(source);
  if (from >= 0 && (from === at || from + 1 === at)) return null;
  // A drop on the folder itself goes to the top, even when the folder was closed.
  return { type: "moveSession", key: p.key, sid, folderId, anchorId: (anchor ?? siblings[0])?.id, after, order: sessions.map((s) => s.id) };
}

// Count each session once per ancestor, independent of which folders are open.
export function folderIndex(p: TreeProject) {
  const byFolder = new Map<string | null, TreeSession[]>();
  const parents = new Map(p.folders.map((f) => [f.id, f.parentId]));
  const counts = new Map<string, number>();
  const archived: TreeSession[] = [];
  for (const s of p.sessions) {
    if (s.archived) {
      archived.push(s);
      continue;
    }
    const folder = s.folderId && parents.has(s.folderId) ? s.folderId : null;
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder)!.push(s);
    let id = folder;
    for (let depth = 0; id && depth < 8; depth++) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      id = parents.get(id) ?? null;
    }
  }
  return { byFolder, counts, archived };
}
