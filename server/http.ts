// Small HTTP helpers: a route table, JSON bodies, SSE streams.

import http from "node:http";

export class HttpError extends Error {
  status: number;
  code: string;
  terminal?: string;
  constructor(status: number, code: string, message: string, terminal?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.terminal = terminal;
  }
}

export type Ctx = { req: http.IncomingMessage; res: http.ServerResponse; url: URL; params: Record<string, string> };
export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

const MAX_JSON_BYTES = 256 * 1024;

export const baseHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

export class Router {
  routes: Array<{ method: string; re: RegExp; keys: string[]; handler: Handler }> = [];

  add(method: string, pattern: string, handler: Handler): void {
    const keys: string[] = [];
    const re = new RegExp(
      "^" +
        pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:(\w+)/g, (_m, k) => {
          keys.push(k);
          return "([^/]+)";
        }) +
        "$",
    );
    this.routes.push({ method, re, keys, handler });
  }
  get(p: string, h: Handler) {
    this.add("GET", p, h);
  }
  post(p: string, h: Handler) {
    this.add("POST", p, h);
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
    for (const r of this.routes) {
      if (r.method !== method && !(method === "HEAD" && r.method === "GET")) continue;
      const m = r.re.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(m[i + 1]);
        } catch {
          params[k] = m[i + 1];
        }
      });
      return { handler: r.handler, params };
    }
    return null;
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(text)), ...headers });
  res.end(text);
}

export function readJson(req: http.IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") {
      req.resume();
      return reject(new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "body must be JSON"));
    }
    let size = 0;
    const chunks: Buffer[] = [];
    let failed = false;
    req.on("data", (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > maxBytes) {
        failed = true;
        reject(new HttpError(413, "TOO_LARGE", "body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch {
        reject(new HttpError(400, "BAD_JSON", "body is not a JSON object"));
      }
    });
    req.on("error", reject);
  });
}

export function sendError(res: http.ServerResponse, e: unknown, onInternal?: (e: unknown) => void): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {}
    return;
  }
  if (e instanceof HttpError) return sendJson(res, e.status, { error: { code: e.code, message: e.message, terminal: e.terminal } });
  onInternal?.(e);
  sendJson(res, 500, { error: { code: "INTERNAL", message: "internal error" } });
}

/** Open an SSE response. Returns a writer; heartbeats every 15 s. */
export function openSse(req: http.IncomingMessage, res: http.ServerResponse, onClose: () => void) {
  res.writeHead(200, {
    ...baseHeaders,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 3000\n\n");
  const ping = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {}
  }, 15000);
  ping.unref();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    onClose();
  };
  req.on("close", close);
  res.on("error", close);
  return {
    send(event: string, data: unknown, id?: number | string) {
      if (closed) return;
      // A reader that stopped reading reconnects with Last-Event-ID instead of us buffering forever.
      if (res.writableLength > 8 * 1024 * 1024) {
        res.destroy();
        return close();
      }
      res.write(`${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    raw(frame: string) {
      if (closed) return;
      if (res.writableLength > 8 * 1024 * 1024) {
        res.destroy();
        return close();
      }
      res.write(frame);
    },
    get closed() {
      return closed;
    },
  };
}
