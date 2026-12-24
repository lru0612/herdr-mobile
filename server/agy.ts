// Read-only Antigravity CLI history. The desktop indexes the same antigravity:<uuid>
// identities. Metadata comes from SQLite; chat comes from the JSONL logs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { leadingString, MAX_TURNS, normalizeEntry, preview, readHead, type Entry, type Turn } from "./history.ts";
import { writeFileAtomic } from "./auth.ts";
import type { Terminal } from "./herdr.ts";
import { HttpError } from "./http.ts";
import { questionsOf } from "./agy-questions.ts";
import { readRaster } from "./images.ts";
import { log } from "./log.ts";

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const prefix = "antigravity:";
export const isAgy = (id: string) => id.startsWith(prefix);

export type AgySummary = {
  id: string; name: string; cwd: string; path: string; mtime: number; stamp: string; parent: string | null;
  stepEnd?: number; dbStamp?: string;
  /** Oldest first. AGY may have no log of its own until its first new turn. */
  bases?: { path: string; below: number; cutoff: number }[];
};
type Fork = { source: string; at: number; cutoff: number };

function workspace(uris: string, allowed: Set<string>) {
  try {
    const list = JSON.parse(uris);
    if (Array.isArray(list)) for (const uri of list) {
      if (typeof uri !== "string" || !uri.startsWith("file:///")) continue;
      const cwd = path.resolve(fileURLToPath(uri));
      if (allowed.has(cwd)) return cwd;
    }
  } catch { /* Ignore a malformed summary, not the rest of the index. */ }
}

function transcript(root: string, id: string) {
  const dir = path.join(root, "brain", id, ".system_generated", "logs");
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (st?.isFile() && st.size && fs.realpathSync(file) === file) return { file, size: st.size, stamp: `${st.ino}:${st.size}:${st.mtimeMs}` };
    } catch { /* The CLI can move a conversation while we scan. */ }
  }
}

// AGY rewinds its SQLite trajectory but leaves the old tail in both transcripts.
function trajectory(root: string, uuid: string, prev?: AgySummary) {
  const file = path.join(root, "conversations", `${uuid}.db`);
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return {};
    const wal = fs.lstatSync(`${file}-wal`, { throwIfNoEntry: false });
    const dbStamp = `${st.ino}:${st.size}:${st.mtimeMs}:${wal?.ino}:${wal?.size}:${wal?.mtimeMs}`;
    if (prev?.dbStamp === dbStamp) return { dbStamp, stepEnd: prev.stepEnd };
    if (fs.realpathSync(file) !== file) return {};
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const end = db.prepare("SELECT coalesce(max(idx) + 1, 0) AS n FROM steps").get()?.n;
      if (typeof end === "number" && Number.isSafeInteger(end) && end >= 0) return { dbStamp, stepEnd: end };
    } finally { db.close(); }
  } catch { /* Keep the last known boundary if the writer is busy. */ }
  return { stepEnd: prev?.stepEnd };
}

function userText(content: string) {
  const start = content.indexOf("<USER_REQUEST>");
  const end = content.lastIndexOf("</USER_REQUEST>");
  if (start < 0) return content.split("<ADDITIONAL_METADATA>", 1)[0].trim();
  // A missing end tag means the line was read only in part.
  return content.slice(start + "<USER_REQUEST>".length, end < start ? undefined : end).replace(/^\n|\n$/g, "");
}

const CHUNK = 8 * 1024 * 1024;
const visibleStep = (s: any) => Number.isSafeInteger(s?.step_index) && s.step_index >= 0 && (
  (s.type === "USER_INPUT" && s.source === "USER_EXPLICIT") || s.type === "CHECKPOINT" || s.type === "ERROR_MESSAGE" ||
  (s.source === "MODEL" && ["PLANNER_RESPONSE", "GENERIC", "RUN_COMMAND"].includes(s.type))
);

// Empty subagent stubs contain only internal setup messages.
function systemStub(file: string) {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    return !lines.slice(0, -1).some((line) => {
      try { return visibleStep(JSON.parse(line)); } catch { return false; }
    });
  } catch { return true; }
}

type Ref = { index: number; type: string; start: number; length: number; calls?: string[]; result?: { id: string; name: string }; layer?: number };

function callArgs(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  return Object.fromEntries(Object.entries(args).map(([k, v]) => {
    // Some CLI versions quote each value as a separate JSON string.
    if (typeof v === "string" && v.startsWith('"')) {
      try { return [k, JSON.parse(v)]; } catch { /* Already plain text. */ }
    }
    return [k, v];
  }));
}

function callsOf(step: any): { name: string; args: unknown }[] {
  return Array.isArray(step.tool_calls) ? step.tool_calls.filter((c: any) => typeof c?.name === "string") : [];
}

// Esc / a stop from the phone ends an AGY turn as "context canceled by user".
const CANCELED = /context canceled by user|operation was aborted|request was cancelled/i;
const canceled = (step: any) => CANCELED.test(String(step.error ?? "")) || CANCELED.test(String(step.content ?? "").slice(0, 300));

function uploadedImages(step: any): string[] {
  if (!Array.isArray(step?.media)) return [];
  return step.media.filter((m: any) => typeof m?.uri === "string" && /^image\/(png|jpeg|gif|webp)$/.test(m.mime_type) &&
    /\/\.user_uploaded\/uploaded_media_(?:\d+_)?\d+\.(?:png|jpe?g|webp|gif)$/.test(m.uri)).map((m: any) => m.uri);
}

function projectStep(step: any, ref: Pick<Ref, "index" | "result">, full: boolean): Entry | null {
  const id = `s${ref.index}`;
  const timestamp = typeof step.created_at === "string" ? step.created_at : "";
  const message = (message: object) => normalizeEntry({ id, timestamp, type: "message", message }, full);
  const content = typeof step.content === "string" ? step.content : "";
  const error = typeof step.error === "string" ? step.error : "";
  if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
    const entry = message({ role: "user", content: userText(content) });
    if (entry?.kind === "user") entry.images = uploadedImages(step).length;
    return entry;
  }
  if (step.type === "PLANNER_RESPONSE") {
    const calls = callsOf(step);
    const blocks = [];
    if (typeof step.thinking === "string" && step.thinking.trim()) blocks.push({ type: "thinking", thinking: step.thinking });
    if (content.trim()) blocks.push({ type: "text", text: content });
    const toolBlocks = calls.map((call, i) => ({ type: "toolCall", id: `${id}:${i}`, name: call.name, arguments: callArgs(call.args) }));
    blocks.push(...toolBlocks);
    const failed = step.status === "ERROR" || Boolean(error);
    const aborted = canceled(step);
    const entry = message({ role: "assistant", content: blocks, model: typeof step.model === "string" ? step.model : null,
      stopReason: aborted ? "aborted" : failed ? "error" : calls.length ? "toolUse" : "stop", errorMessage: failed && !aborted ? error || "请求失败" : null });
    if (entry?.kind === "assistant") {
      let i = 0;
      for (const b of entry.blocks) {
        if (b.type !== "toolCall") continue;
        const args = toolBlocks[i++].arguments;
        if (b.name === "ask_question") b.questions = questionsOf(args.questions);
      }
    }
    return entry;
  }
  const text = content.replace(/^(?:Created|Completed) At: [^\n]*\n?/gm, "").trim();
  if (step.type === "CHECKPOINT") {
    const tokens = Number(step.input_tokens) + Number(step.cache_read_tokens ?? 0);
    return normalizeEntry({ type: "compaction", id, timestamp, summary: text, tokensBefore: tokens || null }, full);
  }
  if (step.type === "ERROR_MESSAGE" && !ref.result) {
    // A stopped turn already reads "已停止" on the step it cancelled.
    if (canceled(step)) return null;
    return message({ role: "assistant", content: [], stopReason: "error", errorMessage: error || text || "请求失败" });
  }
  const failed = step.type === "ERROR_MESSAGE" || step.status === "ERROR" || Boolean(error) || (typeof step.exit_code === "number" && step.exit_code !== 0);
  const result = message({ role: "toolResult", toolCallId: ref.result?.id ?? id, toolName: ref.result?.name ?? "工具输出",
    content: error || text, isError: failed });
  if (result?.kind === "toolResult") {
    if (step.status === "RUNNING") result.pending = true;
    else {
      // AGY may repeat the timing header. Use only the leading pair for this step.
      const times = /^Created At: ([\dT:+.Z-]+)\r?\nCompleted At: ([\dT:+.Z-]+)\r?(?:\n|$)/.exec(content);
      if (times) {
        const start = Date.parse(times[1]);
        const elapsed = Date.parse(times[2]) - start;
        if (elapsed >= 0 && Math.abs(start - Date.parse(timestamp)) < 1000) result.durationMs = elapsed;
      }
    }
  }
  return result;
}

export function agySearchEntry(step: any) {
  if (!visibleStep(step) || !["USER_INPUT", "PLANNER_RESPONSE"].includes(step.type) || step.status === "RUNNING") return null;
  return projectStep(step, { index: step.step_index }, false);
}

// Rows are ordered but may have gaps (hidden steps and earlier rewinds).
function lowerBound(rows: Ref[], index: number) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].index < index) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function position(rows: Ref[], id: string) {
  const i = lowerBound(rows, Number(id.slice(1)));
  return i < rows.length && `s${rows[i].index}` === id ? i : -1;
}

// Keep offsets, not tool output. Repeated step numbers replace their earlier versions.
class Transcript {
  rows: Ref[] = [];
  private offset = 0;
  private stamp = "";
  private ino = 0;
  private size = 0;
  private cutoff: number;
  // A fork shows its source as it was when the fork was made.
  constructor(cutoff = Infinity) { this.cutoff = cutoff; }

  update(fd: number) {
    const st = fs.fstatSync(fd);
    const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (this.stamp === stamp) return;
    if (this.ino !== st.ino || st.size <= this.size) {
      this.rows = [];
      this.offset = 0;
    }
    const changes = new Map<number, Ref | null>();
    let first = Infinity;
    // Publish the new offset only once the entire scan succeeds.
    let offset = this.offset;
    const buf = Buffer.allocUnsafe(Math.min(st.size - offset, CHUNK));
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - offset), offset);
      const chunk = buf.subarray(0, n);
      let from = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
        let step;
        try { step = JSON.parse(chunk.toString("utf8", from, end)); } catch { /* Ignore corrupt lines. */ }
        const index = step?.step_index;
        const afterFork = this.cutoff !== Infinity && Date.parse(step?.created_at) > this.cutoff;
        if (Number.isSafeInteger(index) && !afterFork) {
          first = Math.min(first, index);
          let ref: Ref | null = null;
          if (visibleStep(step)) {
            ref = { index, type: step.type, start: offset + from, length: end - from };
            if (step.type === "PLANNER_RESPONSE") ref.calls = callsOf(step).map((c) => c.name);
          }
          changes.set(index, ref);
        }
        from = end + 1;
      }
      if (!from) {
        if (n === CHUNK) throw new HttpError(422, "AGY_STEP_TOO_LARGE", "AGY 单步记录超过 8 MiB");
        break; // Retry an incomplete UTF-8 line on the next append.
      }
      offset += from;
    }
    // Merge just the affected suffix; a hidden rewrite is a tombstone, not a gap to refill.
    if (changes.size) {
      const start = lowerBound(this.rows, first);
      for (const old of this.rows.splice(start)) if (!changes.has(old.index)) changes.set(old.index, old);
      const suffix = [...changes.values()].filter((r) => r !== null).sort((a, b) => a.index - b.index);
      for (const ref of suffix) this.rows.push(ref);
      pairResults(this.rows, start);
    }
    this.offset = offset;
    this.stamp = stamp;
    this.ino = st.ino;
    this.size = st.size;
  }
}

function pairResults(rows: Ref[], start = 0) {
  if (start >= rows.length) return;
  // A changed result may belong to a call just before the changed suffix.
  while (start > 0 && !rows[start].calls && !["USER_INPUT", "CHECKPOINT"].includes(rows[start].type)) start--;
  let planner: Ref | undefined;
  let next = 0;
  for (let i = start; i < rows.length; i++) {
    const row = rows[i];
    row.result = undefined;
    if (row.calls) { planner = row; next = 0; }
    else if (row.type === "USER_INPUT" || row.type === "CHECKPOINT") planner = undefined;
    else if (planner?.calls && next < planner.calls.length) {
      row.result = { id: `s${planner.index}:${next}`, name: planner.calls[next] };
      next++;
    }
  }
}

function readStep(fd: number, ref: Ref) {
  const buf = Buffer.allocUnsafe(ref.length);
  if (fs.readSync(fd, buf, 0, buf.length, ref.start) !== buf.length) return null;
  let step;
  try { step = JSON.parse(buf.toString("utf8")); } catch { return null; }
  if (step?.step_index !== ref.index || step.type !== ref.type || !visibleStep(step)) return null;
  return step;
}

function readEntry(fd: number, ref: Ref, full = false): Entry | null {
  const step = readStep(fd, ref);
  return step && projectStep(step, ref, full);
}

type MenuItem = { text: string; selected: boolean };
type RewindMenu = { items: MenuItem[]; first: number; total: number; selected: number };

function rewindBounds(screen: string) {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  const head = lines.findLastIndex((l) => l.trim() === "Rewind Conversation");
  const end = lines.findIndex((l, i) => i > head && l.startsWith("Keyboard:"));
  return { lines, head, end };
}

/** AGY's rewind picker is open, even when its rows are not understood. It swallows typed text. */
export function rewindOpen(screen: string) {
  const { head, end } = rewindBounds(screen);
  return head >= 0 && end >= 0;
}

/** Keep the absolute cursor position even when the picker has scrolled past (current). */
export function rewindMenu(screen: string): RewindMenu | null {
  const { lines, head, end } = rewindBounds(screen);
  if (head < 0 || end < 0) return null;
  const items: MenuItem[] = [];
  let first = 0, total = 0;
  for (const l of lines.slice(head + 1, end)) {
    if (total && l.trim()) return null;
    const range = /^  \[(\d+)-(\d+) of (\d+) items\]$/.exec(l);
    if (range) {
      first = Number(range[1]) - 1;
      total = Number(range[3]);
      if (first < 0 || !items.length || first + items.length !== Number(range[2]) || first + items.length > total) return null;
      continue;
    }
    const m = /^(> |  )(\S.*)$/.exec(l);
    if (m) items.push({ text: m[2], selected: m[1] === "> " });
  }
  const selected = items.findIndex((i) => i.selected);
  if (selected < 0 || selected !== items.findLastIndex((i) => i.selected)) return null;
  return { items, first, total: total || items.length, selected: first + selected };
}

/** Only accept the live editor with the expected number of staged attachments. */
export function agyEditor(screen: string, media = 0): string | null {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  const rules = lines.flatMap((l, i) => /^─{20,}$/.test(l) ? [i] : []);
  // A running background task adds its own rule-separated strip below the box, so take the last pair that starts with ">".
  for (let i = rules.length - 2; i >= 0; i--) {
    const box = lines.slice(rules[i] + 1, rules[i + 1]);
    if (!box.length || !/^>( |$)/.test(box[0])) continue;
    // The attachment strip sits just above the editor. Sent messages say "image(s)" instead.
    const strip = lines.slice(Math.max(0, rules[i] - 20), rules[i]).join("\n");
    const attached = strip.match(/^\s*[▸▾] 📎 (\d+) media(?:\(s\))? attached\b/im);
    if (Number(attached?.[1] ?? 0) !== media) return null;
    return box.map((l, j) => (j ? l.replace(/^ {2}/, "") : l.slice(2))).join("\n").trim();
  }
  return null;
}

/** Match the whole restored draft, allowing AGY's soft wraps but not a partial or edited prompt. */
export function rewindClearCount(editor: string, prompt: string) {
  let rest = prompt.trim().replace(/\r\n/g, "\n");
  if (!editor || !rest) return 0;
  for (const row of editor.split("\n")) {
    if (!rest.startsWith(row)) return 0;
    rest = rest.slice(row.length).replace(/^ *\n?/, "");
  }
  if (rest) return 0;
  // Ctrl+U removes the line up to the cursor, or joins lines at column zero.
  const lines = prompt.trim().split("\n");
  const count = lines.length - 1 + lines.filter(Boolean).length;
  return count <= 200 ? count : 0;
}

// Only trust queue hints anchored to the current AGY input box, not text in the transcript.
export function agyQueue(screen: string, text: string) {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  const top = lines.findLastIndex((l, i) => /^─{20,}$/.test(l) && lines[i + 1] === ">" && /^─{20,}$/.test(lines[i + 2]));
  if (top < 1) return null;
  const below = lines.slice(top + 3);
  const last = lines[top - 1];
  if (!below.some((l) => /^ +Press up to edit queued messages\b/.test(l))) {
    return below.some((l) => /^esc to cancel\b/.test(l)) && !last.startsWith("▸ ") && !last.includes("Sending to agent...") ? "empty" : null;
  }
  const sending = last === "  ⎿  Sending to agent...";
  const row = top - (sending ? 2 : 1);
  const prev = lines[row - 1] ?? "";
  if (row < 1 || /^▸ |Sending to agent\.\.\./.test(prev) || text.endsWith("...") || text.endsWith("…")) return null;
  if (lines[row] !== `▸ ${text}${sending ? "" : " (alt+m to send immediately)"}`) return null;
  return sending ? "sending" : "ready";
}

// AGY cuts long rows by bytes, so a split CJK character shows as U+FFFD before the ellipsis.
const normalize = (s: string) => s.replace(/\s+/g, " ").replace(/\uFFFD*(?:…|\.\.\.)$/, "").trim();
// The picker shortens long prompts; the overview stores 160 characters.
export function samePrompt(shown: string, prompt: string) {
  const a = normalize(shown);
  const b = normalize(prompt);
  const n = Math.min(a.length, b.length);
  return a === b || (n >= 12 && a.slice(0, n) === b.slice(0, n));
}

/** Only the verified, inherited prefix may lack text in this client's transcript. */
export function menuMatches(menu: RewindMenu, prompts: string[], target: number, offset = 0) {
  if (target < 0 || target > prompts.length || menu.selected !== offset + target || menu.total !== offset + prompts.length + 1) return false;
  return menu.items.every((item, i) => {
    const index = menu.first + i - offset;
    if (index < 0) return true;
    if (index === prompts.length) return item.text === "(current)";
    return samePrompt(item.text, prompts[index]);
  });
}

export class AgyIndex {
  byId = new Map<string, AgySummary>();
  /** The system's flock table; a test points this at a fixture. */
  locksFile = "/proc/locks";
  private aliases = new Map<string, string>();
  private held = new Map<number, string | null>();
  private readers = new Map<string, Transcript>();
  private forks = new Map<string, Fork>();
  private root: string;
  private metadata: string;
  private scanId = 0;
  private forksFile: string | null;

  constructor(root: string, agentDir: string, forksFile: string | null = null) {
    this.root = root;
    this.metadata = path.join(agentDir, "herdr-native-sessions", "metadata.json");
    this.forksFile = forksFile;
    try {
      for (const [uuid, f] of Object.entries<any>(JSON.parse(fs.readFileSync(forksFile ?? "", "utf8")))) {
        if (UUID.test(uuid) && UUID.test(f?.source) && Number.isSafeInteger(f.at) && Number.isFinite(f.cutoff)) this.forks.set(uuid, f);
      }
    } catch { /* No forks made from the phone yet. */ }
  }

  /** Remember a fork's source: AGY copies the steps but logs only the new ones. */
  recordFork(child: string, source: string, at: number) {
    this.forks.set(child.slice(prefix.length), { source: source.slice(prefix.length), at, cutoff: Date.now() });
    while (this.forks.size > 200) this.forks.delete(this.forks.keys().next().value!);
    if (this.forksFile) writeFileAtomic(this.forksFile, JSON.stringify(Object.fromEntries(this.forks)));
  }

  async scan(projects: string[]) {
    const scanId = ++this.scanId;
    const allowed = new Set(projects);
    // The desktop mirror lives on the shared mount. Read it before publishing the local snapshot.
    let aliases: any[] = [];
    try {
      const raw = await fs.promises.readFile(this.metadata, "utf8");
      aliases = Object.values(JSON.parse(raw)?.aliases ?? {});
    } catch { /* The desktop mirror is optional. */ }
    if (scanId !== this.scanId) return;
    const next = new Map<string, AgySummary>();
    const dbPath = path.join(this.root, "conversation_summaries.db");
    if (allowed.size && fs.existsSync(dbPath)) {
      try {
        if (!fs.lstatSync(dbPath).isFile()) throw new Error("not a database file");
        const root = fs.realpathSync(this.root);
        const owners = this.lockOwners();
        this.held.clear();
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = db.prepare(`SELECT conversation_id, title, preview, workspace_uris, last_modified_time, parent_conversation_id
            FROM conversation_summaries`).all();
          for (const row of rows) {
            const uuid = String(row.conversation_id);
            const cwd = workspace(String(row.workspace_uris), allowed);
            if (!cwd || !UUID.test(uuid)) continue;
            const id = prefix + uuid;
            const pid = this.ownerPid(id, owners);
            if (pid) this.held.set(pid, this.held.has(pid) ? null : id);
            const fork = this.forks.get(uuid);
            const bases: NonNullable<AgySummary["bases"]> = [];
            let source = transcript(root, uuid);
            const seen = new Set([uuid]);
            let below = Infinity, cutoff = Infinity;
            for (let f = fork; f && !seen.has(f.source); f = this.forks.get(f.source)) {
              seen.add(f.source);
              below = Math.min(below, f.at);
              cutoff = Math.min(cutoff, f.cutoff);
              const inherited = transcript(root, f.source);
              if (!inherited) continue;
              bases.unshift({ path: inherited.file, below, cutoff });
              source ??= inherited;
            }
            if (!source) continue;
            const { file, size } = source;
            const parent = String(row.parent_conversation_id);
            if (UUID.test(parent) && size < 64 * 1024 && systemStub(file)) continue;
            const bounds = trajectory(root, uuid, this.byId.get(id));
            const title = userText(String(row.title || row.preview || "")).replace(/\s+/g, " ").trim().slice(0, 160);
            next.set(id, { id, cwd, path: file, stamp: source.stamp, ...bounds,
              parent: fork ? prefix + fork.source : UUID.test(parent) ? prefix + parent : null,
              bases: bases.length ? bases : undefined,
              name: title || `${fork ? "AGY 分支" : UUID.test(parent) ? "AGY 子任务" : "AGY"} · ${uuid.slice(0, 6)}`,
              mtime: Date.parse(String(row.last_modified_time).replace(" ", "T")) || 0 });
          }
        } finally { db.close(); }
      } catch {
        // A busy or upgraded AGY store must not interrupt pi's own index.
        log("AGY summary index unavailable");
        for (const [id, meta] of this.byId) if (!allowed.has(meta.cwd)) this.byId.delete(id);
        return;
      }
    }
    this.byId = next;
    this.aliases.clear();
    for (const a of aliases) {
      const src = a?.incarnation;
      if (a?.kind !== "antigravity" || typeof src?.address !== "string" || !src.pid || !src.created_ms || next.get(a.new)?.cwd !== a.cwd) continue;
      this.aliases.set(`${src.address.split("/").pop()}:${src.created_ms}:${src.pid}`, a.new);
    }
  }

  resolve(t: Terminal) {
    const label = t.labels?.["pi.item"];
    const option = /(?:^|\s)--conversation[=\s]+['"]?([\da-f-]{36})(?=['";\s]|$)/i;
    const args = t.foreground?.argv?.join(" ").match(option)?.[1] ?? t.argv?.join(" ").match(option)?.[1];
    const arg = args ? prefix + args : null;
    // A new fork terminal was opened with the parent's argv. Never route the parent there.
    const held = t.foreground?.pid ? this.held.get(t.foreground.pid) : undefined;
    if (t.labels?.["herdr-mobile.fork"]) {
      return held && held !== arg && this.byId.get(held)?.cwd === (t.foreground?.cwd ?? t.cwd) ? held : null;
    }
    if (arg && label && isAgy(label) && arg !== label) return null;
    const candidate = arg ?? (label && isAgy(label) ? label : this.aliases.get(`${t.address}:${t.created_ms}:${t.pid}`));
    // /fork and /resume change the lock, not the original launch arguments.
    if (held !== undefined && held !== candidate) {
      if (!held || !this.byId.has(held) || this.byId.get(held)?.cwd !== (t.foreground?.cwd ?? t.cwd)) return null;
      return held;
    }
    return candidate && this.byId.has(candidate) ? candidate : null;
  }

  private lockOwners() {
    const owners = new Map<string, number>();
    try {
      for (const row of fs.readFileSync(this.locksFile, "utf8").split("\n")) {
        const f = row.trim().split(/\s+/);
        if (f[1] === "FLOCK" && f[3] === "WRITE" && Number(f[4]) > 0) owners.set(f[5], Number(f[4]));
      }
    } catch { /* Refuse input when the lock table is unavailable. */ }
    return owners;
  }

  /** Re-read the lock immediately before every input, including after /fork. */
  ownerPid(id: string, owners = this.lockOwners()): number | null {
    const uuid = id.slice(prefix.length);
    if (!UUID.test(uuid)) return null;
    try {
      const lock = fs.lstatSync(path.join(this.root, "presence", `${uuid}.lock`), { bigint: true });
      if (!lock.isFile()) return null;
      const major = ((lock.dev >> 8n) & 0xfffn) | ((lock.dev >> 32n) & ~0xfffn);
      const minor = (lock.dev & 0xffn) | ((lock.dev >> 12n) & ~0xffn);
      const hex = (n: bigint) => n.toString(16).padStart(2, "0");
      return owners.get(`${hex(major)}:${hex(minor)}:${lock.ino}`) ?? null;
    } catch { return null; }
  }

  /** The conversation whose lock this process holds (after /fork), when there is exactly one besides `except`. */
  heldBy(pid: number, except: string): string | null {
    const owners = this.lockOwners();
    let names: string[];
    try { names = fs.readdirSync(path.join(this.root, "presence")); } catch { return null; }
    const found = names.map((n) => prefix + n.replace(/\.lock$/, "")).filter((id) => id !== except && this.ownerPid(id, owners) === pid);
    return found.length === 1 ? found[0] : null;
  }

  /** AGY 1.5.14 copies USER_INPUT (14) steps on a desktop fork, but logs only subsequent turns. */
  rewindOffset(id: string, prompts: Turn[]) {
    const uuid = id.slice(prefix.length);
    if (!UUID.test(uuid) || !prompts.length) return null;
    try {
      const file = path.join(fs.realpathSync(this.root), "conversations", `${uuid}.db`);
      if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) return null;
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const rows = db.prepare("SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx").all();
        const offset = rows.length - prompts.length;
        return offset >= 0 && prompts.every((p, i) => p.id === `s${rows[offset + i].idx}`) ? offset : null;
      } finally { db.close(); }
    } catch { return null; }
  }

  stepEnd(id: string) {
    const meta = this.byId.get(id);
    const bounds = trajectory(fs.realpathSync(this.root), id.slice(prefix.length), meta);
    // Search holds its own snapshot until rescan; never mutate it in place.
    if (meta && bounds.dbStamp && bounds.dbStamp !== meta.dbStamp) this.byId.set(id, { ...meta, ...bounds });
    return bounds.stepEnd;
  }

  stamp(id: string) {
    const meta = this.byId.get(id);
    try {
      const st = meta && fs.statSync(meta.path, { throwIfNoEntry: false });
      if (!st || !meta) return "";
      return `${st.ino}:${st.size}:${st.mtimeMs}:${this.stepEnd(id) ?? ""}`;
    } catch { return ""; }
  }

  page(id: string, before: string | null, limit: number, fullId?: string) {
    return this.withRows(id, (rows, fd, meta) => {
      const end = before ? Math.max(0, position(rows, before)) : rows.length;
      const start = Math.max(0, end - limit);
      const picked = fullId ? [rows[position(rows, fullId)]] : rows.slice(start, end);
      const entries: Entry[] = [];
      for (const ref of picked) {
        if (!ref) continue;
        const entry = readEntry(fd(ref), ref, Boolean(fullId));
        if (entry) entries.push(entry);
      }
      return { sessionId: id, cwd: meta.cwd, title: meta.name, parent: meta.parent, entries, hasMore: start > 0,
        leafId: rows.length ? `s${rows.at(-1)!.index}` : null };
    });
  }

  userImage(id: string, entryId: string, index: number) {
    const file = this.withRows(id, (rows, fd, meta) => {
      const ref = rows[position(rows, entryId)];
      if (ref?.type !== "USER_INPUT") return null;
      const uri = uploadedImages(readStep(fd(ref), ref))[index];
      if (!uri) return null;
      const log = meta.bases?.[ref.layer ?? 0]?.path ?? meta.path;
      const dir = path.resolve(path.dirname(log), "../..", ".user_uploaded");
      return uri === path.join(dir, path.basename(uri)) ? uri : null;
    });
    return file ? readRaster(file) : null;
  }

  // Confirmation polls need one result, not the other (potentially multi-MiB) tool outputs.
  recentResult(id: string, callId: string) {
    return this.withRows(id, (rows, fd) => {
      const ref = rows.slice(-8).find((r) => r.result?.id === callId);
      if (!ref) return null;
      const entry = readEntry(fd(ref), ref);
      return entry?.kind === "toolResult" ? entry : null;
    });
  }

  // Only the next unanswered call of the latest planner step can own a live dialog.
  pendingQuestion(id: string) {
    return this.withRows(id, (rows, fd) => {
      const last = rows.at(-1);
      if (!last) return null;
      let planner = last, index = 0;
      if (last.result) {
        const [step, call] = last.result.id.split(":");
        planner = rows[position(rows, step)];
        if (!planner?.calls?.includes("ask_question")) return null;
        const result = readEntry(fd(last), last);
        if (result?.kind !== "toolResult") return null;
        index = Number(call) + (result.pending ? 0 : 1);
      }
      if (planner.calls?.[index] !== "ask_question") return null;
      const entry = readEntry(fd(planner), planner, true);
      if (entry?.kind !== "assistant" || entry.stopReason !== "toolUse") return null;
      const block = entry.blocks.filter((b) => b.type === "toolCall")[index];
      if (!block?.questions) return null;
      return { id: block.id, ts: entry.ts, questions: block.questions };
    });
  }

  turns(id: string): Turn[] | null {
    return this.withRows(id, (rows, fd) => rows.filter((r) => r.type === "USER_INPUT").slice(-MAX_TURNS).map((ref) => {
      const head = readHead(fd(ref), ref.start, ref.length);
      const text = userText("row" in head ? String(head.row?.content ?? "") : leadingString(head.raw, "content"));
      const ts = "row" in head ? String(head.row?.created_at ?? "") : leadingString(head.raw, "created_at");
      return { id: `s${ref.index}`, ts, text: preview(text) };
    }));
  }

  // A fork reads its source below the fork point, then its own log, which wins on the same step.
  private withRows<T>(id: string, fn: (rows: Ref[], fd: (r: Ref) => number, meta: AgySummary) => T): T | null {
    const meta = this.byId.get(id);
    if (!meta) return null;
    const layers = [...(meta.bases ?? [])];
    if (meta.path !== layers.at(-1)?.path) layers.push({ path: meta.path, cutoff: Infinity, below: Infinity });
    const fds: number[] = [];
    try {
      try {
        for (const l of layers) {
          if (fs.realpathSync(l.path) !== l.path) return null;
          fds.push(fs.openSync(l.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW));
        }
      } catch { return null; }
      const sources = layers.map((l, i) => {
        const key = `${l.path}\0${l.cutoff}`;
        const reader = this.readers.get(key) ?? new Transcript(l.cutoff);
        this.readers.delete(key);
        this.readers.set(key, reader);
        if (this.readers.size > 8) this.readers.delete(this.readers.keys().next().value!);
        reader.update(fds[i]);
        return reader.rows;
      });
      let rows = sources[0];
      let end = this.stepEnd(id) ?? Infinity;
      if (sources.length === 1) {
        end = Math.min(end, layers[0].below);
      } else {
        // Pair on private copies: a child override must not change its parent's tool IDs.
        const merged = new Map<number, Ref>();
        sources.forEach((refs, layer) => {
          for (const ref of refs) if (ref.index < layers[layer].below) merged.set(ref.index, { ...ref, layer });
        });
        rows = [...merged.values()].sort((a, b) => a.index - b.index);
        pairResults(rows);
      }
      if (rows.length && rows.at(-1)!.index >= end) rows = rows.slice(0, lowerBound(rows, end));
      return fn(rows, (r) => fds[r.layer ?? 0], meta);
    } finally {
      for (const fd of fds) fs.closeSync(fd);
    }
  }
}
