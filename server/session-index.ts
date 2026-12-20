// pi session metadata for the project view: id, name(s), first user line,
// created time, fork parent, mtime. Port of the desktop's index script
// (reference/herdr-app/pi-projects/index-script.js): the first scan reads every
// committed line, later scans read only appended bytes. Names are never limited
// to head/tail windows because /name can be followed by megabytes of output.

import fs, { promises as io } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { log } from "./log.ts";

const VERSION = 1;
const ANCHOR = 1024;
const CHUNK = 16 * 1024 * 1024;

export interface SessionMeta {
  id: string;
  name: string | null;
  names: string[];
  first: string | null;
  created: string | null;
  parent: string | null;
  mtime: number;
  size: number;
  stamp: string;
  path: string;
  cwd: string;
}

type Scanned = Pick<SessionMeta, "id" | "name" | "names" | "first" | "created" | "parent">;
interface CacheEntry {
  v: number;
  dev: number;
  ino: number;
  s: number; // size
  n: number; // mtime ms
  o: number; // offset of the first unread byte
  a: string; // anchor hash of the read prefix
  e: Scanned;
}

export function sessionDirFor(sessionsDir: string, cwd: string): string {
  const abs = path.resolve(cwd);
  return path.join(sessionsDir, "--" + abs.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-") + "--");
}

async function anchor(fd: FileHandle, end: number): Promise<string> {
  const n = Math.min(ANCHOR, end);
  const a = Buffer.alloc(n);
  const b = Buffer.alloc(n);
  await fd.read(a, 0, n, 0);
  await fd.read(b, 0, n, Math.max(0, end - ANCHOR));
  return crypto.createHash("sha256").update(a).update(b).digest("hex");
}

function firstText(msg: any): string {
  const c = msg?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) for (const b of c) if (b && b.type === "text" && b.text) return b.text;
  return "";
}

/** Parent session id from the header's parentSession path (filename ends in _<id>.jsonl). */
export function parentIdOf(source: unknown): string | null {
  if (typeof source !== "string" || !source) return null;
  let stem = path.basename(source);
  if (stem.endsWith(".jsonl")) stem = stem.slice(0, -6);
  return stem.split("_").pop() || null;
}

function lineAt(buf: Buffer, pos: number, limit: number): [number, number] {
  const start = buf.lastIndexOf(0x0a, pos) + 1;
  let end = buf.indexOf(0x0a, pos);
  if (end < 0 || end > limit) end = limit;
  return [start, end];
}

function tryParse(buf: Buffer, start: number, end: number): any {
  try {
    return JSON.parse(buf.toString("utf8", start, end));
  } catch {
    return null;
  }
}

/** Process complete lines of buf[0, limit): header, session_info names, first user message. */
function scanChunk(buf: Buffer, limit: number, e: Scanned, atFileStart: boolean): void {
  if (atFileStart && !e.id) {
    const end = buf.indexOf(0x0a);
    const row = end >= 0 && end <= limit ? tryParse(buf, 0, end) : null;
    if (row?.type === "session") {
      e.id = typeof row.id === "string" ? row.id : "";
      e.created = typeof row.timestamp === "string" ? row.timestamp : null;
      e.parent = parentIdOf(row.parentSession);
    }
  }
  const seen = new Set<number>();
  for (let p = buf.indexOf('"session_info"'); p >= 0 && p < limit; p = buf.indexOf('"session_info"', p + 1)) {
    const [s, t] = lineAt(buf, p, limit);
    if (seen.has(s)) continue;
    seen.add(s);
    const row = tryParse(buf, s, t);
    if (row?.type === "session_info" && typeof row.name === "string") {
      e.name = row.name;
      if (!e.names.includes(row.name)) e.names.push(row.name);
    }
  }
  if (e.first === null) {
    for (let p = buf.indexOf('"user"'); p >= 0 && p < limit; p = buf.indexOf('"user"', p + 1)) {
      const [s, t] = lineAt(buf, p, limit);
      const row = tryParse(buf, s, t);
      if (row?.type === "message" && row.message?.role === "user") {
        e.first = firstText(row.message).split(/\s+/).filter(Boolean).join(" ").slice(0, 160);
        break;
      }
      p = t; // next line
    }
  }
}

async function scanFile(file: string, cached: CacheEntry | undefined): Promise<CacheEntry | null> {
  const fd = await io.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = await fd.stat();
    let e: Scanned = { id: "", name: null, names: [], first: null, created: null, parent: null };
    let offset = 0;
    if (
      cached &&
      cached.v === VERSION &&
      cached.dev === st.dev &&
      cached.ino === st.ino &&
      cached.s < st.size &&
      cached.o >= 0 &&
      cached.o <= cached.s &&
      await anchor(fd, cached.o) === cached.a
    ) {
      e = { ...cached.e, names: [...cached.e.names] };
      offset = cached.o;
    }
    // Snapshot the size: a partial last line is read again next time.
    const size = st.size;
    let skipping = false;
    let pos = offset;
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fd.read(buf, 0, len, pos);
      if (!bytesRead) throw new Error("session truncated during scan");
      const chunk = buf.subarray(0, bytesRead);
      // Skip an oversized line in chunks, never one shared-filesystem call per byte.
      if (skipping) {
        const nl = chunk.indexOf(0x0a);
        if (nl < 0) { pos += bytesRead; continue; }
        pos += nl + 1;
        offset = pos;
        skipping = false;
        continue;
      }
      const last = chunk.lastIndexOf(0x0a);
      if (last < 0) {
        if (bytesRead < CHUNK) break;
        skipping = true;
        pos += bytesRead;
        continue;
      }
      scanChunk(chunk, last, e, offset === 0);
      offset += last + 1;
      pos = offset;
    }
    if (!e.id) return null;
    return { v: VERSION, dev: st.dev, ino: st.ino, s: st.size, n: Math.floor(st.mtimeMs), o: offset, a: await anchor(fd, offset), e };
  } finally {
    await fd.close();
  }
}

export class SessionIndex {
  sessionsDir: string;
  trashDir: string;
  cacheFile: string | null;
  cache = new Map<string, CacheEntry>();
  /** Latest metadata by session id, from every scanned project. */
  byId = new Map<string, SessionMeta>();
  private dirty = false;
  private saving?: Promise<void>;

  constructor(opts: { sessionsDir: string; trashDir: string; cacheFile?: string | null }) {
    this.sessionsDir = opts.sessionsDir;
    this.trashDir = opts.trashDir;
    this.cacheFile = opts.cacheFile ?? null;
    if (this.cacheFile) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.cacheFile).toString("utf8"));
        for (const [k, v] of Object.entries(raw?.entries ?? {})) if ((v as CacheEntry)?.v === VERSION) this.cache.set(k, v as CacheEntry);
      } catch {}
    }
  }

  private async removedIds(folder: string) {
    const removed = new Set<string>();
    const trash = path.join(this.trashDir, path.basename(folder));
    let dirs: string[] = [];
    try {
      dirs = await io.readdir(trash);
    } catch {
      return removed;
    }
    for (const d of dirs) {
      try {
        const m = JSON.parse(await io.readFile(path.join(trash, d, "manifest.json"), "utf8"));
        if (["deleting", "deleted", "restoring"].includes(m?.status) && typeof m.id === "string") removed.add(m.id);
      } catch {}
    }
    return removed;
  }

  /** Sessions of one project folder, newest first. */
  async scanProject(cwd: string): Promise<SessionMeta[]> {
    const folder = sessionDirFor(this.sessionsDir, cwd);
    let names: string[];
    try {
      if (!(await io.lstat(folder)).isDirectory()) return [];
      names = (await io.readdir(folder)).filter((n) => n.endsWith(".jsonl"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const removed = await this.removedIds(folder);
    const files = names.map((n) => path.join(folder, n));
    const present = new Set(files);
    for (const p of this.cache.keys()) {
      if (path.dirname(p) === folder && !present.has(p)) {
        this.cache.delete(p);
        this.dirty = true;
      }
    }
    // Leave a libuv slot for interactive reads. Preserve directory order on mtime ties.
    const out: SessionMeta[] = [];
    let next = 0;
    const scan = async () => {
      while (next < files.length) {
        const i = next++;
        const p = files[i];
        let c = this.cache.get(p);
        try {
          const st = await io.lstat(p);
          if (!st.isFile()) continue;
          if (!c || c.dev !== st.dev || c.ino !== st.ino || c.s !== st.size || c.n !== Math.floor(st.mtimeMs)) {
            const result = await scanFile(p, c);
            if (!result) continue;
            c = result;
            this.cache.set(p, c);
            this.dirty = true;
          }
        } catch { continue; }
        if (!removed.has(c.e.id)) out[i] = { ...c.e, names: [...c.e.names], mtime: c.n, size: c.s, path: p, cwd,
          stamp: `${c.dev}:${c.ino}:${c.s}:${c.n}` };
      }
    };
    await Promise.all([scan(), scan(), scan()]);
    return out.filter(Boolean).sort((a, b) => b.mtime - a.mtime);
  }

  /** Find a session file anywhere under the sessions dir (for sessions outside known projects). */
  locate(sessionId: string): string | null {
    const known = this.byId.get(sessionId);
    if (known && fs.existsSync(known.path)) return known.path;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) return null;
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(this.sessionsDir);
    } catch {
      return null;
    }
    for (const d of dirs) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(this.sessionsDir, d));
      } catch {
        continue;
      }
      const f = files.find((x) => x.endsWith(`_${sessionId}.jsonl`));
      if (f) return path.join(this.sessionsDir, d, f);
    }
    return null;
  }

  async save(): Promise<void> {
    if (this.saving) return this.saving;
    const file = this.cacheFile;
    if (!file || !this.dirty) return;
    this.saving = (async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      while (this.dirty) {
        this.dirty = false;
        await io.writeFile(tmp, JSON.stringify({ v: VERSION, entries: Object.fromEntries(this.cache) }), { mode: 0o600 });
        await io.rename(tmp, file);
      }
    })().catch((e) => {
      this.dirty = true;
      log("index cache write failed:", String(e.message));
    }).finally(() => { this.saving = undefined; });
    return this.saving;
  }
}
