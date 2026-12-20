// herdr-core client: a `hc connect` child process speaking JSON-RPC 2.0, one
// message per line. A connection that subscribes to events only streams them
// afterwards (measured in M0), so subscriptions get their own process.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { log } from "./log.ts";

export class RpcError extends Error {
  code: number;
  kind: string | null;
  constructor(code: number, message: string, kind: string | null) {
    super(message);
    this.code = code;
    this.kind = kind;
  }
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export interface HcOptions {
  bin: string;
  name: string;
  /** Called with the subscribe result after every (re)connect. */
  subscribe?: { params: Record<string, unknown>; onSnapshot: (result: any) => void; onEvent: (method: string, params: any) => void };
}

export class HcConnection extends EventEmitter {
  opts: HcOptions;
  child: ChildProcessWithoutNullStreams | null = null;
  pending = new Map<number, Pending>();
  nextId = 1;
  buf = "";
  ready = false;
  closed = false;
  backoff = 1000;
  helloResult: any = null;
  private readyWaiters: Array<() => void> = [];

  constructor(opts: HcOptions) {
    super();
    this.opts = opts;
  }

  start(): void {
    if (this.closed || this.child) return;
    // Without HC_* hc treats us as an outside caller: terminal.send does not wrap
    // the text in <hc from="tN"> (measured in M0).
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HC_")));
    const child = spawn(this.opts.bin, ["connect"], { stdio: ["pipe", "pipe", "pipe"], env });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => log(`hc[${this.opts.name}] stderr:`, chunk.trim().slice(0, 500)));
    child.on("error", (e) => log(`hc[${this.opts.name}] spawn error:`, String(e)));
    child.on("exit", (code, signal) => this.onExit(code, signal));
    child.stdin.on("error", () => {});
    this.rawCall("hello", { generation: 1 }, 15000)
      .then(async (result) => {
        this.helloResult = result;
        if (this.opts.subscribe) {
          const snap = await this.rawCall("events.subscribe", this.opts.subscribe.params, 15000);
          this.opts.subscribe.onSnapshot(snap);
        }
        this.ready = true;
        this.backoff = 1000;
        for (const w of this.readyWaiters.splice(0)) w();
        this.emit("up", result);
      })
      .catch((e) => {
        log(`hc[${this.opts.name}] handshake failed:`, String(e?.message ?? e));
        child.kill();
      });
  }

  close(): void {
    this.closed = true;
    this.child?.kill();
  }

  private onExit(code: number | null, signal: string | null): void {
    const wasReady = this.ready;
    this.child = null;
    this.ready = false;
    this.buf = "";
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("hc connection closed"));
    }
    this.pending.clear();
    if (wasReady) this.emit("down");
    if (this.closed) return;
    log(`hc[${this.opts.name}] exited (code ${code}, signal ${signal}); retry in ${this.backoff} ms`);
    setTimeout(() => this.start(), this.backoff).unref();
    this.backoff = Math.min(this.backoff * 2, 15000);
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        log(`hc[${this.opts.name}] bad line`, line.slice(0, 200));
        continue;
      }
      if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error)) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data?.kind ?? null));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.opts.subscribe?.onEvent(msg.method, msg.params);
      }
    }
  }

  private rawCall(method: string, params: unknown, timeoutMs: number): Promise<any> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("hc not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`hc ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private waitReady(timeoutMs: number): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("hc not connected")), timeoutMs);
      this.readyWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async call(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<any> {
    if (this.opts.subscribe) throw new Error("subscription connections do not take calls");
    await this.waitReady(Math.min(timeoutMs, 10000));
    return this.rawCall(method, params, timeoutMs);
  }
}
