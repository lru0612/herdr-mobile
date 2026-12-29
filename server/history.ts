// Session history from the jsonl file (read-only). Each file gets a light
// index: id, parentId, type and the byte range of every line; content is read
// back only for the page that is asked for. Appends are indexed incrementally.

import type { AgyQuestion } from "./agy-questions.ts";
import { fileSpans } from "./reply-files.ts";
import fs from "node:fs";

export const TOOL_TEXT_LIMIT = 32 * 1024;
const TEXT_LIMIT = 256 * 1024;
const ARGS_LIMIT = 8 * 1024;
const CHUNK = 16 * 1024 * 1024;
const HEAD_RE = /^\{"type":"([a-z_]+)","id":"([^"]+)","parentId":(?:null|"([^"]+)")/;

export interface LineRef {
  type: string;
  id: string;
  parentId: string | null;
  start: number;
  end: number;
  /** message role, or customType display flag, decided at index time */
  role?: string;
  visible: boolean;
}

/** Entry shapes sent to the phone. */
export type Entry =
  | { kind: "user"; id: string; ts: string; text: string; images: number; truncated?: boolean }
  | { kind: "assistant"; id: string; ts: string; model: string | null; blocks: Block[]; stopReason: string | null; error: string | null }
  | { kind: "toolResult"; id: string; ts: string; toolCallId: string; toolName: string; text: string; images: number; isError: boolean; pending?: boolean; durationMs?: number; truncated: boolean; bytes: number }
  | { kind: "bash"; id: string; ts: string; command: string; output: string; exitCode: number | null; truncated: boolean }
  | { kind: "compaction"; id: string; ts: string; summary: string; tokensBefore: number | null }
  | { kind: "branchSummary"; id: string; ts: string; summary: string }
  | { kind: "custom"; id: string; ts: string; customType: string; text: string; truncated?: boolean }
  | { kind: "model"; id: string; ts: string; provider: string; modelId: string };

export type Block = { type: "text"; text: string; imageSource?: { entryId: string; block: number }; files?: { start: number; end: number }[] } | { type: "thinking"; text: string; redacted?: boolean } | { type: "toolCall"; id: string; name: string; args: string; argsTruncated: boolean; questions?: AgyQuestion[] };

function clip(s: unknown, max: number): { text: string; truncated: boolean } {
  const t = typeof s === "string" ? s : "";
  return t.length > max ? { text: t.slice(0, max), truncated: true } : { text: t, truncated: false };
}

function textAndImages(content: unknown): { text: string; images: number } {
  if (typeof content === "string") return { text: content, images: 0 };
  let text = "";
  let images = 0;
  if (Array.isArray(content))
    for (const b of content) {
      if (b?.type === "text") text += (text ? "\n" : "") + (b.text ?? "");
      else if (b?.type === "image") images++;
    }
  return { text, images };
}

export type Turn = { id: string; ts: string; text: string };
export const MAX_TURNS = 500;
const TURN_HEAD = 64 * 1024;

/** The first string value of `key` in JSON text that may be cut off. */
export function leadingString(raw: string, key: string): string {
  const at = raw.indexOf(`"${key}":"`);
  if (at < 0) return "";
  const body = /^(?:[^"\\]|\\.)*/.exec(raw.slice(at + key.length + 4))![0];
  try {
    // Drop an escape sequence or character cut at the end of the read.
    return JSON.parse(`"${body.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "")}"`).replace(/\uFFFD$/, "");
  } catch {
    return "";
  }
}

/** One line, parsed when it fits in 64 KiB; otherwise its leading text (photos can make lines huge). */
export function readHead(fd: number, start: number, length: number): { row: any } | { raw: string } {
  const buf = Buffer.allocUnsafe(Math.min(length, TURN_HEAD));
  const got = fs.readSync(fd, buf, 0, buf.length, start);
  return parseHead(buf.toString("utf8", 0, got), got < length);
}

function parseHead(raw: string, partial: boolean): { row: any } | { raw: string } {
  if (partial) return { raw };
  try {
    return { row: JSON.parse(raw) };
  } catch {
    return { raw };
  }
}

export const preview = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160);

function promptPreview(id: string, head: ReturnType<typeof parseHead>): Turn {
  const text = "row" in head ? textAndImages(head.row?.message?.content).text : leadingString(head.raw, "text") || leadingString(head.raw, "content");
  const ts = "row" in head ? String(head.row?.timestamp ?? "") : leadingString(head.raw, "timestamp");
  // A detached UTF-16 copy preserves even a surrogate split by the 160-unit limit.
  return { id, ts, text: Buffer.from(preview(text), "utf16le").toString("utf16le") };
}

/** Which raw lines are shown in the transcript. System messages (prompt and tool declarations) are not. */
function visibleOf(type: string, role: string | undefined, display: boolean | undefined): boolean {
  if (type === "message") return role !== "system" && role !== undefined;
  if (type === "custom_message") return display !== false;
  return type === "compaction" || type === "branch_summary" || type === "model_change";
}

export function normalizeEntry(row: any, full = false): Entry | null {
  const id = String(row?.id ?? "");
  const ts = String(row?.timestamp ?? "");
  const lim = full ? 2 * 1024 * 1024 : TEXT_LIMIT;
  const toolLim = full ? 2 * 1024 * 1024 : TOOL_TEXT_LIMIT;
  switch (row?.type) {
    case "message": {
      const m = row.message ?? {};
      switch (m.role) {
        case "user": {
          const { text, images } = textAndImages(m.content);
          const c = clip(text, lim);
          return { kind: "user", id, ts, text: c.text, images, ...(c.truncated ? { truncated: true } : {}) };
        }
        case "assistant": {
          const blocks: Block[] = [];
          for (const b of Array.isArray(m.content) ? m.content : []) {
            if (b?.type === "text") {
              const text = clip(b.text, lim).text;
              // Preserve the original block address when the phone splits a turn into timeline rows.
              const files = !full && text.includes(".") ? fileSpans(text) : [];
              blocks.push({ type: "text", text, ...(text.includes("![") || files.length ? { imageSource: { entryId: id, block: blocks.length } } : {}),
                ...(files.length ? { files } : {}) });
            } else if (b?.type === "thinking") blocks.push({ type: "thinking", text: clip(b.thinking, lim).text, ...(b.redacted ? { redacted: true } : {}) });
            else if (b?.type === "toolCall") {
              let args = "";
              try {
                args = JSON.stringify(b.arguments ?? {});
              } catch {}
              const a = clip(args, full ? lim : ARGS_LIMIT);
              blocks.push({ type: "toolCall", id: String(b.id ?? ""), name: String(b.name ?? ""), args: a.text, argsTruncated: a.truncated });
            }
          }
          return { kind: "assistant", id, ts, model: m.model ?? null, blocks, stopReason: m.stopReason ?? null, error: m.errorMessage ? clip(m.errorMessage, 4000).text : null };
        }
        case "toolResult": {
          const { text, images } = textAndImages(m.content);
          const c = clip(text, toolLim);
          return { kind: "toolResult", id, ts, toolCallId: String(m.toolCallId ?? ""), toolName: String(m.toolName ?? ""), text: c.text, images, isError: Boolean(m.isError), truncated: c.truncated, bytes: text.length };
        }
        case "bashExecution": {
          const c = clip(m.output, toolLim);
          return { kind: "bash", id, ts, command: clip(m.command, 4000).text, output: c.text, exitCode: typeof m.exitCode === "number" ? m.exitCode : null, truncated: c.truncated || Boolean(m.truncated) };
        }
        case "custom": {
          if (m.display === false) return null;
          const c = clip(textAndImages(m.content).text, lim);
          return { kind: "custom", id, ts, customType: String(m.customType ?? ""), text: c.text, ...(c.truncated ? { truncated: true } : {}) };
        }
        case "branchSummary":
          return { kind: "branchSummary", id, ts, summary: clip(m.summary, lim).text };
        case "compactionSummary":
          return { kind: "compaction", id, ts, summary: clip(m.summary, lim).text, tokensBefore: m.tokensBefore ?? null };
        default:
          return null;
      }
    }
    case "custom_message": {
      if (row.display === false) return null;
      const c = clip(textAndImages(row.content).text, lim);
      return { kind: "custom", id, ts, customType: String(row.customType ?? ""), text: c.text, ...(c.truncated ? { truncated: true } : {}) };
    }
    case "compaction":
      return { kind: "compaction", id, ts, summary: clip(row.summary, lim).text, tokensBefore: row.tokensBefore ?? null };
    case "branch_summary":
      return { kind: "branchSummary", id, ts, summary: clip(row.summary, lim).text };
    case "model_change":
      return { kind: "model", id, ts, provider: String(row.provider ?? ""), modelId: String(row.modelId ?? "") };
    default:
      return null;
  }
}

/** Incremental line index of one session file. */
export class SessionFile {
  path: string;
  header: any = null;
  lines: LineRef[] = [];
  byId = new Map<string, LineRef>();
  private promptRefs?: LineRef[];
  // Bounded previews copied from the index pass, not hundreds of random shared-disk reads.
  private previews = new Map<LineRef, Turn>();
  private size = -1;
  private mtime = -1;
  offset = 0;
  ino = 0;
  /** Bumped when the file was replaced or truncated and the index rebuilt. */
  generation = 0;
  usedAt = Date.now();

  constructor(file: string) {
    this.path = file;
  }

  /** Prime a cold file off the request path. Only publish it once all complete lines are indexed. */
  async prime() {
    const fd = await fs.promises.open(this.path, "r");
    try {
      const st = await fd.stat();
      this.ino = st.ino;
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, st.size));
      while (this.offset < st.size) {
        const len = Math.min(buf.length, st.size - this.offset);
        const { bytesRead } = await fd.read(buf, 0, len, this.offset);
        if (!bytesRead) throw new Error("session truncated during indexing");
        if (!this.indexChunk(buf.subarray(0, bytesRead))) {
          if (bytesRead === CHUNK) return; // update() handles oversized single records.
          break;
        }
      }
      this.size = st.size;
      this.mtime = st.mtimeMs;
    } finally { await fd.close(); }
  }

  private indexChunk(buf: Buffer) {
    let start = 0;
    for (let nl = buf.indexOf(0x0a); nl >= 0; nl = buf.indexOf(0x0a, start)) {
      this.indexLine(buf, start, nl, this.offset);
      start = nl + 1;
    }
    this.offset += start;
    return start;
  }

  /** Index newly appended lines. Returns the new refs (empty when nothing changed). Rebuilds on replace/truncate. */
  update(): LineRef[] {
    this.usedAt = Date.now();
    const current = fs.statSync(this.path);
    if (current.ino === this.ino && current.size === this.size && current.mtimeMs === this.mtime) return [];
    const fd = fs.openSync(this.path, "r");
    try {
      const st = fs.fstatSync(fd);
      this.promptRefs = undefined;
      if (st.ino !== this.ino || st.size <= this.size) {
        this.header = null;
        this.lines = [];
        this.byId.clear();
        this.previews.clear();
        if (this.ino !== 0) this.generation++;
        this.offset = 0;
        this.ino = st.ino;
      }
      const from = this.lines.length;
      while (this.offset < st.size) {
        const len = Math.min(CHUNK, st.size - this.offset);
        const buf = Buffer.allocUnsafe(len);
        const got = fs.readSync(fd, buf, 0, len, this.offset);
        if (!this.indexChunk(buf.subarray(0, got))) {
          if (got < CHUNK) break; // partial last line: read again next time
          const end = this.findLineEnd(fd, this.offset + got, st.size);
          if (end < 0) break;
          const big = Buffer.allocUnsafe(end - this.offset);
          if (fs.readSync(fd, big, 0, big.length, this.offset) !== big.length) throw new Error("short session read");
          this.indexLine(big, 0, big.length, this.offset);
          this.offset = end + 1;
        }
      }
      this.size = st.size;
      this.mtime = st.mtimeMs;
      return this.lines.slice(from);
    } finally {
      fs.closeSync(fd);
    }
  }

  private findLineEnd(fd: number, from: number, size: number): number {
    const b = Buffer.allocUnsafe(64 * 1024);
    for (let p = from; p < size; ) {
      const got = fs.readSync(fd, b, 0, b.length, p);
      if (got <= 0) return -1;
      const i = b.indexOf(0x0a);
      if (i >= 0 && i < got) return p + i;
      p += got;
    }
    return -1;
  }

  private indexLine(buf: Buffer, s: number, e: number, base: number): LineRef | null {
    if (e <= s) return null;
    if (!this.header && this.lines.length === 0 && base + s === 0) {
      try {
        this.header = JSON.parse(buf.toString("utf8", s, e));
      } catch {}
      return null;
    }
    const head = buf.toString("utf8", s, Math.min(e, s + 300));
    let type: string, id: string, parentId: string | null;
    let role: string | undefined;
    let display: boolean | undefined;
    const m = HEAD_RE.exec(head);
    if (m) {
      type = m[1];
      id = m[2];
      parentId = m[3] ?? null;
      if (type === "message") {
        const r = /"message":\{"role":"([A-Za-z]+)"/.exec(head) ?? /"role":"([A-Za-z]+)"/.exec(head);
        role = r?.[1];
        if (!role) {
          // role further in: parse the line once
          try {
            role = JSON.parse(buf.toString("utf8", s, e)).message?.role;
          } catch {}
        }
        if (role === "custom") display = !/"display":false/.test(buf.toString("utf8", s, Math.min(e, s + 4096)));
      } else if (type === "custom_message") {
        display = !/"display":false/.test(buf.toString("utf8", s, Math.min(e, s + 4096)));
      }
    } else {
      let row: any;
      try {
        row = JSON.parse(buf.toString("utf8", s, e));
      } catch {
        return null;
      }
      if (typeof row?.id !== "string") return null;
      type = String(row.type);
      id = row.id;
      parentId = typeof row.parentId === "string" ? row.parentId : null;
      role = row.message?.role;
      display = type === "custom_message" ? row.display !== false : row.message?.display;
    }
    const ref: LineRef = { type, id, parentId, start: base + s, end: base + e, role, visible: visibleOf(type, role, display) };
    if (type === "message" && role === "user") {
      const raw = buf.toString("utf8", s, Math.min(e, s + TURN_HEAD));
      const turn = promptPreview(id, parseHead(raw, e - s > TURN_HEAD));
      this.previews.set(ref, turn);
      if (this.previews.size > MAX_TURNS) this.previews.delete(this.previews.keys().next().value!);
    }
    this.lines.push(ref);
    this.byId.set(id, ref);
    return ref;
  }

  get leafId(): string | null {
    return this.lines.length ? this.lines[this.lines.length - 1].id : null;
  }

  /** Walk backwards so a recent page can stop after its first unseen entry. */
  private *ancestors(leafId = this.leafId): Generator<LineRef> {
    const seen = new Set<string>();
    for (let id = leafId; id && !seen.has(id); ) {
      seen.add(id);
      const ref = this.byId.get(id);
      if (!ref) break;
      yield ref;
      id = ref.parentId;
    }
  }

  /** Ids on the path root → leaf. */
  branch(leafId = this.leafId): LineRef[] {
    return Array.from(this.ancestors(leafId)).reverse();
  }

  /** The user prompts on the current branch, newest last, for the overview. */
  turns(): Turn[] {
    if (!this.promptRefs) {
      const refs: LineRef[] = [];
      for (const ref of this.ancestors()) {
        if (ref.type === "message" && ref.role === "user") refs.push(ref);
        if (refs.length === MAX_TURNS) break;
      }
      this.promptRefs = refs.reverse();
    }
    let fd: number | undefined;
    try {
      return this.promptRefs.map((r) => {
        const turn = this.previews.get(r);
        if (turn) return turn;
        // A rewind can restore an older branch outside the last 500 physical prompts.
        fd ??= fs.openSync(this.path, "r");
        return promptPreview(r.id, readHead(fd, r.start, r.end - r.start));
      });
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  read(refs: LineRef[]): any[] {
    if (!refs.length) return [];
    const fd = fs.openSync(this.path, "r");
    try {
      // Read adjacent lines together. Avoid one round trip per entry on a shared mount.
      const rows = [];
      for (let i = 0; i < refs.length;) {
        const start = refs[i].start;
        let j = i + 1;
        while (j < refs.length && refs[j].start === refs[j - 1].end + 1 && refs[j].end - start <= CHUNK) j++;
        const buf = Buffer.allocUnsafe(refs[j - 1].end - start);
        if (fs.readSync(fd, buf, 0, buf.length, start) !== buf.length) throw new Error("short session read");
        for (; i < j; i++) {
          const ref = refs[i];
          try { rows.push(JSON.parse(buf.toString("utf8", ref.start - start, ref.end - start))); }
          catch { rows.push(null); }
        }
      }
      return rows;
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * One page of visible entries on the current branch, oldest first, ending
   * just before `before` (or at the leaf).
   */
  page(before: string | null, limit: number): { entries: Entry[]; hasMore: boolean; leafId: string | null } {
    const refs: LineRef[] = [];
    let collecting = !before;
    let hasMore = false;
    for (const ref of this.ancestors()) {
      if (!ref.visible) continue;
      if (!collecting) {
        collecting = ref.id === before;
        continue;
      }
      if (refs.length >= limit) { hasMore = true; break; }
      refs.push(ref);
    }
    // A stale or off-branch cursor has always meant the newest page.
    if (!collecting) return this.page(null, limit);
    const entries = this.read(refs.reverse())
      .map((row) => normalizeEntry(row))
      .filter((e): e is Entry => e !== null);
    return { entries, hasMore, leafId: this.leafId };
  }
}

/** Small LRU of indexed session files. */
export class HistoryCache {
  files = new Map<string, SessionFile>();
  max: number;
  constructor(max = 12) {
    this.max = max;
  }
  private pending = new Map<string, Promise<void>>();

  private remember(f: SessionFile) {
    this.files.set(f.path, f);
    if (this.files.size > this.max) {
      const oldest = [...this.files.values()].sort((a, b) => a.usedAt - b.usedAt)[0];
      this.files.delete(oldest.path);
    }
  }

  async prime(file: string): Promise<void> {
    if (this.files.has(file)) return;
    const pending = this.pending.get(file);
    if (pending) return pending;
    if (this.pending.size >= 2) {
      await Promise.race(this.pending.values()).catch(() => {});
      return this.prime(file);
    }
    const f = new SessionFile(file);
    const task = f.prime().then(() => {
      if (!this.files.has(file)) {
        f.usedAt = Date.now();
        this.remember(f);
      }
    }).finally(() => this.pending.delete(file));
    this.pending.set(file, task);
    return task;
  }

  get(file: string): SessionFile {
    let f = this.files.get(file);
    if (!f) {
      f = new SessionFile(file);
      this.remember(f);
    }
    f.update();
    return f;
  }
}
