// Search a bounded sample of the current conversation, never raw JSON or terminal output.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { agySearchEntry, isAgy } from "./agy.ts";
import { normalizeEntry, type Entry } from "./history.ts";
import type { TreeProject } from "./tree.ts";

const MAX_SESSIONS = 300;
const WINDOW = 512 * 1024;
const LIMIT = 40;
type Source = { id: string; path: string; stamp: string; mtime: number; stepEnd?: number };
type Text = { role: "user" | "assistant"; text: string; lower: string };
type Document = { source: Source; lines?: Text[] };

function* messages(buffer: Buffer, offset: number, agy: boolean): Generator<Entry> {
  const rows = new Map<string | number, any>();
  let leaf: string | undefined;
  // A nonzero offset includes a look-behind byte to detect a clean line boundary.
  let start = offset ? buffer.indexOf(10) + 1 : 0;
  if (offset && !start) return;
  for (let end = buffer.indexOf(10, start); end >= 0; end = buffer.indexOf(10, start)) {
    const line = buffer.toString("utf8", start, end);
    start = end + 1;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (agy) {
      if (Number.isSafeInteger(row?.step_index)) rows.set(row.step_index, row);
    } else if (typeof row?.id === "string" && row.type !== "session") {
      rows.set(row.id, row);
      leaf = row.id;
    }
  }
  if (agy) {
    for (const step of [...rows.values()].sort((a, b) => b.step_index - a.step_index)) {
      const entry = agySearchEntry(step);
      if (entry) yield entry;
    }
    return;
  }
  // A fork can leave newer, abandoned entries in the same file. Stop at the window edge.
  while (leaf && rows.has(leaf)) {
    const row = rows.get(leaf);
    rows.delete(leaf);
    leaf = row.parentId;
    if (row.type !== "message" || !["user", "assistant"].includes(row.message?.role)) continue;
    const entry = normalizeEntry(row);
    if (entry) yield entry;
  }
}

async function sample(source: Source) {
  const file = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await file.stat();
    if (!st.isFile()) return [];
    const offset = Math.max(0, st.size - WINDOW - 1);
    const buf = Buffer.allocUnsafe(st.size - offset);
    let bytesRead = 0;
    while (bytesRead < buf.length) {
      const chunk = await file.read(buf, bytesRead, buf.length - bytesRead, offset + bytesRead);
      if (!chunk.bytesRead) throw new Error("Transcript changed while reading");
      bytesRead += chunk.bytesRead;
    }
    const lines: Text[] = [];
    const left = { user: 12, assistant: 8 };
    for (const entry of messages(buf, offset, isAgy(source.id))) {
      if (source.stepEnd !== undefined && Number(entry.id.slice(1)) >= source.stepEnd) continue;
      if (entry.kind !== "user" && entry.kind !== "assistant") continue;
      if (!left[entry.kind]) continue;
      if (entry.kind === "assistant" && (entry.error || (entry.stopReason && entry.stopReason !== "stop") || entry.blocks.some((b) => b.type === "toolCall"))) continue;
      const raw = entry.kind === "user" ? entry.text : entry.blocks.filter((b) => b.type === "text").map((b) => b.text).join(" ");
      const text = raw.replace(/\s+/g, " ").trim();
      if (!text) continue;
      // Keep conclusions at the end of long replies, without joining unrelated fragments.
      const parts = text.length > 1200 ? [text.slice(0, 800), text.slice(-400)] : [text];
      for (const part of parts) {
        // Detach slices from large JSON lines (in particular messages with image attachments).
        const value = Buffer.from(part).toString();
        lines.push({ role: entry.kind, text: value, lower: value.toLowerCase() });
      }
      left[entry.kind]--;
      if (!left.user && !left.assistant) break;
    }
    return lines;
  } finally { await file.close(); }
}

function excerpt(lines: Text[], terms: string[]) {
  let best: Text | undefined;
  let word = "";
  let score = 0;
  const seen = new Set<string>();
  for (const line of lines) {
    const found = terms.filter((t) => line.lower.includes(t));
    if (!found.length) continue;
    for (const t of found) seen.add(t);
    const rank = found.length * 2 + Number(line.role === "user");
    if (rank <= score) continue;
    best = line;
    score = rank;
    word = found[0];
  }
  if (!best || seen.size !== terms.length) return;
  const at = best.lower.indexOf(word);
  const from = Math.max(0, at - 16);
  const end = at + word.length;
  return {
    role: best.role, before: (from ? "…" : "") + best.text.slice(from, at), match: best.text.slice(at, end),
    after: best.text.slice(end, end + 48) + (end + 48 < best.text.length ? "…" : ""),
  };
}

export class ContentSearch {
  private docs = new Map<string, Document>();
  private building?: Promise<void>;

  refresh(sources: Source[]) {
    const next = new Map<string, Document>();
    for (const source of [...sources].sort((a, b) => b.mtime - a.mtime).slice(0, MAX_SESSIONS)) {
      const prev = this.docs.get(source.id);
      next.set(source.id, prev?.source.path === source.path && prev.source.stamp === source.stamp && prev.source.stepEnd === source.stepEnd ? prev : { source });
    }
    this.docs = next;
  }

  // Share a cold build across phones. Only changed files need another bounded read.
  private async build() {
    const missing = [...this.docs.values()].filter((doc) => !doc.lines);
    for (let i = 0; i < missing.length; i += 4) {
      await Promise.all(missing.slice(i, i + 4).map(async (doc) => {
        try { doc.lines = await sample(doc.source); } catch { /* Retry unavailable files on the next search. */ }
      }));
    }
  }

  async find(query: string, projects: TreeProject[]) {
    this.building ??= this.build().finally(() => { this.building = undefined; });
    await this.building;
    const terms = [...new Set(query.trim().toLowerCase().split(/\s+/))];
    const hits = [];
    for (const p of projects) {
      const folders = new Map(p.folders.map((f) => [f.id, f.name]));
      for (const s of p.sessions) {
        const doc = this.docs.get(s.id);
        if (!doc?.lines?.length) continue;
        const meta = [p.name, folders.get(s.folderId ?? ""), s.title, s.live?.address, isAgy(s.id) ? "agy antigravity" : s.kind].join(" ").toLowerCase();
        const missing = terms.filter((t) => !meta.includes(t));
        if (!missing.length) continue;
        const hit = excerpt(doc.lines, missing);
        if (hit) hits.push({ id: s.id, mtime: s.mtime, ...hit });
      }
    }
    hits.sort((a, b) => Number(b.role === "user") - Number(a.role === "user") || b.mtime - a.mtime);
    return { hits: hits.slice(0, LIMIT), more: hits.length > LIMIT, partial: [...this.docs.values()].some((d) => !d.lines) };
  }
}
