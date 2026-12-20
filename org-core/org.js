// Session organization rules shared by the desktop pi-projects mod and the
// herdr-mobile service. Pure ESM, no dependencies. The desktop mod's org.js is
// the reference: per-project folder trees (at most 8 levels), placements, a
// shared session order, pins (newest first) and the archive.
//
// M1 uses the read-only helpers; M3 adds the operations.

export const MAX_DEPTH = 8;
export const MAX_PINS = 200;

/** @param {unknown} v @returns {string[]} */
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

/**
 * @typedef {{ id: string, parentId: string|null, name: string, collapsed?: boolean }} Folder
 * @typedef {{ folders: Folder[], placements: Record<string,string>, order: string[], adopted?: string[], [k: string]: unknown }} ProjectOrg
 * @typedef {{ id: string, key?: string, name?: string }} Pin
 * @typedef {{ version: 1, projects: Record<string, ProjectOrg>, pins: Pin[], archived: string[], expanded: string[], archivedCollapsed: string[], pinsCollapsed: boolean, [k: string]: unknown }} Org
 */

/**
 * Normalize a stored org document; unknown fields are kept so a write-back
 * preserves them.
 * @param {any} raw
 * @returns {Org}
 */
export function normalize(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  /** @type {Record<string, ProjectOrg>} */
  const projects = {};
  for (const [key, p] of Object.entries(src.projects && typeof src.projects === "object" ? src.projects : {})) {
    if (!p || typeof p !== "object") continue;
    projects[key] = {
      ...p,
      folders: Array.isArray(p.folders)
        ? p.folders.filter((f) => f && typeof f.id === "string").map((f) => ({ ...f, parentId: typeof f.parentId === "string" ? f.parentId : null, name: String(f.name ?? "") }))
        : [],
      placements: p.placements && typeof p.placements === "object" ? Object.fromEntries(Object.entries(p.placements).filter(([, v]) => typeof v === "string")) : {},
      order: list(p.order),
    };
  }
  return {
    ...src,
    version: 1,
    projects,
    pins: Array.isArray(src.pins) ? src.pins.filter((p) => p && typeof p.id === "string") : [],
    archived: list(src.archived),
    expanded: list(src.expanded),
    archivedCollapsed: list(src.archivedCollapsed),
    pinsCollapsed: Boolean(src.pinsCollapsed),
  };
}

/**
 * Sort by the shared order; sessions not in it keep their incoming order after
 * the ranked ones.
 * @template {{ id: string }} T
 * @param {ProjectOrg|undefined} proj
 * @param {T[]} sessions
 * @returns {T[]}
 */
export function orderedSessions(proj, sessions) {
  const rank = new Map(list(proj?.order).map((id, i) => [id, i]));
  return sessions
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (rank.get(a.s.id) ?? Infinity) - (rank.get(b.s.id) ?? Infinity) || a.i - b.i)
    .map((x) => x.s);
}

/**
 * Folder ids under `id`, itself included.
 * @param {Folder[]} folders
 * @param {string} id
 */
export function descendants(folders, id) {
  const ids = new Set([id]);
  for (let d = 0; d < MAX_DEPTH; d++) for (const f of folders) if (f.parentId && ids.has(f.parentId)) ids.add(f.id);
  return ids;
}

/**
 * "a / b / c" for a folder, "未分类" for none.
 * @param {Folder[]} folders
 * @param {string|null|undefined} id
 */
export function folderPath(folders, id) {
  const parts = [];
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const f = folders.find((x) => x.id === id);
    if (!f) break;
    parts.unshift(f.name);
    id = f.parentId;
  }
  return parts.join(" / ") || "未分类";
}

/**
 * Folders as an indented list for "move to" menus.
 * @param {Folder[]} folders
 * @returns {{ id: string, name: string, depth: number }[]}
 */
export function folderOptions(folders) {
  /** @type {{ id: string, name: string, depth: number }[]} */
  const out = [];
  /** @param {string|null} parent @param {number} depth */
  const walk = (parent, depth) => {
    for (const f of folders.filter((x) => (x.parentId ?? null) === parent)) {
      out.push({ id: f.id, name: f.name, depth });
      if (depth < MAX_DEPTH) walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/**
 * The folder a session shows in: its placement when that folder exists, else
 * the project root (null).
 * @param {ProjectOrg|undefined} proj
 * @param {string} sid
 */
export function folderOf(proj, sid) {
  const fid = proj?.placements?.[sid];
  return fid && proj?.folders.some((f) => f.id === fid) ? fid : null;
}

// ---------------------------------------------------------------- operations (M3)
//
// Every change is an operation applied to a normalized Org. The same function
// runs on the desktop (local-first) and in the service (doc.get → apply →
// doc.set with the version). An operation that no longer fits (its folder was
// deleted meanwhile) returns an error string and changes nothing.

/** @param {Org} o @param {string} key */
function project(o, key) {
  const p = (o.projects[key] ??= { folders: [], placements: {}, order: [] });
  p.folders ??= [];
  p.placements ??= {};
  p.order = list(p.order);
  return p;
}

/** @param {Folder[]} folders @param {string} id */
function depthOf(folders, id) {
  let d = 0;
  let cur = folders.find((f) => f.id === id);
  while (cur && d <= MAX_DEPTH) {
    d++;
    const parent = cur.parentId;
    cur = parent ? folders.find((f) => f.id === parent) : undefined;
  }
  return d;
}

/** @param {unknown} name */
export function cleanName(name) {
  const n = String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return [...n].length > 80 ? [...n].slice(0, 80).join("") : n;
}

export function newId(prefix = "f") {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** @param {Org} o @param {string} key @param {string} sid @param {string|null} folderId @param {{ order?: string[], anchorId?: string|null, after?: boolean }} opt */
function moveSession(o, key, sid, folderId, opt) {
  const existing = o.projects[key];
  if (folderId && !(existing?.folders ?? []).some((f) => f.id === folderId)) return "目标文件夹已不存在";
  if (opt.anchorId === sid) return null;
  if (opt.anchorId && (existing?.placements?.[opt.anchorId] ?? null) !== (folderId ?? null)) return "目标会话已移动，请重试";
  const p = project(o, key);
  if (folderId) p.placements[sid] = folderId;
  else delete p.placements[sid];
  if (opt.order || opt.anchorId) {
    const order = [...new Set([...list(opt.order), ...p.order])].filter((id) => id !== sid);
    const at = opt.anchorId ? order.indexOf(opt.anchorId) : -1;
    order.splice(at < 0 ? order.length : at + (opt.after ? 1 : 0), 0, sid);
    p.order = order;
  }
  // A move out of the archive makes the session visible in the destination.
  o.archived = o.archived.filter((id) => id !== sid);
  for (let id = folderId, seen = new Set(); id && !seen.has(id); ) {
    seen.add(id);
    const f = p.folders.find((x) => x.id === id);
    if (!f) break;
    f.collapsed = false;
    id = f.parentId;
  }
  if (!o.expanded.includes(key)) o.expanded.push(key);
  return null;
}

/**
 * @typedef {{ type: "createFolder", key: string, id: string, parentId?: string|null, name: string }
 *  | { type: "renameFolder", key: string, id: string, name: string }
 *  | { type: "deleteFolder", key: string, id: string }
 *  | { type: "toggleFolder", key: string, id: string, collapsed?: boolean }
 *  | { type: "moveSession", key: string, sid: string, folderId: string|null, order?: string[], anchorId?: string|null, after?: boolean }
 *  | { type: "setArchived", sid: string, archived: boolean }
 *  | { type: "setPinned", id: string, key: string, name?: string, pinned: boolean }
 *  | { type: "toggleExpanded", key: string, expanded?: boolean }
 *  | { type: "toggleArchivedCollapsed", key: string, collapsed?: boolean }
 *  | { type: "togglePinsCollapsed", collapsed?: boolean }
 *  | { type: "forgetSession", key: string, sid: string }
 *  | { type: "rekeySession", key: string, oldId: string, newId: string }
 *  | { type: "adoptFork", key: string, sid: string, parentId: string, baseline?: string[], after?: boolean }
 *  | { type: "renamePin", id: string, key?: string, name: string }} Op
 */

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
/** @param {unknown} v */
const isId = (v) => typeof v === "string" && ID.test(v);

/**
 * Apply one operation to `o` in place. Returns null on success, or an error
 * message (and `o` unchanged) when the operation is invalid or stale.
 * @param {Org} o
 * @param {any} op
 * @returns {string|null}
 */
export function applyOp(o, op) {
  if (!op || typeof op !== "object" || typeof op.type !== "string") return "无效的操作";
  const needKey = !["setArchived", "togglePinsCollapsed", "renamePin"].includes(op.type);
  if (needKey && (typeof op.key !== "string" || !op.key || op.key.length > 1000)) return "缺少项目";
  switch (op.type) {
    case "createFolder": {
      const n = cleanName(op.name);
      if (!n) return "文件夹名称不能为空";
      if (!isId(op.id)) return "无效的文件夹 ID";
      const folders = o.projects[op.key]?.folders ?? [];
      if (folders.some((f) => f.id === op.id)) return null; // replayed
      const parentId = op.parentId ?? null;
      if (parentId && !folders.some((f) => f.id === parentId)) return "上级文件夹不存在";
      if (parentId && depthOf(folders, parentId) >= MAX_DEPTH) return `文件夹最多 ${MAX_DEPTH} 层`;
      if (folders.length >= 500) return "文件夹数量已达上限";
      const p = project(o, op.key);
      p.folders.push({ id: op.id, parentId, name: n, collapsed: false });
      if (parentId) for (const f of p.folders) if (f.id === parentId) f.collapsed = false;
      return null;
    }
    case "renameFolder": {
      const n = cleanName(op.name);
      if (!n) return "文件夹名称不能为空";
      const f = o.projects[op.key]?.folders.find((x) => x.id === op.id);
      if (!f) return "文件夹已不存在";
      f.name = n;
      return null;
    }
    case "deleteFolder": {
      // Deleting a folder keeps its contents: subfolders and sessions move up one level.
      const p = o.projects[op.key];
      const folder = p?.folders.find((f) => f.id === op.id);
      if (!p || !folder) return null;
      for (const f of p.folders) if (f.parentId === op.id) f.parentId = folder.parentId ?? null;
      for (const [sid, fid] of Object.entries(p.placements))
        if (fid === op.id) {
          if (folder.parentId) p.placements[sid] = folder.parentId;
          else delete p.placements[sid];
        }
      p.folders = p.folders.filter((f) => f.id !== op.id);
      return null;
    }
    case "toggleFolder": {
      const f = o.projects[op.key]?.folders.find((x) => x.id === op.id);
      if (!f) return null;
      f.collapsed = typeof op.collapsed === "boolean" ? op.collapsed : !f.collapsed;
      return null;
    }
    case "moveSession":
      if (!isId(op.sid)) return "无效的会话";
      if (op.folderId !== null && op.folderId !== undefined && !isId(op.folderId)) return "无效的文件夹";
      return moveSession(o, op.key, op.sid, op.folderId ?? null, { order: Array.isArray(op.order) ? op.order.filter(isId).slice(0, 5000) : undefined, anchorId: isId(op.anchorId) ? op.anchorId : null, after: Boolean(op.after) });
    case "setArchived":
      if (!isId(op.sid)) return "无效的会话";
      o.archived = o.archived.filter((id) => id !== op.sid);
      if (op.archived) {
        o.archived.unshift(op.sid);
        o.pins = o.pins.filter((p) => p.id !== op.sid); // archiving also unpins
      }
      return null;
    case "setPinned":
      if (!isId(op.id)) return "无效的会话";
      o.pins = o.pins.filter((p) => p.id !== op.id);
      if (op.pinned) {
        o.pins.unshift({ id: op.id, key: op.key, name: cleanName(op.name ?? "").slice(0, 200) });
        o.archived = o.archived.filter((id) => id !== op.id);
      }
      o.pins = o.pins.slice(0, MAX_PINS);
      return null;
    case "renamePin":
      for (const p of o.pins) if (p.id === op.id && (!op.key || p.key === op.key)) p.name = cleanName(op.name ?? "").slice(0, 200);
      return null;
    case "toggleExpanded": {
      const open = typeof op.expanded === "boolean" ? op.expanded : !o.expanded.includes(op.key);
      o.expanded = o.expanded.filter((k) => k !== op.key);
      if (open) o.expanded.push(op.key);
      return null;
    }
    case "toggleArchivedCollapsed": {
      const c = typeof op.collapsed === "boolean" ? op.collapsed : !o.archivedCollapsed.includes(op.key);
      o.archivedCollapsed = o.archivedCollapsed.filter((k) => k !== op.key);
      if (c) o.archivedCollapsed.push(op.key);
      return null;
    }
    case "togglePinsCollapsed":
      o.pinsCollapsed = typeof op.collapsed === "boolean" ? op.collapsed : !o.pinsCollapsed;
      return null;
    case "forgetSession": {
      o.pins = o.pins.filter((p) => p.id !== op.sid || (p.key && p.key !== op.key));
      o.archived = o.archived.filter((id) => id !== op.sid);
      const p = o.projects[op.key];
      if (p) {
        delete p.placements[op.sid];
        p.order = p.order.filter((id) => id !== op.sid);
      }
      return null;
    }
    case "rekeySession": {
      const { oldId, newId: nid } = op;
      if (!isId(oldId) || !isId(nid) || oldId === nid) return null;
      const p = project(o, op.key);
      if (p.placements[oldId] && !p.placements[nid]) p.placements[nid] = p.placements[oldId];
      delete p.placements[oldId];
      p.order = [...new Set(p.order.map((id) => (id === oldId ? nid : id)))];
      const pins = o.pins.map((pin) => (pin.id === oldId && pin.key === op.key ? { ...pin, id: nid } : pin));
      o.pins = pins.filter((pin, i) => pins.findIndex((x) => x.id === pin.id && x.key === pin.key) === i);
      o.archived = [...new Set(o.archived.map((id) => (id === oldId ? nid : id)))];
      return null;
    }
    case "adoptFork": {
      // Desktop adoption defaults to after; a phone fork requests the slot above its source.
      if (!isId(op.sid) || !isId(op.parentId) || op.sid === op.parentId) return "无效的会话";
      const p = project(o, op.key);
      const adopted = new Set(list(p.adopted));
      if (adopted.has(op.sid)) return null;
      const folderId = p.placements[op.parentId] ?? null;
      const baseline = p.order.includes(op.parentId) ? p.order : [...p.order, ...(Array.isArray(op.baseline) ? op.baseline.filter(isId) : [])];
      if (!baseline.includes(op.parentId)) return "父会话不在列表里";
      const err = moveSession(o, op.key, op.sid, folderId, { order: baseline, anchorId: op.parentId, after: op.after !== false });
      if (err) return err;
      p.adopted = [...adopted, op.sid];
      return null;
    }
    default:
      return `未知操作 ${op.type}`;
  }
}

/**
 * Apply on a copy: { org, error }. The input is never modified.
 * @param {Org} o
 * @param {any} op
 */
export function withOp(o, op) {
  const next = normalize(JSON.parse(JSON.stringify(o)));
  const error = applyOp(next, op);
  return error ? { org: o, error } : { org: next, error: null };
}
