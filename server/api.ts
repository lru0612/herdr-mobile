// HTTP API and static files for the phone.
//
// Security layers, in order: listen address (config), Host allowlist (anti DNS
// rebinding), cross-site and foreign-Origin writes refused (anti CSRF), every
// /api route except /api/pair needs a paired device. Static files come from a
// whitelist built at startup; request paths are never resolved on disk.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Router, HttpError, sendJson, readJson, sendError, baseHeaders, type Ctx } from "./http.ts";
import { AuthError, type Device } from "./auth.ts";
import type { Service } from "./service.ts";
import type { HubEntry } from "./hub.ts";
import { parsePhotos } from "./images.ts";
import { RpcError } from "./hc.ts";
import { log } from "./log.ts";
import zlib from "node:zlib";

const SSE_PING_MS = 15_000;
const MAX_STREAMS = 24;
const MAX_STREAMS_PER_DEVICE = 4;
const MAX_BACKLOG = 8 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

type StaticFile = { file: string; type: string; immutable: boolean };

export function scanStatic(dir: string): Map<string, StaticFile> {
  const files = new Map<string, StaticFile>();
  const walk = (d: string, rel: string, depth: number) => {
    if (depth > 5) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.size > 500 || e.name.startsWith(".") || !/^[A-Za-z0-9._-]+$/.test(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) walk(abs, r, depth + 1);
      else if (e.isFile()) {
        const type = STATIC_TYPES[path.extname(e.name).toLowerCase()];
        if (type) files.set(`/${r}`, { file: abs, type, immutable: r.startsWith("assets/") });
      }
    }
  };
  walk(dir, "", 0);
  if (files.has("/index.html")) files.set("/", files.get("/index.html")!);
  return files;
}

function hostnameOf(v: unknown): string | null {
  const raw = String(v ?? "").trim().toLowerCase();
  if (!raw || /[\s/@\\]/.test(raw)) return null;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 ? raw.slice(1, end) : null;
  }
  return raw.split(":")[0].replace(/\.$/, "") || null;
}

/** JSON, gzipped when large and the client takes it (tree and history pages). */
function sendBig(req: http.IncomingMessage, res: http.ServerResponse, body: unknown): void {
  const text = JSON.stringify(body);
  if (text.length < 4096 || !/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) return sendJson(res, 200, body);
  const gz = zlib.gzipSync(text, { level: 6 });
  res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8", "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": String(gz.length) });
  res.end(gz);
}

const KEY_RE = /^[a-z0-9+]{1,24}$/;

interface Stream {
  id: string;
  deviceId: string;
  res: http.ServerResponse;
  focus: Set<string>;
  ping: NodeJS.Timeout;
}

export class Api {
  svc: Service;
  router = new Router();
  allowedHosts: Set<string>;
  staticDir: string;
  staticFiles: Map<string, StaticFile>;
  scannedAt = Date.now();
  cache = new Map<string, { body: Buffer; gz: Buffer | null; etag: string }>();
  streams = new Set<Stream>();

  allowedIps: Set<string> | null;

  constructor(svc: Service, opts: { publicHosts: string[]; staticDir: string; allowedIps?: string[] }) {
    this.svc = svc;
    this.allowedIps = opts.allowedIps?.length ? new Set(["127.0.0.1", "::1", ...opts.allowedIps]) : null;
    this.allowedHosts = new Set(["127.0.0.1", "localhost", "::1", ...opts.publicHosts.map((h) => h.toLowerCase())]);
    this.staticDir = opts.staticDir;
    this.staticFiles = scanStatic(opts.staticDir);
    svc.hub.subscribe((e) => this.deliver(e));
    this.routes();
  }

  // ---------------------------------------------------------------- request entry

  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    Promise.resolve()
      .then(() => this.dispatch(req, res))
      .catch((e) => {
        if (e instanceof AuthError) {
          const headers: Record<string, string> = {};
          if (e.retryAfterMs) headers["Retry-After"] = String(Math.ceil(e.retryAfterMs / 1000));
          return sendJson(res, e.status, { error: { code: e.code, message: e.message } }, headers);
        }
        if (e instanceof HttpError) return sendError(res, e);
        if ((e as any)?.status === 400) return sendJson(res, 400, { error: { code: "BAD_REQUEST", message: String((e as Error).message) } });
        if (e instanceof RpcError) return sendJson(res, e.kind === "not_found" ? 404 : 502, { error: { code: `HC_${(e.kind ?? "error").toUpperCase()}`, message: `herdr-core: ${e.kind ?? e.message}` } });
        if (/^bridge /.test(String((e as Error)?.message))) return sendJson(res, 502, { error: { code: "BRIDGE", message: String((e as Error).message) } });
        sendError(res, e, (err) => log("500", req.method, (req.url ?? "").split("?")[0], String((err as Error)?.stack ?? err)));
      });
  }

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.allowedIps) {
      const peer = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      if (!this.allowedIps.has(peer)) {
        log(`refused peer ${peer}`);
        req.socket.destroy();
        return;
      }
    }
    const host = hostnameOf(req.headers.host);
    if (!host || !this.allowedHosts.has(host)) {
      log(`refused host ${String(req.headers.host).slice(0, 100)} (set HERDR_MOBILE_PUBLIC_HOSTS)`);
      throw new HttpError(403, "HOST_NOT_ALLOWED", "host not allowed");
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    let file = this.staticFiles.get(url.pathname);
    // a rebuilt page has new asset names: look again (at most every 5 s)
    if (!file && !url.pathname.startsWith("/api/") && Date.now() - this.scannedAt > 5000) {
      this.staticFiles = scanStatic(this.staticDir);
      this.scannedAt = Date.now();
      file = this.staticFiles.get(url.pathname);
    }
    if (file && (method === "GET" || method === "HEAD")) return this.serveStatic(req, res, file);

    if (req.headers["sec-fetch-site"] === "cross-site") throw new HttpError(403, "CROSS_SITE", "cross-site request refused");
    if (method !== "GET" && method !== "HEAD") this.checkOrigin(req);

    const m = this.router.match(method, url.pathname);
    if (!m) throw new HttpError(404, "NOT_FOUND", "not found");
    await m.handler({ req, res, url, params: m.params });
  }

  private checkOrigin(req: http.IncomingMessage): void {
    const origin = req.headers.origin;
    if (!origin) return; // non-browser clients still need a credential
    let parsed: URL;
    try {
      parsed = new URL(String(origin));
    } catch {
      throw new HttpError(403, "BAD_ORIGIN", "bad origin");
    }
    const hosts = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean).map((v) => String(v).toLowerCase());
    if (!this.allowedHosts.has(parsed.hostname.toLowerCase()) || !hosts.includes(parsed.host.toLowerCase())) throw new HttpError(403, "BAD_ORIGIN", "origin refused");
  }

  private device(req: http.IncomingMessage): Device {
    const d = this.svc.auth.authenticate(req);
    if (!d) throw new HttpError(401, "UNAUTHENTICATED", "设备未配对或已被移除");
    return d;
  }

  private serveStatic(req: http.IncomingMessage, res: http.ServerResponse, f: StaticFile): void {
    let c = this.cache.get(f.file);
    if (!c) {
      let body: Buffer;
      try {
        body = fs.readFileSync(f.file);
      } catch {
        throw new HttpError(404, "NOT_FOUND", "not found");
      }
      const zip = /text|javascript|json|svg|manifest/.test(f.type) && body.length > 1024;
      c = { body, gz: zip ? zlib.gzipSync(body, { level: 9 }) : null, etag: `"${crypto.createHash("sha1").update(body).digest("base64url").slice(0, 20)}"` };
      if (f.immutable) this.cache.set(f.file, c);
    }
    const headers: Record<string, string> = { ...baseHeaders, "Content-Type": f.type, ETag: c.etag, "Cache-Control": f.immutable ? "public, max-age=31536000, immutable" : "no-cache" };
    if (f.type.startsWith("text/html")) headers["Content-Security-Policy"] = PAGE_CSP;
    if (req.headers["if-none-match"] === c.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const gz = c.gz && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    const out = gz ? c.gz! : c.body;
    if (c.gz) headers["Vary"] = "Accept-Encoding";
    if (gz) headers["Content-Encoding"] = "gzip";
    headers["Content-Length"] = String(out.length);
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : out);
  }

  // ---------------------------------------------------------------- SSE

  private wants(s: Stream, e: HubEntry): boolean {
    return e.sessionId === null || s.focus.has(e.sessionId);
  }

  private write(s: Stream, frame: string): void {
    try {
      s.res.write(frame);
    } catch {
      return this.drop(s);
    }
    // A reader that stopped reading reconnects with Last-Event-ID instead of us buffering forever.
    if (s.res.writableLength > MAX_BACKLOG) this.drop(s);
  }

  private drop(s: Stream): void {
    if (!this.streams.delete(s)) return;
    clearInterval(s.ping);
    this.svc.setFocus([], [...s.focus]);
    try {
      s.res.destroy();
    } catch {}
  }

  private deliver(e: HubEntry): void {
    for (const s of this.streams) if (this.wants(s, e)) this.write(s, e.frame);
  }

  private openStream({ req, res, url }: Ctx): void {
    const device = this.device(req);
    const hub = this.svc.hub;
    const header = req.headers["last-event-id"];
    const posText = String(header !== undefined && header !== "" ? header : (url.searchParams.get("after") ?? ""));
    const after = /^\d{1,15}$/.test(posText) ? Number(posText) : null;
    const plan = hub.replay(after, url.searchParams.get("instance"));
    const focus = new Set((url.searchParams.get("focus") ?? "").split(",").filter((x) => ID_RE.test(x)).slice(0, 4));

    const mine = [...this.streams].filter((s) => s.deviceId === device.id);
    for (const s of mine.slice(0, Math.max(0, mine.length - MAX_STREAMS_PER_DEVICE + 1))) this.drop(s);
    if (this.streams.size >= MAX_STREAMS) this.drop(this.streams.values().next().value!);

    res.writeHead(200, { ...baseHeaders, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const s: Stream = { id: crypto.randomUUID(), deviceId: device.id, res, focus, ping: setInterval(() => this.write(s, `event: ping\ndata: ${Date.now()}\n\n`), SSE_PING_MS) };
    s.ping.unref();
    const hello = { instanceId: hub.instanceId, seq: hub.seq, streamId: s.id, replay: plan.mode, reason: plan.reason ?? null, focus: [...focus], now: Date.now() };
    res.write(`retry: 3000\nid: ${plan.mode === "replay" ? after : hub.seq}\nevent: hello\ndata: ${JSON.stringify(hello)}\n\n`);
    for (const e of plan.entries) if (this.wants(s, e)) res.write(e.frame);
    this.streams.add(s);
    this.svc.setFocus([...focus], []);
    req.on("close", () => this.drop(s));
    res.on("error", () => this.drop(s));
  }

  // ---------------------------------------------------------------- routes

  private routes(): void {
    const r = this.router;
    const svc = this.svc;

    r.get("/healthz", ({ res }) => sendJson(res, 200, { ok: true, hc: svc.herdr.ready, bridges: svc.bridges.conns.size }));

    r.post("/api/pair", async ({ req, res }) => {
      const body = await readJson(req);
      const { device, credential } = svc.auth.pair(body.code, body.deviceName, req.headers["user-agent"]);
      log(`device paired: ${device.id}`);
      sendJson(res, 200, { device: { id: device.id, name: device.name } }, { "Set-Cookie": svc.auth.cookieFor(credential) });
    });

    r.get("/api/me", ({ req, res }) => {
      const d = this.device(req);
      sendJson(res, 200, { device: { id: d.id, name: d.name, createdAt: d.createdAt }, server: { instanceId: svc.hub.instanceId, now: Date.now() }, pushKey: svc.push.publicKey });
    });

    r.post("/api/logout", ({ req, res }) => {
      const d = this.device(req);
      svc.auth.remove(d.id);
      svc.push.dropDevice(d.id);
      for (const s of [...this.streams]) if (s.deviceId === d.id) this.drop(s);
      sendJson(res, 200, { ok: true }, { "Set-Cookie": svc.auth.clearCookie() });
    });

    r.get("/api/tree", ({ req, res }) => {
      this.device(req);
      sendBig(req, res, svc.tree());
    });

    // Keep search text out of request URLs and access logs.
    r.post("/api/search", async ({ req, res }) => {
      this.device(req);
      const body = await readJson(req, 2048);
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (query.replace(/\s/g, "").length < 2 || query.length > 100 || query.split(/\s+/).length > 8) {
        throw new HttpError(400, "BAD_QUERY", "正文搜索需要 2–100 个字符，最多 8 个关键词");
      }
      sendBig(req, res, await svc.search.find(query, svc.tree().projects));
    });

    r.get("/api/events", (ctx) => this.openStream(ctx));

    r.get("/api/sessions/:id/entries", async ({ req, res, url, params }) => {
      this.device(req);
      await svc.prepareHistory(params.id);
      const before = url.searchParams.get("before");
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const page = svc.page(params.id, before && ID_RE.test(before) ? before : null, limit);
      if (!page) throw new HttpError(404, "SESSION_NOT_FOUND", "找不到这个会话的记录");
      sendBig(req, res, page);
    });

    r.get("/api/sessions/:id/turns", async ({ req, res, params }) => {
      this.device(req);
      await svc.prepareHistory(sid(params));
      const turns = svc.turns(sid(params));
      if (!turns) throw new HttpError(404, "SESSION_NOT_FOUND", "找不到这个会话的记录");
      sendBig(req, res, { turns });
    });

    r.get("/api/sessions/:id/entries/:entryId", ({ req, res, params }) => {
      this.device(req);
      const e = svc.entryFull(params.id, params.entryId);
      if (!e) throw new HttpError(404, "ENTRY_NOT_FOUND", "找不到这条记录");
      sendBig(req, res, e);
    });

    r.get("/api/sessions/:id/entries/:entryId/images/:index", async ({ req, res, params }) => {
      this.device(req);
      const image = /^\d{1,3}$/.test(params.index) && await svc.userImage(params.id, params.entryId, Number(params.index));
      if (!image) throw new HttpError(404, "IMAGE_NOT_FOUND", "图片不可用");
      res.writeHead(200, { ...baseHeaders, "Content-Type": image.mimeType, "Content-Length": image.bytes.length });
      res.end(image.bytes);
    });

    for (const kind of ["image", "file"] as const) {
      const route = kind === "image" ? "markdown-images" : "files";
      r.get(`/api/sessions/:id/entries/:entryId/${route}/:block/:offset`, async ({ req, res, params }) => {
        this.device(req);
        if (!ID_RE.test(params.id) || !ID_RE.test(params.entryId) || !/^\d{1,5}$/.test(params.block) || !/^\d{1,7}$/.test(params.offset)) {
          throw new HttpError(400, "BAD_PREVIEW", "预览参数无效");
        }
        const asset = await svc.replyAsset(params.id, params.entryId, Number(params.block), Number(params.offset), kind);
        if (!asset) throw new HttpError(404, "NO_REFERENCE", "该位置没有可预览的本地文件引用");
        if ("bytes" in asset) {
          res.writeHead(200, { ...baseHeaders, "Content-Type": asset.mimeType, "Content-Length": asset.bytes.length });
          res.end(asset.bytes);
        } else sendJson(res, 200, asset);
      });
    }

    r.get("/api/sessions/:id/live", ({ req, res, params }) => {
      this.device(req);
      const info = svc.liveInfos().sessions.get(params.id) ?? null;
      sendJson(res, 200, { sessionId: params.id, terminal: info, bridge: svc.live.snapshot(params.id), queue: svc.queue.view(params.id), seq: svc.hub.seq });
    });

    // ---- M2: actions
    const sid = (params: Record<string, string>) => {
      if (!ID_RE.test(params.id)) throw new HttpError(400, "BAD_ID", "无效的会话 ID");
      return params.id;
    };
    const messageId = (value: unknown) => {
      if (typeof value !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(value)) throw new HttpError(400, "BAD_CLIENT_ID", "无效的消息 ID");
      return value;
    };
    r.get("/api/sessions/:id/question", async ({ req, res, params }) => {
      this.device(req);
      sendJson(res, 200, await svc.agyQuestion(sid(params)));
    });
    r.post("/api/sessions/:id/question", async ({ req, res, params }) => {
      this.device(req);
      const body = await readJson(req, 8192);
      if (typeof body?.token !== "string") throw new HttpError(400, "BAD_ANSWER", "缺少题目");
      const previous = body.action === "previous";
      if (previous ? body.selected !== undefined || body.text !== undefined : body.action !== undefined || !Array.isArray(body.selected)) {
        throw new HttpError(400, "BAD_ANSWER", "无效的答题操作");
      }
      sendJson(res, 200, await svc.agyQuestion(sid(params), previous ? { token: body.token, previous: true } :
        { token: body.token, selected: body.selected, text: body.text ?? "" }));
    });
    r.get("/api/sessions/:id/commands", async ({ req, res, params }) => {
      this.device(req);
      sendJson(res, 200, await svc.commands(sid(params)));
    });
    r.post("/api/sessions/:id/send", async ({ req, res, params }) => {
      this.device(req);
      const body = await readJson(req, 2 * 1024 * 1024);
      const images = parsePhotos(body.images);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim() && !images.length) throw new HttpError(400, "EMPTY", "消息不能为空");
      if (text.length > 100_000) throw new HttpError(413, "TOO_LONG", "消息太长");
      const cid = messageId(body.clientMessageId);
      const deliverAs = body.deliverAs === "steer" || body.deliverAs === "followUp" ? body.deliverAs : undefined;
      const id = sid(params);
      const result = await svc.send(id, text, cid, deliverAs, images);
      sendJson(res, 200, { ...result, queue: svc.queue.view(id) });
    });
    r.post("/api/sessions/:id/queue/:cid/:action", async ({ req, res, params }) => {
      this.device(req);
      const id = sid(params);
      const cid = messageId(params.cid);
      if (params.action === "steer") await svc.queue.deliver(id, cid, true);
      else if (params.action === "discard") svc.queue.discard(id, cid);
      else throw new HttpError(400, "BAD_ACTION", "未知队列操作");
      sendJson(res, 200, { ok: true, queue: svc.queue.view(id) });
    });
    r.post("/api/sessions/:id/entries/:entryId/branch", async ({ req, res, params }) => {
      this.device(req);
      const { action, leafId, previous = false } = await readJson(req, 1024);
      if (!ID_RE.test(params.entryId) || typeof leafId !== "string" || !ID_RE.test(leafId) ||
          (action !== "fork" && action !== "rewind") || typeof previous !== "boolean" || (action === "fork" && previous)) {
        throw new HttpError(400, "BAD_BRANCH", "无效的分支操作");
      }
      sendJson(res, 200, await svc.branch(sid(params), params.entryId, leafId, action, previous));
    });
    r.post("/api/sessions/:id/abort", async ({ req, res, params }) => {
      this.device(req);
      sendJson(res, 200, await svc.abort(sid(params)));
    });
    r.post("/api/sessions/:id/resume", async ({ req, res, params }) => {
      this.device(req);
      sendJson(res, 200, await svc.resume(sid(params)));
    });
    r.get("/api/sessions/:id/models", async ({ req, res, params }) => {
      this.device(req);
      sendJson(res, 200, await svc.models(sid(params)));
    });
    r.post("/api/sessions/:id/model", async ({ req, res, params }) => {
      this.device(req);
      const body = await readJson(req);
      if (typeof body.provider !== "string" || typeof body.modelId !== "string") throw new HttpError(400, "BAD_MODEL", "缺少模型");
      sendJson(res, 200, await svc.setModel(sid(params), body.provider, body.modelId, body.token));
    });
    r.post("/api/projects/new", async ({ req, res }) => {
      this.device(req);
      const body = await readJson(req);
      if (typeof body.projectKey !== "string") throw new HttpError(400, "BAD_PROJECT", "缺少项目");
      const folderId = typeof body.folderId === "string" && ID_RE.test(body.folderId) ? body.folderId : null;
      sendJson(res, 200, await svc.newSession(body.projectKey, folderId, body.sessionId));
    });

    // ---- M3: organization
    r.post("/api/org/op", async ({ req, res }) => {
      this.device(req);
      const body = await readJson(req);
      sendJson(res, 200, await svc.orgOp(body.op));
    });

    // ---- M2: terminal view
    r.post("/api/terminals/shell", async ({ req, res }) => {
      const device = this.device(req);
      await readJson(req, 256);
      sendJson(res, 200, await svc.serverShell(device.id));
    });
    const addr = (params: Record<string, string>) => {
      if (!/^[A-Za-z0-9._/-]{1,100}$/.test(params.address)) throw new HttpError(400, "BAD_TERMINAL", "无效的终端地址");
      return params.address;
    };
    r.get("/api/terminals/:address/stream", ({ req, res, params }) => {
      this.device(req);
      const address = addr(params);
      res.writeHead(200, { ...baseHeaders, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write("retry: 5000\n\n");
      const write = (event: string, data: unknown) => {
        if (res.writableLength > MAX_BACKLOG) return res.destroy();
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      let stream: ReturnType<typeof svc.openTerminal> | null = null;
      try {
        stream = svc.openTerminal(address, {
          info: (cols, rows) => write("info", { cols, rows }),
          data: (chunk) => write("data", chunk.toString("base64")),
          end: (reason) => {
            write("end", { reason });
            res.end();
          },
        });
      } catch (e) {
        write("end", { reason: String((e as Error).message) });
        return res.end();
      }
      const ping = setInterval(() => write("ping", Date.now()), SSE_PING_MS);
      ping.unref();
      req.on("close", () => {
        clearInterval(ping);
        if (stream) svc.closeTerminal(stream);
      });
    });
    r.post("/api/terminals/:address/keys", async ({ req, res, params }) => {
      this.device(req);
      const body = await readJson(req);
      const keys = Array.isArray(body.keys) ? body.keys.filter((k: unknown) => typeof k === "string" && KEY_RE.test(k)).slice(0, 20) : [];
      if (!keys.length) throw new HttpError(400, "BAD_KEYS", "无效的按键");
      sendJson(res, 200, await svc.terminalKeys(addr(params), keys));
    });
    r.post("/api/terminals/:address/send", async ({ req, res, params }) => {
      this.device(req);
      const body = await readJson(req);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text || text.length > 100_000) throw new HttpError(400, "BAD_TEXT", "无效的文字");
      sendJson(res, 200, await svc.terminalSend(addr(params), text));
    });

    r.get("/api/push/key", ({ req, res }) => {
      this.device(req);
      sendJson(res, 200, { publicKey: svc.push.publicKey });
    });
    r.post("/api/push/subscribe", async ({ req, res }) => {
      const d = this.device(req);
      const body = await readJson(req);
      svc.push.subscribe(d.id, body.subscription);
      sendJson(res, 200, { ok: true });
    });
    r.post("/api/push/unsubscribe", async ({ req, res }) => {
      const d = this.device(req);
      const body = await readJson(req);
      svc.push.unsubscribe(d.id, typeof body.endpoint === "string" ? body.endpoint : undefined);
      sendJson(res, 200, { ok: true });
    });
    r.post("/api/push/test", async ({ req, res }) => {
      const d = this.device(req);
      const sent = await svc.push.send({ title: "herdr-mobile", body: "推送测试", url: "/", tag: "test" }, d.id);
      sendJson(res, 200, { sent, lastError: svc.push.lastError });
    });
  }
}
