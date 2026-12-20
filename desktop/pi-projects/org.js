// Session organization, modeled on PI-Desktop's session-organization.ts:
// per-project folder trees (at most 8 levels), session placements, pinned
// sessions (newest first) and pinned projects. Kept in shared("pi.org"),
// which Herdr persists in shared.json.
import { shared, setShared } from "herdr";

export const KEY = "pi.org";
// One-shot seed from PI-Desktop (pi-sync/import-org.py); load() merges it in
// until a first edit writes the merged state to KEY.
export const SEED = "pi.org.seed";
export const MAX_DEPTH = 8;
export const MAX_PINS = 200;

// Every mutation publishes the whole document here, so one place can keep a
// copy outside shared.json (a phone service reading it on the server). The hook
// is optional: without it this module behaves exactly as before.
let sync = null;
export function setOrgSync(fn) {
  sync = typeof fn === "function" ? fn : null;
}

// herdr-mobile (M3): every change is also described as an operation, the same
// ones org-core/org.js applyOp() understands. The sidebar sends each one to the
// machine that owns the project (node ~/herdr-mobile/bin/org.mjs apply '<op>'),
// where the phone service applies it to herdr-core's pi.org document.
let opSync = null;
export function setOpSync(fn) {
  opSync = typeof fn === "function" ? fn : null;
}
function emitOp(op) {
  if (!opSync) return;
  try { opSync(op); } catch { /* sending must never break the local store */ }
}

const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

// The seed fills only what the live state does not have yet.
function seeded(src, seed) {
  const out = { ...src };
  const projects = { ...(src.projects ?? {}) };
  for (const [key, p] of Object.entries(seed.projects ?? {})) {
    const have = projects[key];
    if (!have) projects[key] = p;
  }
  out.projects = projects;
  if (!Array.isArray(src.pins) && (seed.pins ?? []).length) out.pins = seed.pins;
  if (!Array.isArray(src.archived) && (seed.archived ?? []).length) out.archived = seed.archived;
  return out;
}

export function hasSeed() {
  const s = shared(SEED);
  return Boolean(s && typeof s === "object" && !Array.isArray(s));
}

export function load() {
  const o = shared(KEY);
  const seed = shared(SEED);
  const raw = o && typeof o === "object" && !Array.isArray(o) ? o : {};
  const src = seed && typeof seed === "object" && !Array.isArray(seed) ? seeded(raw, seed) : raw;
  return {
    version: 1,
    projects: src.projects && typeof src.projects === "object" ? src.projects : {},
    pins: Array.isArray(src.pins) ? src.pins.filter((p) => p && typeof p.id === "string") : [],
    projectPins: list(src.projectPins),
    projectUnpins: list(src.projectUnpins),
    expanded: list(src.expanded),
    archived: list(src.archived),
    archivedCollapsed: list(src.archivedCollapsed),
    pinsCollapsed: Boolean(src.pinsCollapsed),
    extra: Array.isArray(src.extra) ? src.extra.filter((p) => p && typeof p.path === "string") : [],
    hidden: list(src.hidden),
    order: list(src.order),
  };
}

export function update(fn) {
  const o = JSON.parse(JSON.stringify(load()));
  fn(o);
  setShared(KEY, o);
  // Every mutation lands here, so this is the one place a copy can be taken.
  if (sync) {
    try { sync(o); } catch { /* a copy must never break the local store */ }
  }
  return o;
}

export const projectKey = (p) => `${p.machine ?? ""}:${p.path}`;

export function project(o, key) {
  const p = (o.projects[key] ??= { folders: [], placements: {} });
  p.folders ??= [];
  p.placements ??= {};
  p.order = list(p.order);
  return p;
}

export function newId(prefix = "f") {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function uuid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 3) | 8).toString(16);
  });
}

function depthOf(folders, id) {
  let d = 0;
  let cur = folders.find((f) => f.id === id);
  while (cur && d <= MAX_DEPTH) {
    d++;
    cur = cur.parentId ? folders.find((f) => f.id === cur.parentId) : null;
  }
  return d;
}

export function cleanName(name) {
  const n = String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return [...n].length > 80 ? [...n].slice(0, 80).join("") : n;
}

export function createFolder(key, parentId, name) {
  const n = cleanName(name);
  if (!n) return "文件夹名称不能为空";
  // Validate first, so a rejected name doesn't rewrite the shared state.
  const folders = load().projects[key]?.folders ?? [];
  if (parentId && !folders.some((f) => f.id === parentId)) return "上级文件夹不存在";
  if (parentId && depthOf(folders, parentId) >= MAX_DEPTH) return `文件夹最多 ${MAX_DEPTH} 层`;
  if (folders.length >= 500) return "文件夹数量已达上限";
  const id = newId();
  update((o) => {
    const p = project(o, key);
    p.folders.push({ id, parentId: parentId ?? null, name: n, collapsed: false });
    if (parentId) for (const f of p.folders) if (f.id === parentId) f.collapsed = false;
  });
  emitOp({ type: "createFolder", key, id, parentId: parentId ?? null, name: n });
  return null;
}

export function renameFolder(key, id, name) {
  const n = cleanName(name);
  if (!n) return "文件夹名称不能为空";
  update((o) => { for (const f of project(o, key).folders) if (f.id === id) f.name = n; });
  emitOp({ type: "renameFolder", key, id, name: n });
  return null;
}

// Deleting a folder keeps its contents: subfolders and sessions move up one level.
export function deleteFolder(key, id) {
  update((o) => {
    const p = project(o, key);
    const folder = p.folders.find((f) => f.id === id);
    if (!folder) return;
    for (const f of p.folders) if (f.parentId === id) f.parentId = folder.parentId ?? null;
    for (const [sid, fid] of Object.entries(p.placements)) if (fid === id) {
      if (folder.parentId) p.placements[sid] = folder.parentId; else delete p.placements[sid];
    }
    p.folders = p.folders.filter((f) => f.id !== id);
  });
  emitOp({ type: "deleteFolder", key, id });
}

export function toggleFolder(key, id) {
  let collapsed = null;
  update((o) => { for (const f of project(o, key).folders) if (f.id === id) collapsed = f.collapsed = !f.collapsed; });
  if (collapsed !== null) emitOp({ type: "toggleFolder", key, id, collapsed });
}

export function folderPath(folders, id) {
  const parts = [];
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const f = folders.find((f) => f.id === id);
    if (!f) break;
    parts.unshift(f.name);
    id = f.parentId;
  }
  return parts.join(" / ") || "未分类";
}

export function orderedSessions(proj, sessions) {
  const rank = new Map(list(proj?.order).map((id, i) => [id, i]));
  return sessions.map((s, i) => ({ s, i })).sort((a, b) =>
    (rank.get(a.s.id) ?? Infinity) - (rank.get(b.s.id) ?? Infinity) || a.i - b.i).map((x) => x.s);
}

// A shared order applies within each folder; visible order supplies the first
// drag's baseline. Unknown ids remain in the store when a machine is offline.
export function moveSession(key, sid, folderId, options = {}) {
  const existing = load().projects[key];
  if (folderId && !(existing?.folders ?? []).some((f) => f.id === folderId)) return "目标文件夹已不存在";
  if (options.anchorId === sid) return null;
  if (options.anchorId && ((existing?.placements?.[options.anchorId] ?? null) !== (folderId ?? null))) return "目标会话已移动，请重试";
  update((o) => {
    const p = project(o, key);
    if (folderId) p.placements[sid] = folderId;
    else delete p.placements[sid];
    if (options.order || options.anchorId) {
      const order = [...new Set([...list(options.order), ...p.order])].filter((id) => id !== sid);
      const at = options.anchorId ? order.indexOf(options.anchorId) : -1;
      order.splice(at < 0 ? order.length : at + (options.after ? 1 : 0), 0, sid);
      p.order = order;
    }
    // A move out of the archive makes the session visible in the destination.
    o.archived = o.archived.filter((id) => id !== sid);
    for (let id = folderId, seen = new Set(); id && !seen.has(id);) {
      seen.add(id);
      const f = p.folders.find((x) => x.id === id);
      if (!f) break;
      f.collapsed = false;
      id = f.parentId;
    }
    if (!o.expanded.includes(key)) o.expanded.push(key);
  });
  emitOp({ type: "moveSession", key, sid, folderId: folderId ?? null, ...(options.order ? { order: list(options.order) } : {}), ...(options.anchorId ? { anchorId: options.anchorId, after: Boolean(options.after) } : {}) });
  return null;
}

export function isArchived(o, sid) {
  return o.archived.includes(sid);
}

// Archiving also unpins: a pinned row and the archive are different places.
// `key` (the session's project) tells the sidebar which machine to tell.
export function setArchived(sid, archived, key = null) {
  update((o) => {
    o.archived = o.archived.filter((id) => id !== sid);
    if (archived) {
      o.archived.unshift(sid);
      o.pins = o.pins.filter((p) => p.id !== sid);
    }
  });
  emitOp({ type: "setArchived", sid, archived: Boolean(archived), ...(key ? { key } : {}) });
}

export function togglePinsCollapsed() {
  const o = update((o) => { o.pinsCollapsed = !o.pinsCollapsed; });
  emitOp({ type: "togglePinsCollapsed", collapsed: o.pinsCollapsed });
}

export function toggleArchivedCollapsed(key) {
  const o = update((o) => {
    o.archivedCollapsed = o.archivedCollapsed.includes(key)
      ? o.archivedCollapsed.filter((k) => k !== key)
      : [...o.archivedCollapsed, key];
  });
  emitOp({ type: "toggleArchivedCollapsed", key, collapsed: o.archivedCollapsed.includes(key) });
}

export function isPinned(o, sid) {
  return o.pins.some((p) => p.id === sid);
}

export function setPinned(meta, pinned) {
  update((o) => {
    o.pins = o.pins.filter((p) => p.id !== meta.id);
    if (pinned) o.pins.unshift({ id: meta.id, key: meta.key, name: meta.name ?? "" });
    o.pins = o.pins.slice(0, MAX_PINS);
    if (pinned) o.archived = o.archived.filter((id) => id !== meta.id);
  });
  emitOp({ type: "setPinned", id: meta.id, key: meta.key, name: meta.name ?? "", pinned: Boolean(pinned) });
}

// Called only after the transcript was moved successfully to the trash.
export function forgetSession(key, sid) {
  update((o) => {
    o.pins = o.pins.filter((p) => p.id !== sid || (p.key && p.key !== key));
    o.archived = o.archived.filter((id) => id !== sid);
    if (o.projects[key]?.placements) delete o.projects[key].placements[sid];
    if (o.projects[key]?.order) o.projects[key].order = o.projects[key].order.filter((id) => id !== sid);
  });
  emitOp({ type: "forgetSession", key, sid });
}

// A terminal can acquire a native session id after its first prompt. Preserve
// all organization when upgrading that temporary identity to the native one.
export function rekeySession(key, oldId, newId) {
  if (!oldId || !newId || oldId === newId) return;
  const o = load(), p = o.projects[key];
  if (!p?.placements?.[oldId] && !p?.order?.includes(oldId) && !o.pins.some((x) => x.id === oldId && x.key === key) && !o.archived.includes(oldId)) return;
  update((next) => {
    const proj = project(next, key);
    if (proj.placements[oldId] && !proj.placements[newId]) proj.placements[newId] = proj.placements[oldId];
    delete proj.placements[oldId];
    proj.order = [...new Set(proj.order.map((id) => id === oldId ? newId : id))];
    const pins = next.pins.map((pin) => pin.id === oldId && pin.key === key ? { ...pin, id: newId } : pin);
    next.pins = pins.filter((pin, i) => pins.findIndex((x) => x.id === pin.id && x.key === pin.key) === i);
    next.archived = [...new Set(next.archived.map((id) => id === oldId ? newId : id))];
  });
  emitOp({ type: "rekeySession", key, oldId, newId });
}

// Seed pins (from PI-Desktop) can be undone: projectUnpins overrides them.
export function projectPinned(o, key, seeded) {
  if (o.projectPins.includes(key)) return true;
  return Boolean(seeded) && !o.projectUnpins.includes(key);
}

export function setProjectPinned(key, pinned) {
  update((o) => {
    o.projectPins = o.projectPins.filter((k) => k !== key);
    o.projectUnpins = o.projectUnpins.filter((k) => k !== key);
    if (pinned) o.projectPins.unshift(key); else o.projectUnpins.push(key);
  });
}

export function toggleExpanded(key) {
  const o = update((o) => {
    o.expanded = o.expanded.includes(key) ? o.expanded.filter((k) => k !== key) : [...o.expanded, key];
  });
  emitOp({ type: "toggleExpanded", key, expanded: o.expanded.includes(key) });
}

// herdr-mobile (M3): a machine's part of the organization, as pi.org holds it,
// replaces what this window has for that machine. Desktop-only fields
// (projectPins, extra, hidden, order) are untouched. `pending` ops (sent but
// not yet confirmed) are not lost: the caller re-applies them afterwards.
// `ownedIds`: session ids the sidebar indexed for that machine's projects.
export function replaceMachinePart(machine, part, ownedIds = []) {
  const mine = (key) => (String(key).indexOf(":") < 0 ? "" : String(key).slice(0, String(key).indexOf(":"))) === machine;
  update((o) => {
    for (const key of Object.keys(o.projects)) if (mine(key)) delete o.projects[key];
    for (const [key, p] of Object.entries(part?.projects ?? {})) if (mine(key)) o.projects[key] = p;
    const remoteIds = new Set([...list(ownedIds), ...Object.values(part?.projects ?? {}).flatMap((p) => [...Object.keys(p?.placements ?? {}), ...(Array.isArray(p?.order) ? p.order : [])])]);
    o.pins = [...(part?.pins ?? []).filter((p) => p?.key && mine(p.key)), ...o.pins.filter((p) => !(p.key && mine(p.key)))].slice(0, MAX_PINS);
    // An archived id belongs to the remote machine when the remote filed it or archived it.
    const remoteArchived = list(part?.archived);
    o.archived = [...new Set([...remoteArchived, ...o.archived.filter((id) => !remoteIds.has(id) && !remoteArchived.includes(id))])];
    o.expanded = [...o.expanded.filter((k) => !mine(k)), ...list(part?.expanded).filter(mine)];
    o.archivedCollapsed = [...o.archivedCollapsed.filter((k) => !mine(k)), ...list(part?.archivedCollapsed).filter(mine)];
  });
}

export function addProject(p) {
  update((o) => {
    const key = projectKey(p);
    o.hidden = o.hidden.filter((k) => k !== key);
    if (!o.extra.some((x) => projectKey(x) === key)) o.extra.push({ name: p.name, machine: p.machine ?? null, path: p.path });
    if (!o.expanded.includes(key)) o.expanded.push(key);
  });
}

export function hideProject(key) {
  update((o) => {
    o.extra = o.extra.filter((x) => projectKey(x) !== key);
    if (!o.hidden.includes(key)) o.hidden.push(key);
  });
}

// Folder ids under `id`, itself included.
export function descendants(folders, id) {
  const ids = new Set([id]);
  for (let d = 0; d < MAX_DEPTH; d++) for (const f of folders) if (f.parentId && ids.has(f.parentId)) ids.add(f.id);
  return ids;
}

// Folders as an indented list for "move to" menus.
export function folderOptions(folders) {
  const out = [];
  const walk = (parent, depth) => {
    for (const f of folders.filter((x) => (x.parentId ?? null) === parent)) {
      out.push({ id: f.id, name: f.name, depth });
      if (depth < MAX_DEPTH) walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
