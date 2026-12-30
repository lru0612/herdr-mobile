// Unix socket the pi bridge extensions connect to. One line of JSON per
// message. Up: hello, event, ack. Down: cmd (answered by ack with the same id).

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { log } from "./log.ts";

const MAX_LINE = 4 * 1024 * 1024;
const MAX_BACKLOG = 4 * 1024 * 1024;

export interface BridgeHello {
  protocol: number;
  pid: number;
  terminal: string;
  sessionId: string | null;
  sessionFile: string | null;
  sessionName: string | null;
  cwd: string;
  imageMessages: boolean;
  branchActions: boolean;
  canReload: boolean;
  slashCommands: boolean;
  model: { provider: string; id: string; name?: string; imageInput?: boolean } | null;
  thinkingLevel: string | null;
  idle: boolean;
  piVersion: string | null;
}

export interface BridgeConn {
  id: string;
  socket: net.Socket;
  hello: BridgeHello | null;
  connectedAt: number;
  lastEventAt: number;
  events: number;
  bytesIn: number;
}

type Waiter = {
  conn: BridgeConn;
  reload?: BridgeHello;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * Events: "hello" (conn), "event" (conn, msg), "close" (conn).
 */
export class BridgeServer extends EventEmitter {
  sockPath: string;
  server: net.Server | null = null;
  conns = new Map<string, BridgeConn>();
  waiters = new Map<string, Waiter>();

  constructor(sockPath: string) {
    super();
    this.sockPath = sockPath;
  }

  start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.sockPath), { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this.sockPath);
    } catch {}
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket));
      server.on("error", reject);
      server.listen(this.sockPath, () => {
        fs.chmodSync(this.sockPath, 0o600);
        this.server = server;
        log(`bridge socket listening at ${this.sockPath}`);
        resolve();
      });
    });
  }

  stop(): void {
    for (const c of this.conns.values()) c.socket.destroy();
    this.server?.close();
    try {
      fs.unlinkSync(this.sockPath);
    } catch {}
  }

  private accept(socket: net.Socket): void {
    const conn: BridgeConn = { id: crypto.randomUUID(), socket, hello: null, connectedAt: Date.now(), lastEventAt: 0, events: 0, bytesIn: 0 };
    this.conns.set(conn.id, conn);
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk: string) => {
      conn.bytesIn += chunk.length;
      buf += chunk;
      if (buf.length > MAX_LINE) {
        log("bridge line too long, dropping connection");
        socket.destroy();
        return;
      }
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        this.onMessage(conn, msg);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      this.conns.delete(conn.id);
      this.emit("close", conn);
    });
  }

  private onMessage(conn: BridgeConn, msg: any): void {
    if (!msg || typeof msg !== "object") return;
    try {
      if (msg.t === "hello") {
        conn.hello = sanitizeHello(msg);
        this.emit("hello", conn);
        // A reload destroys the old extension. Only its replacement can confirm it.
        if (msg.reason === "reload") {
          const h = conn.hello;
          for (const [id, w] of this.waiters) {
            const old = w.reload;
            if (!old || w.conn === conn || old.pid !== h.pid || old.terminal !== h.terminal || old.sessionId !== h.sessionId) continue;
            this.waiters.delete(id);
            clearTimeout(w.timer);
            w.resolve({ delivered: "reloaded" });
          }
        }
      } else if (msg.t === "event" && typeof msg.type === "string") {
        conn.events += 1;
        conn.lastEventAt = Date.now();
        this.emit("event", conn, msg);
      } else if (msg.t === "ack" && typeof msg.id === "string") {
        const w = this.waiters.get(msg.id);
        if (!w || w.conn !== conn || (w.reload && msg.ok)) return;
        this.waiters.delete(msg.id);
        clearTimeout(w.timer);
        if (msg.ok) w.resolve(msg);
        else w.reject(new Error(String(msg.error ?? "bridge refused")));
      }
    } catch (e) {
      log("bridge message handler failed:", String((e as Error)?.message ?? e));
    }
  }

  /** The bridge connection for a terminal address (the newest one wins). */
  byTerminal(terminal: string): BridgeConn | null {
    let best: BridgeConn | null = null;
    for (const c of this.conns.values()) if (c.hello?.terminal === terminal && (!best || c.connectedAt > best.connectedAt)) best = c;
    return best;
  }

  bySession(sessionId: string): BridgeConn | null {
    let best: BridgeConn | null = null;
    for (const c of this.conns.values()) if (c.hello?.sessionId === sessionId && (!best || c.connectedAt > best.connectedAt)) best = c;
    return best;
  }

  command(conn: BridgeConn, cmd: string, args: Record<string, unknown> = {}, timeoutMs = 10000): Promise<any> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      if (conn.socket.destroyed || conn.socket.writableLength > MAX_BACKLOG) return reject(new Error("bridge not writable"));
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`bridge ${cmd} timed out`));
      }, timeoutMs);
      this.waiters.set(id, { conn, reload: cmd === "reload" ? conn.hello ?? undefined : undefined, resolve, reject, timer });
      conn.socket.write(JSON.stringify({ t: "cmd", id, cmd, ...args }) + "\n");
    });
  }
}

function str(v: unknown, max = 4096): string | null {
  return typeof v === "string" ? v.slice(0, max) : null;
}

export function sanitizeHello(m: any): BridgeHello {
  const model = m.model && typeof m.model === "object" ? {
    provider: String(m.model.provider ?? ""), id: String(m.model.id ?? ""), name: str(m.model.name) ?? undefined,
    imageInput: m.imageMessages === true ? m.model.imageInput === true : undefined,
  } : null;
  return {
    imageMessages: m.imageMessages === true,
    branchActions: m.branchActions === true,
    canReload: m.canReload === true,
    slashCommands: m.slashCommands === true,
    protocol: Number(m.protocol) || 0,
    pid: Number(m.pid) || 0,
    terminal: str(m.terminal, 200) ?? "",
    sessionId: str(m.sessionId, 200),
    sessionFile: str(m.sessionFile),
    sessionName: str(m.sessionName, 500),
    cwd: str(m.cwd) ?? "",
    model,
    thinkingLevel: str(m.thinkingLevel, 40),
    idle: m.idle !== false,
    piVersion: str(m.piVersion, 40),
  };
}
