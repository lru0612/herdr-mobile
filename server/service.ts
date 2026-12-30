// The herdr-mobile service: wires herdr-core, bridges, the session index,
// org.json, the event hub and push together. HTTP routes live in api.ts.

import fs from "node:fs";
import path from "node:path";
import { normalize as normalizeOrg, type Org } from "../org-core/org.js";
import { HerdrState, type Terminal } from "./herdr.ts";
import { BridgeServer, type BridgeConn } from "./bridges.ts";
import { Hub } from "./hub.ts";
import { LiveState } from "./live-state.ts";
import { AgyIndex, agyEditor, agyQueue, isAgy, menuMatches, rewindClearCount, rewindMenu, rewindOpen } from "./agy.ts";
import { currentAgyModel, forkOffer, listAgyModels, modelCompletion, modelConfirmed, modelPrompt } from "./agy-models.ts";
import { planAnswer, questionMenu } from "./agy-questions.ts";
import { ContentSearch } from "./content-search.ts";
import { SessionIndex, type SessionMeta } from "./session-index.ts";
import { HistoryCache, type SessionFile, normalizeEntry, type Entry, type Turn } from "./history.ts";
import { buildTree, liveSessions, sessionTitle, type LiveInfo, type ProjectListItem, type Status } from "./tree.ts";
import os from "node:os";
import crypto from "node:crypto";
import { Auth } from "./auth.ts";
import { Dedupe } from "./dedupe.ts";
import { MobileQueue } from "./mobile-queue.ts";
import { TerminalStream, type TermSink } from "./terminal-stream.ts";
import { markdownImage, photoBytes, type Photo } from "./images.ts";
import { replyFile } from "./reply-files.ts";
import { HttpError } from "./http.ts";
import { ORG_DOC, applyOrgOp, getOrg, type OrgDoc } from "./org-store.ts";
import { Push } from "./push.ts";
import { log } from "./log.ts";

export interface ServiceConfig {
  stateDir: string;
  agentDir: string;
  sessionsDir: string;
  bridgeSock: string;
  hcBin: string;
  agyDir?: string;
}

const RESCAN_MS = 10_000;
const TAIL_POLL_MS = 700;
const PUSH_QUIET_MS = 15_000;
const terminalRefused = (err: any) => ["not_found", "finished", "blocked", "status_mismatch", "unavailable"].includes(err?.kind);

export class Service {
  cfg: ServiceConfig;
  herdr: HerdrState;
  bridges: BridgeServer;
  hub = new Hub();
  live: LiveState;
  index: SessionIndex;
  search = new ContentSearch();
  agy?: AgyIndex;
  history = new HistoryCache(12);
  auth: Auth;
  push: Push;
  dedupe: Dedupe;
  queue: MobileQueue;
  termStreams = new Set<TerminalStream>();
  /** Hosts that bypass the proxy in pi's environment, as the desktop sets them (projects.json noProxy). */
  noProxy: string[] = (process.env.HERDR_MOBILE_NO_PROXY ?? "").split(",").map((h) => h.trim()).filter((h) => /^[A-Za-z0-9.-]+$/.test(h));

  org: Org = normalizeOrg({});
  projects: ProjectListItem[] = [];
  orgStamp = "";
  /** pi.org once the desktop has switched to it (M3); until then org.json is the source and editing is off. */
  orgDoc: OrgDoc | null = null;
  private orgFile = { org: normalizeOrg({}), projects: [] as ProjectListItem[] };
  sessionsByProject = new Map<string, SessionMeta[]>();

  treeSig = "";
  treeRev = 0;
  liveSig = "";
  private navigating = new Set<string>();
  private starting = new Set<string>();
  private openingShells = new Map<string, Promise<{ address: string }>>();
  private liveTimer: NodeJS.Timeout | null = null;
  private treeTimer: NodeJS.Timeout | null = null;
  private timers: NodeJS.Timeout[] = [];
  private scanning?: Promise<void>;
  private scanAgain = false;
  private stopped = false;

  focus = new Map<string, number>(); // sessionId → number of streams watching it
  tails = new Map<string, { file: SessionFile | null; count: number; gen: number; leaf: string | null; timer: NodeJS.Timeout; agyStamp?: string; initializing?: boolean; missed?: boolean }>();
  lastStatus = new Map<string, Status | null>(); // terminal address → status seen last
  lastPush = new Map<string, number>();

  constructor(cfg: ServiceConfig) {
    this.cfg = cfg;
    this.herdr = new HerdrState(cfg.hcBin, ["herdr-app", ORG_DOC]);
    this.bridges = new BridgeServer(cfg.bridgeSock);
    this.live = new LiveState(this.hub);
    this.index = new SessionIndex({ sessionsDir: cfg.sessionsDir, trashDir: path.join(cfg.agentDir, "herdr-trash"), cacheFile: path.join(cfg.stateDir, "index-cache.json") });
    if (cfg.agyDir) this.agy = new AgyIndex(cfg.agyDir, cfg.agentDir, path.join(cfg.stateDir, "agy-forks.json"));
    this.auth = new Auth(cfg.stateDir);
    this.push = new Push(cfg.stateDir);
    this.dedupe = new Dedupe(cfg.stateDir);
    this.queue = new MobileQueue(cfg.stateDir, this.hub, this.bridges, this.live);

    this.herdr.on("terminals", (address: string | null) => {
      this.onTerminals(address);
      this.onTerminalSize(address);
      this.scheduleLive();
    });
    this.herdr.on("doc", (name: string) => {
      if (name === ORG_DOC) void this.loadOrgDoc();
      else this.scheduleTree(200);
    });
    this.herdr.rpc.on("up", () => void this.loadOrgDoc());
    this.bridges.on("hello", (c: BridgeConn) => this.onBridgeHello(c));
    this.bridges.on("event", (c: BridgeConn, msg: any) => this.onBridgeEvent(c, msg));
    this.bridges.on("close", (c: BridgeConn) => {
      this.queue.pause(c);
      if (c.hello?.sessionId && !this.bridges.bySession(c.hello.sessionId)) this.live.closed(c.hello.sessionId);
      this.scheduleLive();
    });
    this.live.onPersisted = (sid) => this.checkTail(sid);
    this.live.onChange = (sid, what) => {
      this.scheduleLive(0);
      if (what === "prompt") {
        const s = this.live.sessions.get(sid);
        if (s?.prompt) this.notify(sid, "blocked", s.prompt.title ? `需要在终端里回答：${s.prompt.title}` : "需要在终端里回答");
      }
    };
  }

  async start(): Promise<void> {
    await this.bridges.start();
    await this.loadOrg();
    this.herdr.start();
    void this.rescan();
    this.timers.push(setInterval(() => {
      if (!this.orgShared) void this.loadOrg().then((changed) => { if (changed) void this.rescan(); });
    }, 3000));
    this.timers.push(setInterval(() => { if (!this.scanning) void this.rescan(); }, RESCAN_MS));
    for (const t of this.timers) t.unref();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    for (const t of this.tails.values()) clearInterval(t.timer);
    for (const t of this.termStreams) t.close();
    this.bridges.stop();
    this.herdr.close();
    void this.index.save();
  }

  // ---------------------------------------------------------------- org + index

  /** Re-read org.json when it changed. Returns true when it did. */
  async loadOrg(): Promise<boolean> {
    const file = path.join(this.cfg.stateDir, "org.json");
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      return false;
    }
    const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (stamp === this.orgStamp) return false;
    try {
      const raw = JSON.parse(await fs.promises.readFile(file, "utf8"));
      this.orgFile = { org: normalizeOrg(raw?.org), projects: projectList(raw?.projects) };
      this.orgStamp = stamp;
      this.pickOrg();
      return true;
    } catch (e) {
      log("org.json unreadable:", String((e as Error).message));
      return false;
    }
  }

  /** Phone edits are allowed whenever there is organization data to start from (org.json is enough). */
  get orgEditable(): boolean {
    return Boolean(this.orgDoc?.value) || this.orgFile.projects.length > 0;
  }

  private pickOrg(): void {
    const v = this.orgDoc?.value;
    if (v) {
      this.org = normalizeOrg(v.org);
      this.projects = projectList(v.projects);
    } else {
      this.org = this.orgFile.org;
      this.projects = this.orgFile.projects;
    }
  }

  private sameProjects(previous: ProjectListItem[]) {
    return this.projects.length === previous.length && this.projects.every((p, i) => p.path === previous[i].path && p.key === previous[i].key);
  }

  async loadOrgDoc(): Promise<void> {
    try {
      const doc = await getOrg((m, p) => this.herdr.call(m, p), ORG_DOC);
      if (doc.version === this.orgDoc?.version && Boolean(doc.value) === Boolean(this.orgDoc?.value)) return;
      const previous = this.projects;
      this.orgDoc = doc;
      this.pickOrg();
      this.scheduleTree(0);
      if (!this.orgShared || !this.sameProjects(previous)) void this.rescan();
      else if (!this.scanning) void this.adoptForks();
    } catch (e) {
      log(`doc.get ${ORG_DOC} failed:`, String((e as Error).message));
    }
  }

  /** Apply an organization operation (phone edits, fork adoption). Seeds pi.org from org.json the first time. */
  async orgOp(op: unknown): Promise<{ ok: true; version: number }> {
    if (!this.orgEditable) throw new HttpError(409, "ORG_READONLY", "还没有可同步的项目，暂时不能在手机上整理");
    const { doc, error } = await applyOrgOp((m, p) => this.herdr.call(m, p), op, path.join(this.cfg.stateDir, "org.json"), ORG_DOC);
    this.orgDoc = doc;
    this.pickOrg();
    this.scheduleTree(0);
    if (error) throw new HttpError(409, "ORG_STALE", error);
    return { ok: true, version: doc.version };
  }

  /** True once pi.org itself holds the organization, so the desktop and phone share one copy. */
  get orgShared(): boolean {
    return Boolean(this.orgDoc?.value);
  }

  /** Use the mixed pi/AGY list as the baseline if the source has no saved rank yet. */
  private async placeMobileFork(cwd: string, sid: string, parentId: string) {
    if (!this.orgEditable) return;
    try {
      const project = this.tree().projects.find((p) => p.path === cwd);
      if (!project) return;
      const baseline = project.sessions.map((s) => s.id).filter((id) => !id.startsWith("terminal:"));
      await this.orgOp({ type: "adoptFork", key: project.key, sid, parentId, baseline, after: false });
    } catch (e) {
      // The fork already exists. Never ask the phone to retry creating it.
      log(`mobile fork placement ${sid} skipped:`, String((e as Error).message));
    }
  }

  private adopting = false;
  /** Background discovery retains the desktop order for forks made outside the phone. */
  private async adoptForks(): Promise<void> {
    if (!this.orgShared || this.adopting) return;
    this.adopting = true;
    try {
      for (const p of this.projects) {
        const sessions = this.sessionsByProject.get(p.key) ?? [];
        const ids = new Set(sessions.map((x) => x.id));
        const adopted = new Set(this.org.projects[p.key]?.adopted ?? []);
        for (const s of sessions) {
          if (!s.parent || s.parent === s.id || adopted.has(s.id) || !ids.has(s.parent) || this.navigating.has(s.parent)) continue;
          try {
            await this.orgOp({ type: "adoptFork", key: p.key, sid: s.id, parentId: s.parent, baseline: sessions.map((x) => x.id) });
            log(`adopted fork ${s.id} after ${s.parent}`);
          } catch (e) {
            log(`fork adoption ${s.id} skipped:`, String((e as Error).message));
          }
        }
      }
    } finally {
      this.adopting = false;
    }
  }

  private searchSources() {
    return [...this.projects.flatMap((p) => this.sessionsByProject.get(p.key) ?? []), ...(this.agy?.byId.values() ?? [])];
  }

  // Never queue periodic scans behind a slow mount. Coalesce explicit refreshes into one follow-up.
  rescan(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.scanning) {
      this.scanAgain = true;
      return this.scanning;
    }
    this.scanning = this.scanProjects().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  private async scanProjects() {
    do {
      this.scanAgain = false;
      const projects = this.projects;
      const previous = this.sessionsByProject;
      try {
        await this.refreshAgy();
        const next = new Map<string, SessionMeta[]>();
        for (const p of projects) {
          if (this.stopped) return;
          next.set(p.key, await this.index.scanProject(p.path));
        }
        if (this.stopped) return;
        // A targeted fork scan or a project change may have won while the filesystem was slow.
        if (!this.sameProjects(projects) || previous !== this.sessionsByProject) { this.scanAgain = true; continue; }
        this.sessionsByProject = next;
        this.index.byId.clear();
        for (const sessions of next.values()) for (const s of sessions) this.index.byId.set(s.id, s);
        this.search.refresh(this.searchSources());
        this.scheduleTree(0);
        void this.adoptForks();
        await this.index.save();
      } catch (e) {
        log("rescan failed:", String((e as Error).message));
      }
    } while (this.scanAgain && !this.stopped);
  }

  private async refreshAgy() {
    if (!this.agy) return;
    await this.agy.scan(this.projects.map((p) => p.path));
    if (this.stopped) return;
    this.scheduleLive();
    this.search.refresh(this.searchSources());
  }

  // ---------------------------------------------------------------- live + tree

  bridgeViews() {
    return [...this.bridges.conns.values()].flatMap(({ hello }) => hello ? [hello] : []);
  }

  liveInfos() {
    return liveSessions(this.herdr.terminals.values(), this.herdr.herdrApp.value, this.bridgeViews(), (sid) => (sid && this.live.sessions.get(sid)?.prompt ? "blocked" : null), this.agy);
  }

  // Project bridge activity only for phone snapshots, not terminal controls or push transitions.
  private phoneLive() {
    const live = this.liveInfos();
    for (const item of live.all) {
      if (!item.bridge || !item.sessionId || item.status === "blocked" || item.status === "error") continue;
      const s = this.live.sessions.get(item.sessionId);
      if (s?.terminal !== item.address) continue;
      if (s.running) {
        item.status = "working";
        item.completedAt = undefined;
      } else if (s.completedAt && (item.status === "idle" || item.status === "done")) {
        item.status = "done";
        item.completedAt = s.completedAt;
      }
    }
    return live;
  }

  tree() {
    const live = this.phoneLive();
    const t = buildTree({ projects: this.projects, org: this.org, index: this.sessionsByProject, agy: this.agy?.byId, live, herdrApp: this.herdr.herdrApp.value });
    return { rev: this.treeRev, ...t, live: live.all, orgEditable: this.orgEditable };
  }

  /** Structure without live fields and mtimes: changes here mean the phone should refetch. */
  private signature(t: ReturnType<Service["tree"]>): string {
    return JSON.stringify({
      p: t.projects.map((p) => [p.key, p.name, p.expanded, p.spaceId, p.folders, p.sessions.map((s) => [s.id, s.title, s.folderId, s.archived, s.pinned, s.parent])]),
      pins: t.pins,
      e: t.orgEditable,
      sp: t.spaces.map((s) => [s.id, s.name, s.tabs.map((tab) => [tab.id, tab.name, tab.panes.map((p) => [p.id, p.terminal])])]),
    });
  }

  scheduleTree(ms: number): void {
    if (this.treeTimer) return;
    this.treeTimer = setTimeout(() => {
      this.treeTimer = null;
      try {
        const sig = this.signature(this.tree());
        if (sig !== this.treeSig) {
          this.treeSig = sig;
          this.treeRev++;
          this.hub.publish("tree", { rev: this.treeRev });
        }
      } catch (e) {
        log("tree build failed:", String((e as Error).stack ?? e));
      }
    }, ms);
    this.treeTimer.unref();
  }

  scheduleLive(delay = 250): void {
    if (this.liveTimer && delay) return;
    if (this.liveTimer) clearTimeout(this.liveTimer);
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null;
      const all = this.phoneLive().all;
      const sig = JSON.stringify(all);
      if (sig !== this.liveSig) {
        this.liveSig = sig;
        this.hub.publish("live", { items: all });
      }
      this.scheduleTree(0); // a new terminal or session can change the structure
    }, delay);
    this.liveTimer.unref();
  }

  // ---------------------------------------------------------------- terminals → push

  private onTerminals(address: string | null): void {
    const live = this.liveInfos();
    for (const info of live.all) {
      if (address && info.address !== address) continue;
      const prev = this.lastStatus.get(info.address);
      this.lastStatus.set(info.address, info.status);
      if (prev === undefined || prev === info.status) continue;
      if (prev === "working" && info.status === "done") this.notify(info.sessionId, "done", "已完成", info);
      else if (info.status === "error" && prev !== "error") this.notify(info.sessionId, "error", "出错了", info);
      else if (info.status === "blocked" && prev !== "blocked") this.notify(info.sessionId, "blocked", "需要处理", info);
    }
    if (!address) for (const a of [...this.lastStatus.keys()]) if (!this.herdr.terminals.has(a)) this.lastStatus.delete(a);
  }

  titleOf(sessionId: string | null, info?: LiveInfo): string {
    if (sessionId) {
      const meta = this.index.byId.get(sessionId) ?? this.agy?.byId.get(sessionId);
      if (meta) return sessionTitle(meta);
    }
    return info?.title || info?.app || "会话";
  }

  notify(sessionId: string | null, kind: string, body: string, info?: LiveInfo): void {
    const key = `${sessionId ?? info?.address}:${kind}`;
    const now = Date.now();
    if (now - (this.lastPush.get(key) ?? 0) < PUSH_QUIET_MS) return;
    this.lastPush.set(key, now);
    const address = info?.address ?? (sessionId ? this.liveInfos().sessions.get(sessionId)?.address : undefined);
    const url = sessionId ? `#/s/${encodeURIComponent(sessionId)}` : `#/t/${encodeURIComponent(address ?? "")}`;
    const payload = { title: this.titleOf(sessionId, info), body, url, tag: `${kind}-${sessionId ?? address ?? ""}`.slice(0, 32) };
    this.hub.publish("notify", { ...payload, kind, sessionId, address: address ?? null });
    void this.push.send(payload).catch(() => {});
  }

  // ---------------------------------------------------------------- bridges

  private onBridgeHello(c: BridgeConn): void {
    const h = c.hello!;
    log(`bridge hello: terminal ${h.terminal} session ${h.sessionId} pi ${h.piVersion}`);
    if (h.sessionId) {
      this.starting.delete(h.sessionId);
      this.live.hello(h.sessionId, h.terminal, h.model, h.thinkingLevel, h.idle);
    }
    this.scheduleLive(0);
  }

  private onBridgeEvent(c: BridgeConn, msg: any): void {
    const sid = c.hello?.sessionId;
    if (!sid) return;
    const wasRunning = this.live.sessions.get(sid)?.running;
    this.live.event(sid, msg);
    if (msg.type !== "agent_settled" || wasRunning) this.queue.event(c, msg);
    if (msg.type === "session_info_changed") setTimeout(() => this.rescan(), 300).unref();
  }

  // ---------------------------------------------------------------- history + tails

  sessionFile(sessionId: string): string | null {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) return null;
    if (this.starting.has(sessionId)) return null;
    const bridged = this.bridges.bySession(sessionId)?.hello?.sessionFile;
    // A fresh pi knows the future filename before it persists the first message.
    if (bridged?.startsWith(this.cfg.sessionsDir + path.sep)) return fs.existsSync(bridged) ? bridged : null;
    return this.index.locate(sessionId);
  }

  /** HTTP and SSE can open the same large transcript at once. Share the cold scan. */
  async prepareHistory(sid: string) {
    if (isAgy(sid) || this.starting.has(sid)) return;
    const file = this.bridges.bySession(sid)?.hello?.sessionFile ?? this.index.byId.get(sid)?.path;
    if (!file?.startsWith(this.cfg.sessionsDir + path.sep) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sid)) return;
    try { await this.history.prime(file); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  page(sessionId: string, before: string | null, limit: number) {
    if (isAgy(sessionId)) return this.agy?.page(sessionId, before, limit) ?? null;
    const file = this.sessionFile(sessionId);
    if (!file) {
      // a just-started session has no file until its first message
      if (this.starting.has(sessionId) || this.bridges.bySession(sessionId) || this.liveInfos().sessions.has(sessionId)) return { sessionId, title: null, cwd: null, parent: null, entries: [], hasMore: false, leafId: null };
      return null;
    }
    const sf = this.history.get(file);
    const meta = this.index.byId.get(sessionId);
    const title = meta ? sessionTitle(meta) : (this.bridges.bySession(sessionId)?.hello?.sessionName ?? null);
    return { sessionId, title, cwd: sf.header?.cwd ?? null, parent: meta?.parent ?? null, ...sf.page(before, limit) };
  }

  // Fetch photos only when their message is visible, never through the history page or SSE buffer.
  userImage(sessionId: string, entryId: string, index: number) {
    if (isAgy(sessionId)) return this.agy?.userImage(sessionId, entryId, index) ?? null;
    const file = this.sessionFile(sessionId);
    if (!file) return null;
    const sf = this.history.get(file);
    const ref = sf.byId.get(entryId);
    if (ref?.role !== "user") return null;
    const message = sf.read([ref])[0]?.message;
    if (message?.role !== "user" || !Array.isArray(message.content)) return null;
    const image = message.content.filter((b: any) => b?.type === "image")[index];
    const bytes = photoBytes(image);
    return bytes ? { bytes, mimeType: image.mimeType } : null;
  }

  replyAsset(sessionId: string, entryId: string, block: number, offset: number, kind: "image" | "file") {
    const agy = isAgy(sessionId);
    const meta = agy ? this.agy?.byId.get(sessionId) : this.index.byId.get(sessionId);
    if (!meta || !this.projects.some(p => p.path === meta.cwd)) throw new HttpError(404, "NO_SESSION", "会话不在当前目录中");
    if (!agy) {
      if (this.sessionFile(sessionId) !== meta.path) throw new HttpError(404, "STALE_SESSION", "会话文件已变化，请刷新");
      const sf = this.history.get(meta.path);
      if (sf.header?.cwd !== meta.cwd) throw new HttpError(404, "STALE_SESSION", "会话工作目录已变化，请刷新");
      if (!sf.branch().some((ref) => ref.id === entryId && ref.role === "assistant")) {
        throw new HttpError(404, "NO_ENTRY", "这条回复不在当前分支上，无法预览");
      }
    }
    const entry = this.entryFull(sessionId, entryId);
    const b = entry?.kind === "assistant" && entry.blocks[block];
    if (!b || b.type !== "text") throw new HttpError(404, "NO_BLOCK", "找不到对应的回复内容，无法预览");
    return kind === "image" ? markdownImage(meta.cwd, b.text, offset) : replyFile(meta.cwd, b.text, offset);
  }

  entryFull(sessionId: string, entryId: string): Entry | null {
    if (isAgy(sessionId)) return this.agy?.page(sessionId, null, 1, entryId)?.entries[0] ?? null;
    const file = this.sessionFile(sessionId);
    if (!file) return null;
    const sf = this.history.get(file);
    const ref = sf.byId.get(entryId);
    if (!ref) return null;
    return normalizeEntry(sf.read([ref])[0], true);
  }

  setFocus(added: string[], removed: string[]): void {
    for (const sid of removed) {
      const n = (this.focus.get(sid) ?? 1) - 1;
      if (n <= 0) {
        this.focus.delete(sid);
        const t = this.tails.get(sid);
        if (t) {
          clearInterval(t.timer);
          this.tails.delete(sid);
        }
      } else this.focus.set(sid, n);
    }
    for (const sid of added) {
      this.focus.set(sid, (this.focus.get(sid) ?? 0) + 1);
      if (!this.tails.has(sid)) this.startTail(sid);
    }
  }

  private startTail(sid: string): void {
    if (isAgy(sid)) {
      const agy = this.agy;
      if (!agy?.byId.has(sid)) return;
      const agyStamp = agy.stamp(sid);
      const timer = setInterval(() => this.checkTail(sid), 1500);
      timer.unref();
      this.tails.set(sid, { file: null, count: 0, gen: 0, leaf: null, timer, agyStamp });
      return;
    }
    const timer = setInterval(() => {
      if (!tail.initializing) this.checkTail(sid);
      else if (!loading) void initialize();
    }, TAIL_POLL_MS);
    timer.unref();
    const tail = { file: null as SessionFile | null, count: 0, gen: 0, leaf: null as string | null, timer, initializing: true, missed: false };
    this.tails.set(sid, tail);
    let loading = false;
    const initialize = async () => {
      loading = true;
      try {
        await this.prepareHistory(sid);
        if (this.stopped || this.tails.get(sid) !== tail) return;
        const file = this.sessionFile(sid);
        if (file) {
          const sf = this.history.get(file);
          Object.assign(tail, { file: sf, count: sf.lines.length, gen: sf.generation, leaf: sf.leafId });
        }
        tail.initializing = false;
        if (tail.missed) this.hub.publish("session.reload", { sessionId: sid, reason: "catchup" }, sid);
      } catch { /* A transient read failure retries on the next poll. */ }
      finally { loading = false; }
    };
    void initialize();
  }

  /** Publish entries appended since the last check (only for sessions someone is watching). */
  checkTail(sid: string): void {
    const t = this.tails.get(sid);
    if (!t) return;
    if (t.initializing) { t.missed = true; return; }
    if (t.agyStamp !== undefined) {
      const stamp = this.agy?.stamp(sid) ?? "";
      if (stamp !== t.agyStamp) {
        t.agyStamp = stamp;
        this.hub.publish("session.reload", { sessionId: sid, reason: "agy" }, sid);
      }
      return;
    }
    if (!t.file) {
      // the file appears with the first message; everything in it is new
      const file = this.sessionFile(sid);
      if (!file) return;
      t.file = this.history.get(file);
      t.gen = t.file.generation;
    }
    try {
      t.file.update();
    } catch {
      return;
    }
    if (t.file.generation !== t.gen) {
      t.gen = t.file.generation;
      t.count = t.file.lines.length;
      t.leaf = t.file.leafId;
      this.hub.publish("session.reload", { sessionId: sid, reason: "rewritten" }, sid);
      return;
    }
    if (t.file.lines.length === t.count) return;
    const added = t.file.lines.slice(t.count);
    t.count = t.file.lines.length;
    if (added[0].parentId !== t.leaf) {
      // the leaf moved to another branch (/tree, fork in place): start over
      t.leaf = t.file.leafId;
      this.hub.publish("session.reload", { sessionId: sid, reason: "branch" }, sid);
      return;
    }
    t.leaf = t.file.leafId;
    const entries = t.file
      .read(added.filter((r) => r.visible))
      .map((row) => normalizeEntry(row))
      .filter((e): e is Entry => e !== null);
    // Hidden entries (e.g. /name) also advance the optimistic branch cursor.
    this.hub.publish("entries", { sessionId: sid, entries, leafId: t.leaf }, sid);
  }

  // ---------------------------------------------------------------- M2: actions

  private checkIdlePi(sessionId: string, conn: BridgeConn) {
    const h = conn.hello!;
    const live = this.live.sessions.get(sessionId);
    const t = this.herdr.terminals.get(h.terminal);
    if (!t || (t.state && t.state !== "live") || (t.foreground?.pid && t.foreground.pid !== h.pid)) {
      throw new HttpError(409, "STALE", "pi 已不在终端前台，请先核对会话");
    }
    if (live?.running || live?.prompt || this.queue.view(sessionId).length) {
      throw new HttpError(409, "BUSY", "请等会话空闲且队列清空后再操作");
    }
    if ([...this.bridges.conns.values()].some((c) => c !== conn && c.hello?.sessionId === sessionId) ||
        this.liveInfos().all.some((i) => i.sessionId === sessionId && i.address !== h.terminal)) {
      throw new HttpError(409, "AMBIGUOUS", "多个终端打开了这个会话，请先确认目标");
    }
    return t;
  }

  async branch(sessionId: string, entryId: string, leafId: string, action: "fork" | "rewind", previous: boolean) {
    const conn = this.bridges.bySession(sessionId);
    const h = conn?.hello;
    if (this.navigating.has(sessionId)) throw new HttpError(409, "BUSY", "正在处理另一个会话操作");
    if (isAgy(sessionId)) return this.agyBranch(sessionId, entryId, leafId, action, previous);
    if (!conn || !h?.branchActions) throw new HttpError(409, "NO_BRANCH", "请先在电脑端空闲的 pi 终端执行 /reload，再刷新手机页面");
    this.checkIdlePi(sessionId, conn);
    const project = this.projects.find((p) => p.path === h.cwd);
    if (!project || !h.sessionFile?.startsWith(this.cfg.sessionsDir + path.sep)) throw new HttpError(409, "NO_PROJECT", "当前会话不在已同步项目中");
    if (action === "fork" && !this.herdr.herdrApp.value?.spaces?.some((s: any) => s.folder === project.path)) {
      throw new HttpError(409, "NO_SPACE", "请先在桌面打开项目空间");
    }
    this.navigating.add(sessionId);
    try {
      const ack = await this.bridges.command(conn, action, { sessionId, leafId, entryId, previous }, 30_000).catch((err) => {
        throw new HttpError(409, "BRANCH_REFUSED", /timed out/.test(err.message) ? "操作结果未确认，请先检查会话" : err.message);
      });
      if (action === "rewind") {
        this.checkTail(sessionId);
        void this.rescan();
        return { ok: true, draft: ack.result?.draft ?? "" };
      }
      const child = ack.result?.sessionId;
      if (typeof child !== "string" || child === sessionId || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(child)) {
        throw new HttpError(502, "BAD_BRANCH", "分支 ID 无效，未启动终端");
      }
      const sessions = await this.index.scanProject(project.path);
      if (!this.projects.some((p) => p.key === project.key && p.path === project.path)) throw new HttpError(409, "STALE", "项目已变化，请刷新列表");
      this.sessionsByProject = new Map(this.sessionsByProject).set(project.key, sessions);
      for (const s of sessions) this.index.byId.set(s.id, s);
      this.search.refresh(this.searchSources());
      const branch = sessions.find((s) => s.id === child);
      if (branch?.parent !== sessionId) throw new HttpError(409, "BAD_BRANCH", "无法核对新分支，请刷新列表");
      await this.placeMobileFork(project.path, child, sessionId);
      this.scheduleTree(0);
      return { ...(await this.launch(project.path, child, false)), draft: ack.result?.draft ?? "" };
    } finally {
      this.navigating.delete(sessionId);
    }
  }

  /** User prompts on the current branch, for the overview and AGY's picker. */
  turns(sessionId: string): Turn[] | null {
    if (isAgy(sessionId)) return this.agy?.turns(sessionId) ?? null;
    const file = this.sessionFile(sessionId);
    if (file) return this.history.get(file).turns();
    return this.page(sessionId, null, 1) ? [] : null;
  }

  private async screen(address: string) {
    return String((await this.herdr.call("terminal.read", { terminal: address }, 5_000))?.text ?? "");
  }

  private async waitScreen<T>(address: string, test: (screen: string) => T | null | undefined, ms: number): Promise<T | null> {
    for (const end = Date.now() + ms; ;) {
      const found = test(await this.screen(address));
      if (found) return found;
      if (Date.now() > end) return null;
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  private keys(address: string, keys: string[]) {
    return this.herdr.call("terminal.keys", { terminal: address, keys }, 20_000);
  }

  // terminal.send waits ~5 s for a turn that a slash command never starts; typing returns at once.
  private command(address: string, text: "/rewind" | "/fork") {
    return this.keys(address, [...text, "enter"]);
  }

  private async agyOwner(address: string, sessionId: string, pid?: number) {
    const t = await this.herdr.call("terminal.get", { terminal: address });
    const state = t?.status?.state;
    if (t?.address !== address || t?.state !== "live" || !["agy", "antigravity"].includes(t.status?.app) ||
        !["idle", "done"].includes(state) || !t.foreground?.pid || (pid && pid !== t.foreground.pid) || this.agy?.ownerPid(sessionId) !== t.foreground.pid) {
      throw new HttpError(409, "AGY_BUSY", "请等 AGY 空闲，并确认终端仍在这个会话");
    }
    return t.foreground.pid as number;
  }

  // Only the terminal receiving /rewind needs a blank editor. The source may have a draft.
  private async agyIdle(address: string, sessionId: string, expectedPid?: number) {
    const pid = await this.agyOwner(address, sessionId, expectedPid);
    const screen = await this.screen(address);
    const editor = agyEditor(screen);
    if (rewindOpen(screen) || !modelPrompt(screen)) {
      throw new HttpError(409, "AGY_INPUT", editor === null ? "没认出 AGY 的输入框，请查看终端后重试" : "AGY 输入框有文字或菜单未关，请先在终端处理");
    }
    return pid;
  }

  /** Pick prompt `target` in AGY's /rewind list after checking the rows on screen, then empty its input box. */
  private async agyRewind(address: string, id: string, prompts: Turn[], target: number, expectedPid?: number) {
    const agy = this.agy!;
    const offset = agy.rewindOffset(id, prompts);
    if (offset == null) throw new HttpError(409, "AGY_MISMATCH", "AGY 的提问步骤和手机记录对不上，请刷新后再试");
    const texts = prompts.map((p) => p.text);
    const pid = await this.agyIdle(address, id, expectedPid);
    const press = async (keys: string[]) => {
      await this.agyOwner(address, id, pid);
      await this.keys(address, keys);
    };
    await this.command(address, "/rewind");
    try {
      const initial = await this.waitScreen(address, rewindMenu, 4000);
      if (!initial) {
        if (rewindOpen(await this.screen(address))) throw new HttpError(409, "AGY_MISMATCH", "没认出 AGY 的回退列表，没有回退");
        throw new HttpError(504, "AGY_REWIND", "AGY 没有打开回退列表，请查看终端");
      }
      if (!menuMatches(initial, texts, prompts.length, offset)) {
        throw new HttpError(409, "AGY_MISMATCH", "AGY 的回退列表和手机记录对不上，已取消");
      }
      await press(Array(prompts.length - target).fill("up"));
      const menu = await this.waitScreen(address, (s) => {
        const m = rewindMenu(s);
        return m?.selected === offset + target ? m : null;
      }, 3000);
      await this.agyOwner(address, id, pid);
      if (!menu || !menuMatches(menu, texts, target, offset) || JSON.stringify(rewindMenu(await this.screen(address))) !== JSON.stringify(menu) ||
          agy.rewindOffset(id, prompts) !== offset || agy.ownerPid(id) !== pid) {
        throw new HttpError(409, "AGY_MISMATCH", "AGY 的回退位置和手机记录对不上，已取消");
      }
    } catch (err) {
      // Only dismiss a picker we opened, and only before committing the selection.
      if (rewindOpen(await this.screen(address))) await press(["esc"]);
      throw err;
    }
    await this.keys(address, ["enter"]);
    const step = Number(prompts[target].id.slice(1));
    let seen: string | null = null;
    const screen = await this.waitScreen(address, (s) => {
      if (rewindOpen(s) || agy.stepEnd(id) !== step) return null;
      // Ignore partial redraws. Only clear the same, fully visible prefill on two reads.
      const editor = agyEditor(s);
      const stable = editor !== null && editor === seen;
      seen = editor;
      return stable ? s : null;
    }, 5000);
    if (!screen) throw new HttpError(409, "AGY_PENDING", "未确认回退完成，请检查终端是否需要确认（例如是否还原文件）");
    if (modelPrompt(screen)) return true;
    const editor = agyEditor(screen)!;
    const count = rewindClearCount(editor, prompts[target].text);
    if (!count) return false;
    await this.agyOwner(address, id, pid);
    const latest = await this.screen(address);
    if (rewindOpen(latest) || agyEditor(latest) !== editor || agy.stepEnd(id) !== step || agy.ownerPid(id) !== pid) return false;
    await this.keys(address, Array(count).fill("ctrl+u"));
    return Boolean(await this.waitScreen(address, modelPrompt, 2000));
  }

  /** AGY explicitly offers /fork in a second client. Never type in the source terminal. */
  private async forkAgy(source: string, sid: string, cwd: string, leaf: string, prompts: Turn[], target: number) {
    const agy = this.agy!;
    const owner = await this.agyOwner(source, sid);
    const at = agy.stepEnd(sid);
    const stamp = agy.stamp(sid);
    if (at == null || !stamp || agy.page(sid, null, 1)?.leafId !== leaf || (target >= 0 && agy.rewindOffset(sid, prompts) == null)) {
      throw new HttpError(409, "AGY_FORK", "无法核实原会话的分支位置");
    }
    const nonce = crypto.randomUUID();
    const run = await this.startAgy(cwd, sid, nonce);
    const { address, created_ms: created } = run.terminal ?? {};
    if (typeof address !== "string" || !/^t[a-z0-9]+$/.test(address) || address === source || !created || run.terminal.labels?.["herdr-mobile.fork"] !== nonce) {
      throw new HttpError(409, "AGY_FORK", "未确认独立分支终端，未向原会话输入");
    }
    const uuid = sid.slice("antigravity:".length);
    const check = async () => {
      const t = await this.herdr.call("terminal.get", { terminal: address });
      if (t?.address !== address || t.state !== "live" || t.created_ms !== created || t.cwd !== cwd ||
          t.labels?.["herdr-mobile.fork"] !== nonce || t.foreground?.pid === owner) {
        throw new HttpError(409, "AGY_FORK", "独立分支终端已变化");
      }
      return t;
    };
    let reserved: string | undefined;
    try {
      // AGY's own offer to /fork, right above its empty prompt in any mode.
      const ready = forkOffer;
      // A login shell and AGY on the shared disk took ~20 s to start under load.
      if (!await this.waitScreen(address, ready, 40_000)) throw new HttpError(409, "AGY_FORK", "没有识别到 AGY 的独立分支提示");
      const t = await check();
      const pid = t.foreground?.pid;
      const argv: string[] = t.foreground?.argv ?? [];
      const option = argv.indexOf("--conversation");
      if (!pid || t.foreground.cwd !== cwd || option < 0 || argv[option + 1] !== uuid ||
          !["agy", "antigravity"].includes(t.status?.app) || t.status.state !== "idle" || agy.heldBy(pid, sid)) {
        throw new HttpError(409, "AGY_FORK", "无法确认新终端中的 AGY 进程");
      }
      await this.agyOwner(source, sid, owner);
      if (agy.stamp(sid) !== stamp || agy.page(sid, null, 1)?.leafId !== leaf || !ready(await this.screen(address)) ||
          (await check()).foreground?.pid !== pid || agy.ownerPid(sid) !== owner) throw new HttpError(409, "STALE", "原会话或新终端已变化");
      await this.command(address, "/fork");
      const child = await this.waitScreen(address, (s) => s.includes("Forked conversation.") && s.includes(`To go back, use: /resume ${uuid}`) && modelPrompt(s)
        ? agy.heldBy(pid, sid) : null, 6000);
      if (!child || agy.byId.has(child) || this.navigating.has(child) || agy.ownerPid(sid) !== owner || agy.stepEnd(child) !== at || agy.stamp(sid) !== stamp) {
        throw new HttpError(409, "AGY_FORK", "未能核实分支来源和历史边界");
      }
      await this.agyOwner(address, child, pid);
      this.navigating.add(child);
      reserved = child;
      let cleared: boolean;
      try {
        cleared = target < 0 || await this.agyRewind(address, child, prompts, target, pid);
      } finally {
        // Keep the new conversation discoverable even if the CLI still needs a manual choice.
        agy.recordFork(child, sid, Math.min(at, agy.stepEnd(child) ?? at));
      }
      // The summary row may arrive after the CLI has already displayed the fork.
      for (const end = Date.now() + 4000; ; await new Promise((r) => setTimeout(r, 200))) {
        await this.refreshAgy();
        if (agy.byId.get(child)?.parent === sid && agy.byId.get(child)?.cwd === cwd) break;
        if (Date.now() >= end) throw new HttpError(409, "AGY_FORK", "分支已创建，记录还未同步");
      }
      await this.agyOwner(address, child, pid);
      const labeled = await this.herdr.call("terminal.label", { terminal: address, labels: { ...run.labels, "pi.item": child } });
      if (labeled?.address !== address || labeled.created_ms !== created || labeled.labels?.["pi.item"] !== child) {
        throw new HttpError(409, "AGY_FORK", "分支已创建，未确认新终端归属");
      }
      this.herdr.terminals.set(address, labeled);
      await this.placeMobileFork(cwd, child, sid);
      this.scheduleTree(0);
      this.scheduleLive(0);
      return { id: child, cleared };
    } catch (err) {
      const reason = err instanceof HttpError ? err.message : "未确认分支状态";
      if (await this.closeForkClient(address, created, nonce, sid)) {
        throw new HttpError(409, "AGY_FORK", `${reason}。已关闭新开的终端，原会话没有改动，可以重试`);
      }
      throw new HttpError(409, "AGY_FORK", `${reason}。请检查新终端 ${address}，不要重复创建`, address);
    } finally {
      if (reserved) this.navigating.delete(reserved);
    }
  }

  /**
   * A fork terminal that holds no conversation of its own is a second, unlocked writer on the source.
   * The desktop may type a resume command into it, which AGY sends as prompts. Close it unless it forked.
   */
  private async closeForkClient(address: string, created: number, nonce: string, source: string) {
    try {
      const t = await this.herdr.call("terminal.get", { terminal: address });
      if (t?.address !== address || t.created_ms !== created || t.labels?.["herdr-mobile.fork"] !== nonce) return false;
      if (t.state === "live") {
        if (t.foreground?.pid && this.agy!.heldBy(t.foreground.pid, source)) return false;
        if ((await this.herdr.call("terminal.kill", { terminal: address }, 20_000))?.state !== "finished") return false;
      }
      await this.herdr.call("terminal.rm", { terminal: address });
      return true;
    } catch (e) {
      log(`AGY fork cleanup ${address} failed:`, String((e as Error).message));
      return false;
    }
  }

  private async agyBranch(sessionId: string, entryId: string, leafId: string, action: "fork" | "rewind", previous: boolean) {
    const agy = this.agy!;
    const address = this.agyTerminal(sessionId);
    const source = agy.page(sessionId, null, 1, entryId);
    const entry = source?.entries[0];
    const prompts = agy.turns(sessionId) ?? [];
    if (!source || agy.page(sessionId, null, 1)?.leafId !== leafId || (entry?.kind !== "user" && entry?.kind !== "assistant")) {
      throw new HttpError(409, "STALE", "AGY 会话已变化，请先刷新");
    }
    // AGY rewinds to a prompt: the chosen one, the last one, or the one after a reply that stays.
    const step = Number(entryId.slice(1));
    const target = entry.kind === "user" ? prompts.findIndex((p) => p.id === entryId)
      : previous ? prompts.length - 1 : prompts.findIndex((p) => Number(p.id.slice(1)) > step);
    if (entry.kind === "user" && target < 0) throw new HttpError(409, "STALE", "AGY 会话已变化，请先刷新");
    if (action === "rewind" && target < 0) throw new HttpError(409, "LATEST", "这里已经是最新位置");
    const wanted = entry.kind === "user" || previous;
    const prompt = target >= 0 ? agy.page(sessionId, null, 1, prompts[target].id)?.entries[0] : null;
    if (target >= 0) {
      if (prompt?.kind !== "user" || prompt.truncated) throw new HttpError(409, "STALE", "无法核实完整提问，请刷新后再试");
      prompts[target].text = prompt.text;
    }
    this.navigating.add(sessionId);
    try {
      const { id, cleared } = action === "fork"
        ? await this.forkAgy(address, sessionId, source.cwd, leafId, prompts, target)
        : { id: sessionId, cleared: await this.agyRewind(address, sessionId, prompts, target) };
      if (action === "rewind") {
        await this.refreshAgy();
        this.checkTail(sessionId);
      }
      const draft = cleared && wanted && prompt?.kind === "user" ? prompt.text : "";
      return { ok: true, draft, ...(id !== sessionId ? { sessionId: id } : {}), ...(cleared ? {} : { terminalDraft: true }) };
    } finally {
      this.navigating.delete(sessionId);
    }
  }

  async commands(sessionId: string) {
    const conn = this.bridges.bySession(sessionId);
    if (!conn?.hello?.slashCommands) return { supported: false, commands: [] };
    const ack = await this.bridges.command(conn, "commands", { sessionId });
    return { supported: true, commands: ack.result };
  }

  /** Send a user message: through the bridge when it is there, else typed into the terminal. */
  async send(sessionId: string, text: string, clientMessageId: string, deliverAs: "steer" | "followUp" | undefined, images: Photo[] = []) {
    if (isAgy(sessionId)) return this.agySend(sessionId, text, clientMessageId, images, deliverAs === "steer");
    if (this.navigating.has(sessionId)) throw new HttpError(409, "BUSY", "正在切换分支或执行会话命令，请稍后发送");
    const key = `${sessionId}:${clientMessageId}`;
    const prev = this.dedupe.get(key);
    if (prev) return { ok: true, duplicate: true, pending: prev.state === "pending", result: prev.result ?? null };
    const queued = this.queue.find(sessionId, clientMessageId);
    if (queued) return { ok: true, duplicate: true, pending: queued.state === "uncertain" };
    const conn = this.bridges.bySession(sessionId);
    // A path is still prose. Keep the exact-only /reload contract separate.
    const body = text.trim();
    const reload = body === "/reload";
    const slash = /^\/(?!reload(?:\s|$))([\w:-]+)(?:\s+([\s\S]*))?$/.exec(body);
    const command = reload || !!slash;
    if (body === "/") throw new HttpError(400, "NO_COMMAND", "请选择一条命令");
    if (command) {
      if (images.length || deliverAs) throw new HttpError(409, "COMMAND_ONLY", "请在 pi 空闲时单独发送命令，不能附图、插话或排队");
      if (!conn?.hello || !(reload ? conn.hello.canReload : conn.hello.slashCommands)) {
        throw new HttpError(409, "NO_COMMANDS", "请在目标 pi 终端空闲且没有草稿时手动执行一次 /reload 重载扩展");
      }
      const t = this.checkIdlePi(sessionId, conn);
      const status = typeof t.status === "object" ? t.status : null;
      if (t.state !== "live" || !conn.hello.pid || t.foreground?.pid !== conn.hello.pid ||
          status?.app !== "pi" || (status.state !== "idle" && status.state !== "done" && !(status.state === "error" && slash?.[1] === "compact"))) {
        throw new HttpError(409, "BUSY", "请确认 pi 在终端前台且空闲后再执行命令");
      }
    }
    const info = this.liveInfos().sessions.get(sessionId);
    const managed = info && this.herdr.terminals.get(info.address)?.labels?.["herdr-mobile.pi"] === "1";
    if (!conn && (deliverAs || this.starting.has(sessionId) || managed)) {
      throw new HttpError(409, "NO_BRIDGE", "pi 尚未连接或已断开，消息未发送");
    }
    if (images.length && !conn?.hello?.imageMessages) {
      throw new HttpError(409, "IMAGE_BRIDGE_REQUIRED", "当前会话还不能接收图片，请在桌面空闲时手动执行 /reload");
    }
    if (!conn && !info) throw new HttpError(409, "NOT_RUNNING", "会话没有在运行，先点“继续”");
    const live = this.live.sessions.get(sessionId);
    if (conn && live?.running && deliverAs !== "steer") {
      if (images.length && !live.model?.imageInput) throw new HttpError(409, "NO_IMAGE_INPUT", "当前模型不支持图片");
      this.queue.add(sessionId, clientMessageId, conn.id, text, images);
      const result = { via: "bridge", delivered: "queued" };
      this.dedupe.finish(key, result);
      return { ok: true, ...result };
    }
    this.dedupe.begin(key, sessionId);
    if (conn) {
      if (command) this.navigating.add(sessionId);
      try {
        const ack = reload
          ? await this.bridges.command(conn, "reload", { sessionId }, 15_000)
          : slash ? await this.bridges.command(conn, "slash", { sessionId, name: slash[1], args: slash[2] ?? "" }, slash[1] === "compact" ? 180_000 : 15_000)
          : await this.bridges.command(conn, "send", { text, deliverAs, images }, 15_000);
        if (ack.delivered === "steer") this.live.addSteer(sessionId, clientMessageId, text, images.length);
        const result = { via: "bridge", delivered: ack.delivered ?? null };
        this.dedupe.finish(key, result);
        return { ok: true, ...result, ...(slash && { notice: ack.notice }) };
      } catch (e) {
        const msg = String((e as Error).message);
        // A refusal means it did not go in; a timeout may have delivered it.
        if (/timed out/.test(msg)) {
          this.dedupe.finish(key, { via: "bridge", uncertain: true });
          throw new HttpError(504, "UNCERTAIN", command ? "未确认 pi 命令执行结果，请查看终端，不会自动重试" : "发送结果不确定，请看会话里有没有这条消息");
        }
        this.dedupe.forget(key);
        if (slash) throw new HttpError(409, "COMMAND_REFUSED", msg);
        if (reload) throw new HttpError(409, "RELOAD_REFUSED", `重载失败：${msg}`);
        throw new HttpError(502, "BRIDGE_REFUSED", `发送失败：${msg}`);
      } finally {
        if (command) this.navigating.delete(sessionId);
      }
    }
    return this.typeInto(key, info!.address, text, "terminal");
  }

  /** Type into a terminal and hold the result under the send's id, once. */
  private async typeInto(key: string, address: string, text: string, via: "terminal" | "agy", landed?: (r: any) => Promise<"yes" | "no" | "unsure">) {
    let r: any;
    try {
      r = await this.herdr.call("terminal.send", { terminal: address, text }, 90_000);
    } catch (e) {
      const err = e as any;
      if (terminalRefused(err)) {
        this.dedupe.forget(key);
        throw new HttpError(409, "TERMINAL_REFUSED", err.kind === "blocked" ? "会话在等人回答对话框，请在终端里处理" : `终端拒绝：${err.kind}`);
      }
      this.dedupe.finish(key, { via, uncertain: true });
      throw new HttpError(504, "UNCERTAIN", "发送结果不确定，请看会话里有没有这条消息");
    }
    const verdict = landed ? await landed(r).catch(() => "unsure" as const) : "yes";
    if (verdict === "no") {
      this.dedupe.forget(key);
      throw new HttpError(409, "NOT_SENT", "AGY 没有收到这条消息，文字已保留，可以重发");
    }
    if (verdict === "unsure") {
      this.dedupe.finish(key, { via, uncertain: true });
      throw new HttpError(504, "UNCERTAIN", "未确认 AGY 收到，请先看终端输入框和会话记录");
    }
    const result = { via, started: r?.started ?? null };
    this.dedupe.finish(key, result);
    return { ok: true, ...result };
  }

  /** The live terminal that really runs this Antigravity conversation, or a refusal. */
  private agyTerminal(sessionId: string): string {
    const info = this.liveInfos().sessions.get(sessionId);
    const t = info && this.herdr.terminals.get(info.address);
    // The CLI holds its presence lock from the foreground process; a shell that took over is not it.
    if (!info || !t || !t.foreground?.pid || this.agy?.ownerPid(sessionId) !== t.foreground.pid) {
      throw new HttpError(409, "AGY_TERMINAL", "找不到正在运行这个会话的终端，请回到桌面操作");
    }
    return info.address;
  }

  /** One native question at a time. Never take a terminal address, keys or option labels from the phone. */
  async agyQuestion(sessionId: string, reply?: { token: unknown; selected: unknown; text: unknown } | { token: unknown; previous: true }) {
    const agy = this.agy;
    const ask = isAgy(sessionId) && agy?.pendingQuestion(sessionId);
    const stale = () => new HttpError(409, "QUESTION_CHANGED", "题目或终端已变化，请同步后再答");
    if (!agy || !ask) throw new HttpError(409, "NO_QUESTION", "没有可在手机回答的提问");
    if (this.navigating.has(sessionId)) throw new HttpError(409, "BUSY", "正在处理会话操作，请稍候");
    const address = this.agyTerminal(sessionId);
    const pid = agy.ownerPid(sessionId);
    const verify = async () => {
      const t = await this.herdr.call("terminal.get", { terminal: address });
      if (!pid || t?.address !== address || t.state !== "live" || t.foreground?.pid !== pid || t.status?.state !== "blocked" ||
          !["antigravity", "agy"].includes(t.status.app) || agy.ownerPid(sessionId) !== pid) throw stale();
    };
    const match = (s: string) => questionMenu(s, ask.questions);
    if (reply) this.navigating.add(sessionId);
    try {
      await verify();
      const menu = match(await this.screen(address));
      if (!menu || menu.writing) throw stale();
      const { index, checked } = menu;
      const q = ask.questions[index];
      const token = crypto.createHash("sha256").update(JSON.stringify([sessionId, address, pid, ask, menu])).digest("hex");
      if (!reply) return { token, index, total: ask.questions.length, question: q, checked, custom: menu.custom };
      if (reply.token !== token) throw stale();
      if ("previous" in reply) {
        if (!index) throw new HttpError(409, "FIRST_QUESTION", "已经是第一题");
        await verify();
        if (JSON.stringify(match(await this.screen(address))) !== JSON.stringify(menu) ||
            JSON.stringify(agy.pendingQuestion(sessionId)) !== JSON.stringify(ask)) throw stale();
        await this.keys(address, ["left"]);
        if (!await this.waitScreen(address, (s) => match(s)?.index === index - 1, 2000)) throw stale();
        await verify();
        return { done: false };
      }
      const { keys, text, writeIn, matches, expected } = planAnswer(q, menu, reply);
      const ready = (s: string) => matches(match(s));
      if (keys.length) {
        await verify();
        await this.keys(address, keys);
        if (!await this.waitScreen(address, ready, 1200)) throw stale();
      }
      await verify();
      if (!ready(await this.screen(address)) || JSON.stringify(agy.pendingQuestion(sessionId)) !== JSON.stringify(ask)) throw stale();
      await this.keys(address, ["enter"]);
      if (writeIn) {
        // Revisited write-ins reopen with the previous answer. Never erase a different desktop draft.
        const writing = (s: string) => matches(questionMenu(s, ask.questions, menu.custom), true);
        if (!await this.waitScreen(address, writing, 1200)) throw stale();
        await verify();
        if (!writing(await this.screen(address))) throw stale();
        if (menu.custom && text !== menu.custom) {
          await this.keys(address, ["ctrl+u"]);
          if (!await this.waitScreen(address, (s) => matches(match(s), true), 1200)) throw stale();
          await verify();
          if (!matches(match(await this.screen(address)), true)) throw stale();
        }
        if (!text || text === menu.custom) await this.keys(address, ["enter"]);
        else await this.terminalSend(address, text);
      }
      const done = index + 1 === ask.questions.length;
      if (!done) {
        if (!await this.waitScreen(address, (s) => match(s)?.index === index + 1, 2000)) throw stale();
      } else {
        for (const end = Date.now() + 3000; ; await new Promise((r) => setTimeout(r, 120))) {
          const result = agy.recentResult(sessionId, ask.id);
          if (result && !result.pending) {
            if (result.isError || result.truncated || !result.text.startsWith("A1:") || !result.text.endsWith(expected)) throw stale();
            break;
          }
          if (Date.now() > end) throw new HttpError(504, "UNCERTAIN", "尚未确认回答，请查看终端，不会自动重试");
        }
        this.checkTail(sessionId);
      }
      return { done };
    } finally {
      if (reply) this.navigating.delete(sessionId);
    }
  }

  /** AGY has no bridge: the text goes to the CLI prompt, which queues it while a turn is running. */
  private async agySend(sessionId: string, text: string, clientMessageId: string, images: Photo[], steer: boolean) {
    const key = `${sessionId}:${clientMessageId}`;
    const prev = this.dedupe.get(key);
    if (prev) return { ok: true, duplicate: true, pending: prev.state === "pending", result: prev.result ?? null };
    if (this.navigating.has(sessionId)) throw new HttpError(409, "BUSY", "正在处理另一个会话操作，请稍后发送");
    const address = this.agyTerminal(sessionId);
    if ((images.length || steer) && /^\s*[!/]/.test(text)) throw new HttpError(400, "AGY_CAPTION", "图片说明或插话不能以命令开头");
    if (steer && /[\x00-\x1f\x7f]/.test(text.trim())) throw new HttpError(400, "AGY_STEER", "AGY 会折叠多行内容，插话请用单行文字或改为排队");
    this.navigating.add(sessionId);
    try {
      if (!images.length && !steer) {
        const screen = await this.screen(address);
        if (rewindOpen(screen) || (agyEditor(screen) !== "" && !modelPrompt(screen))) {
          throw new HttpError(409, "AGY_INPUT", "AGY 终端里可能还有草稿、菜单或附件，文字已保留，请先查看终端");
        }
        const before = this.agy!.stepEnd(sessionId) ?? -1;
        this.dedupe.begin(key, sessionId);
        // AGY writes a step for every prompt it takes. hc reports started:false when nothing began.
        return await this.typeInto(key, address, text, "agy", async (r) => {
          if (r?.started !== false) return "yes";
          if (await this.waitScreen(address, () => (this.agy!.stepEnd(sessionId) ?? -1) > before, 2000)) return "yes";
          return agyEditor(await this.screen(address)) === "" ? "no" : "unsure";
        });
      }
      this.dedupe.begin(key, sessionId);
      return await this.agyCompose(sessionId, key, address, text.trim() || "请看图。", images, steer);
    } finally { this.navigating.delete(sessionId); }
  }

  private async agyCompose(sid: string, key: string, address: string, caption: string, images: Photo[], steer: boolean) {
    const target = this.herdr.terminals.get(address)!;
    const pid = target.foreground!.pid;
    let turn: number | undefined;
    const verify = async (media: number, queued = false) => {
      const t = await this.herdr.call("terminal.get", { terminal: address });
      if (address.includes("/") || !pid || t?.address !== address || t.state !== "live" || t.created_ms !== target.created_ms ||
          t.foreground?.pid !== pid || !["agy", "antigravity"].includes(t.status?.app) || !["idle", "done", "working"].includes(t.status?.state)) {
        throw new HttpError(409, "AGY_BUSY", "请确认本机 AGY 正在此会话中且没有等待确认的对话框");
      }
      const screen = await this.screen(address);
      if (rewindOpen(screen) || agyEditor(screen, media) !== "" || this.agy?.ownerPid(sid) !== pid) {
        throw new HttpError(409, "AGY_INPUT", "请确认 AGY 会话、输入框、附件和菜单状态后再发送");
      }
      if (steer) {
        turn ??= t.turn;
        if (t.status.state !== "working" || !Number.isSafeInteger(turn) || t.turn !== turn ||
            agyQueue(screen, caption) !== (queued ? "ready" : "empty")) {
          throw new HttpError(409, "AGY_STEER", "请确认 AGY 仍在回复且没有其他排队消息，或改用排队发送");
        }
      }
    };
    let dir: string | undefined;
    let paste: Promise<void> | undefined;
    let refused: unknown;
    let sending = false;
    let accepted = false;
    try {
      if (images.length) {
        // AGY reads the bytes into its editor before it creates a turn, even when queued.
        dir = await fs.promises.mkdtemp("/dev/shm/herdr-mobile-");
        const files: string[] = [];
        for (const image of images) {
          const file = path.join(dir, `${files.length}.${image.mimeType === "image/png" ? "png" : "jpg"}`);
          await fs.promises.writeFile(file, image.data, { encoding: "base64", mode: 0o600, flag: "wx" });
          files.push(file);
        }
        await verify(0);
        paste = this.herdr.pasteMedia(address, files).catch((err) => { refused = err; });
        const ready = await this.waitScreen(address, (s) => refused || agyEditor(s, images.length) === "", 4000);
        if (!ready || refused) throw new Error("Attachment not confirmed");
        // Let hc finish the paste's automatic Enter before submitting the caption.
        await new Promise((r) => setTimeout(r, 250));
      }
      await verify(images.length);
      if (refused) throw refused;
      sending = true;
      const sent = await this.herdr.call("terminal.send", { terminal: address, text: caption, ...(steer && { if: "working" }) }, 90_000);
      if (!sent?.started) throw new Error("Message not confirmed");
      accepted = true;
      let delivered: string | undefined;
      if (steer) {
        // Alt+M can promote the whole queue. Never press it on a truncated preview, a draft or a different turn.
        delivered = "agyAccepted";
        const ready = await this.waitScreen(address, (s) => agyQueue(s, caption) === "ready", 1100);
        if (ready && sent.status === "working" && sent.turn === turn) {
          await verify(0, true);
          await this.keys(address, ["alt+m"]);
          if (await this.waitScreen(address, (s) => agyQueue(s, caption) === "sending", 1100)) delivered = "steer";
        }
      } else if (!await this.waitScreen(address, (s) => agyEditor(s) === "", 1500)) throw new Error("Caption not confirmed");
      const result = { via: "agy", started: true, ...(delivered && { delivered }) };
      this.dedupe.finish(key, result);
      return { ok: true, ...result };
    } catch (err) {
      if (!accepted && ((!paste && (!sending || terminalRefused(err))) || terminalRefused(refused))) {
        this.dedupe.forget(key);
        if (err instanceof HttpError) throw err;
        throw new HttpError(409, "AGY_REFUSED", "消息未发送，请确认 AGY 已就绪后重试");
      }
      this.dedupe.finish(key, { via: "agy", uncertain: true });
      throw new HttpError(504, "UNCERTAIN", steer ? "未确认插话，消息可能已排队。请先检查 AGY 终端，不会自动重发" : "未确认图文发送，附件可能还在 AGY 输入框。请先查看终端，不会自动重发");
    } finally {
      await paste;
      if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => log("AGY image cleanup failed"));
    }
  }

  async abort(sessionId: string) {
    if (isAgy(sessionId)) {
      const r = await this.herdr.call("terminal.interrupt", { terminal: this.agyTerminal(sessionId), timeout: 5 }, 20_000);
      return { ok: true, via: "agy", outcome: r?.outcome ?? null };
    }
    const conn = this.bridges.bySession(sessionId);
    if (conn) {
      await this.bridges.command(conn, "abort", {}, 10_000);
      return { ok: true, via: "bridge" };
    }
    const info = this.liveInfos().sessions.get(sessionId);
    if (!info) throw new HttpError(409, "NOT_RUNNING", "会话没有在运行");
    const r = await this.herdr.call("terminal.interrupt", { terminal: info.address, timeout: 5 }, 15_000);
    return { ok: true, via: "terminal", outcome: r?.outcome ?? null };
  }

  private agyCatalog?: ReturnType<typeof listAgyModels>;

  // Share only concurrent lookups. A new open or selection must see the current CLI catalog.
  private agyModels() {
    return this.agyCatalog ??= listAgyModels().finally(() => { this.agyCatalog = undefined; });
  }

  private async agyModelTarget(sessionId: string) {
    const address = this.agyTerminal(sessionId);
    const pid = await this.agyOwner(address, sessionId);
    const prompt = modelPrompt(await this.screen(address));
    if (!prompt || this.agy?.ownerPid(sessionId) !== pid) {
      throw new HttpError(409, "AGY_INPUT", "请先在终端处理 AGY 草稿、附件或菜单，确认输入框为空");
    }
    const token = crypto.createHash("sha256").update(JSON.stringify([sessionId, address, pid, prompt.label])).digest("hex");
    return { address, pid, label: prompt.label, token };
  }

  async models(sessionId: string) {
    if (isAgy(sessionId)) {
      const { token, label } = await this.agyModelTarget(sessionId);
      const models = await this.agyModels();
      if (token !== (await this.agyModelTarget(sessionId)).token) throw new HttpError(409, "STALE", "AGY 会话或模型已变化，请刷新列表");
      return { token, models, current: currentAgyModel(models, label) };
    }
    const conn = this.bridges.bySession(sessionId);
    if (!conn) throw new HttpError(409, "NO_BRIDGE", "这个会话没有 bridge 连接");
    const ack = await this.bridges.command(conn, "models", {}, 10_000);
    return ack.result;
  }

  async setModel(sessionId: string, provider: string, modelId: string, token?: unknown) {
    if (isAgy(sessionId)) {
      if (provider !== "AGY" || typeof token !== "string") throw new HttpError(400, "BAD_MODEL", "请重新打开 AGY 模型列表");
      if (this.navigating.has(sessionId)) throw new HttpError(409, "BUSY", "正在处理另一个会话操作");
      this.navigating.add(sessionId);
      try {
        this.agyTerminal(sessionId);
        const model = (await this.agyModels()).find((m) => m.id === modelId);
        if (!model) throw new HttpError(409, "BAD_MODEL", "模型不在当前 AGY 列表中，请刷新");
        const target = await this.agyModelTarget(sessionId);
        const { address, pid } = target;
        if (target.token !== token) throw new HttpError(409, "STALE", "AGY 会话或模型已变化，请刷新列表");
        const check = async () => {
          await this.agyOwner(address, sessionId, pid);
          const screen = await this.screen(address);
          if (this.agy?.ownerPid(sessionId) !== pid) throw new HttpError(409, "STALE", "AGY 会话已变化");
          return screen;
        };
        const mismatch = () => new HttpError(409, "AGY_MODEL", "未确认目标选项，未按回车，请检查 AGY 终端");
        // Type only a validated catalog ID, not text from the request. Keep Enter separate.
        await this.keys(address, [..."/model", "space", ...model.id]);
        const match = (s: string) => modelCompletion(s, model);
        const choice = await this.waitScreen(address, match, 1800);
        if (!choice) {
          const screen = await check();
          if (agyEditor(screen) === `/model ${model.id}` && screen.includes("↑/↓ Navigate · enter Select · tab Complete")) {
            await this.keys(address, ["ctrl+u"]);
          }
          throw mismatch();
        }
        if (choice.offset) {
          if (JSON.stringify(match(await check())) !== JSON.stringify(choice)) throw mismatch();
          await this.keys(address, Array(Math.abs(choice.offset)).fill(choice.offset > 0 ? "down" : "up"));
          if (!await this.waitScreen(address, (s) => match(s)?.offset === 0, 1200)) throw mismatch();
        }
        if (match(await check())?.offset !== 0) throw mismatch();
        await this.keys(address, ["enter"]);
        if (!await this.waitScreen(address, (s) => modelConfirmed(s, model), 3000) || !modelConfirmed(await check(), model)) {
          throw new HttpError(504, "UNCERTAIN", "未确认 AGY 切换成功，请检查终端，不会自动重试");
        }
        return { ok: true, model };
      } finally { this.navigating.delete(sessionId); }
    }
    const conn = this.bridges.bySession(sessionId);
    if (!conn) throw new HttpError(409, "NO_BRIDGE", "这个会话没有 bridge 连接");
    await this.bridges.command(conn, "setModel", { provider, modelId }, 15_000);
    return { ok: true };
  }

  private shell(): string {
    let sh = process.env.SHELL;
    try {
      sh ||= os.userInfo().shell ?? undefined;
    } catch {}
    return sh || "/bin/sh";
  }

  /** Start pi in a new terminal the way the desktop does (pi-projects launch()). */
  private async launch(projectPath: string, sessionId: string, isNew: boolean) {
    const sp = (this.herdr.herdrApp.value?.spaces ?? []).find((s: any) => s.folder === projectPath);
    if (!sp) throw new HttpError(409, "NO_SPACE", "桌面上还没有这个项目的空间，请在桌面打开一次这个项目");
    const shell = this.shell();
    const posix = /(^|\/)(bash|zsh|sh|ksh|dash)$/.test(shell);
    const hosts = this.noProxy.join(",");
    const env = hosts && posix ? `export no_proxy="\${no_proxy:+\$no_proxy,}${hosts}" NO_PROXY="\${NO_PROXY:+\$NO_PROXY,}${hosts}"; ` : "";
    const line = `${env}pi ${isNew ? "--session-id" : "--session"} ${sessionId}; exec ${shell} -l`;
    const tab = `tbpi${djb2(sessionId)}${Date.now().toString(36)}`;
    const r = await this.herdr.call(
      "terminal.run",
      { argv: [shell, "-lic", line], cwd: projectPath, keep: true, no_parent: true, labels: { "herdr.space": sp.id, "herdr.tab": tab, "pi.session": sessionId, "herdr-mobile.pi": "1" } },
      30_000,
    );
    log(`launched pi ${isNew ? "new" : "resume"} ${sessionId} in ${r?.address ?? "?"}`);
    this.scheduleLive(0);
    return { ok: true, address: r?.address ?? null, sessionId, tab };
  }

  async resume(sessionId: string) {
    if (this.liveInfos().sessions.get(sessionId)) throw new HttpError(409, "ALREADY_RUNNING", "会话已经在运行");
    if (isAgy(sessionId)) {
      const meta = this.agy?.byId.get(sessionId);
      if (!meta) throw new HttpError(404, "SESSION_NOT_FOUND", "找不到这个会话");
      return this.launchAgy(meta.cwd, sessionId);
    }
    const meta = this.index.byId.get(sessionId);
    const file = this.sessionFile(sessionId);
    if (!file) throw new HttpError(404, "SESSION_NOT_FOUND", "找不到这个会话");
    const cwd = meta?.cwd ?? this.history.get(file).header?.cwd;
    const project = this.projects.find((p) => p.path === cwd);
    if (!project) throw new HttpError(409, "NO_PROJECT", "这个会话不属于任何项目");
    return this.launch(project.path, sessionId, false);
  }

  /** Reopen an Antigravity conversation the way the CLI resumes it: agy --conversation <uuid>. */
  private async startAgy(cwd: string, sessionId: string, fork?: string) {
    const sp = (this.herdr.herdrApp.value?.spaces ?? []).find((s: any) => s.folder === cwd);
    if (!sp) throw new HttpError(409, "NO_SPACE", "桌面上还没有这个项目的空间，请在桌面打开一次这个项目");
    const uuid = sessionId.slice("antigravity:".length);
    if (!/^[a-f0-9-]{36}$/i.test(uuid)) throw new HttpError(400, "BAD_ID", "无效的会话 ID");
    const shell = this.shell();
    const tab = `tbpi${djb2(sessionId)}${Date.now().toString(36)}`;
    const labels = { "herdr.space": sp.id, "herdr.tab": tab, "pi.harness": "antigravity" };
    const terminal = await this.herdr.call("terminal.run", {
      argv: [shell, "-lic", fork ? `exec agy --conversation ${uuid}` : `agy --conversation ${uuid}; exec ${shell} -l`],
      cwd, keep: true, no_parent: true,
      // Publish desktop labels only after the isolated client owns its new conversation.
      labels: fork ? { "herdr-mobile.fork": fork } : { ...labels, "pi.item": sessionId },
    }, 30_000);
    return { terminal, labels, tab };
  }

  private async launchAgy(cwd: string, sessionId: string) {
    const { terminal, tab } = await this.startAgy(cwd, sessionId);
    this.scheduleLive();
    return { ok: true, address: terminal?.address ?? null, sessionId, tab };
  }

  async newSession(projectKey: string, folderId: string | null, sid: string = crypto.randomUUID()) {
    const project = this.projects.find((p) => p.key === projectKey);
    if (!project) throw new HttpError(404, "NO_PROJECT", "没有这个项目");
    if (typeof sid !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sid)) {
      throw new HttpError(400, "BAD_ID", "新会话 ID 无效");
    }
    if (this.starting.has(sid) || this.liveInfos().sessions.has(sid) || this.bridges.bySession(sid) || this.index.locate(sid)) {
      throw new HttpError(409, "SESSION_EXISTS", "这个会话已存在，请从列表打开");
    }
    this.starting.add(sid);
    try {
      if (folderId && this.orgEditable) await this.orgOp({ type: "moveSession", key: projectKey, sid, folderId });
      const result = await this.launch(project.path, sid, true);
      setTimeout(() => this.starting.delete(sid), 60_000).unref();
      return result;
    } catch (e) {
      this.starting.delete(sid);
      throw e;
    }
  }

  // ---------------------------------------------------------------- M2: terminal view

  serverShell(deviceId: string) {
    const pending = this.openingShells.get(deviceId);
    if (pending) return pending;
    const opening = this.findOrStartShell(deviceId).finally(() => this.openingShells.delete(deviceId));
    this.openingShells.set(deviceId, opening);
    return opening;
  }

  private async findOrStartShell(deviceId: string) {
    const labels = { "herdr-mobile.shell": deviceId };
    const list = await this.herdr.call("terminal.list", { labels });
    const matches = (t: Terminal) => t.state === "live" && /^t[a-z0-9]+$/.test(t.address) && t.labels?.["herdr-mobile.shell"] === deviceId;
    const live: Terminal[] = (Array.isArray(list) ? list : list.terminals).filter(matches);
    if (live.length > 1) throw new HttpError(409, "AMBIGUOUS", "找到多个手机终端，请先核对终端");
    const t: Terminal = live[0] ?? await this.herdr.call("terminal.run", {
      argv: [this.shell(), "-l"], cwd: os.homedir(), labels, no_parent: true, rm: true, size: { cols: 60, rows: 32 },
    });
    if (!t || !matches(t)) throw new HttpError(502, "SHELL_FAILED", "未确认服务器终端，请重试");
    // The stream can open before the subscription reports the new terminal.
    if (!this.herdr.terminals.has(t.address)) this.herdr.terminals.set(t.address, t);
    return { address: t.address };
  }

  openTerminal(address: string, sink: TermSink): TerminalStream {
    const t = this.herdr.terminals.get(address);
    if (!t || (t.state && t.state !== "live")) throw new HttpError(404, "NO_TERMINAL", "终端不存在或已结束");
    const stream = new TerminalStream(this.cfg.hcBin, address, {
      info: sink.info,
      data: sink.data,
      end: (reason) => {
        this.termStreams.delete(stream);
        sink.end(reason);
      },
    });
    (stream as any).size = `${t.cols}x${t.rows}`;
    this.termStreams.add(stream);
    stream.start(Number(t.cols) || 80, Number(t.rows) || 24);
    return stream;
  }

  closeTerminal(stream: TerminalStream): void {
    stream.close();
    this.termStreams.delete(stream);
  }

  /** The desktop resized a watched terminal: attach again for a repaint at the new size. */
  private onTerminalSize(address: string | null): void {
    for (const s of this.termStreams) {
      if (address && s.address !== address) continue;
      const t = this.herdr.terminals.get(s.address);
      if (!t) continue;
      const size = `${t.cols}x${t.rows}`;
      if ((s as any).size !== size) {
        (s as any).size = size;
        s.start(Number(t.cols) || 80, Number(t.rows) || 24);
      }
    }
  }

  async terminalKeys(address: string, keys: string[]) {
    return this.herdr.call("terminal.keys", { terminal: address, keys }, 20_000);
  }

  async terminalSend(address: string, text: string) {
    // The person typing in the terminal view may be answering a dialog: force past "blocked".
    return this.herdr.call("terminal.send", { terminal: address, text, force: true }, 90_000);
  }
}

function projectList(list: unknown): ProjectListItem[] {
  return (Array.isArray(list) ? list : [])
    .filter((p: any) => p && typeof p.key === "string" && typeof p.path === "string")
    .map((p: any) => ({ key: p.key, name: String(p.name ?? path.basename(p.path)), path: p.path, order: Number(p.order) || 0, pinned: Boolean(p.pinned) }));
}

function djb2(s: string): string {
  let h = 5381;
  for (const c of String(s)) h = ((h * 33) ^ c.codePointAt(0)!) >>> 0;
  return h.toString(36);
}
