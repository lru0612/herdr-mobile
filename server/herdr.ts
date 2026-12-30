// Live view of herdr-core: terminals (from one events subscription) and the
// herdr-app document (re-read on every doc event). Read-only.

import { EventEmitter } from "node:events";
import { HcConnection } from "./hc.ts";
import { log } from "./log.ts";

export interface Terminal {
  address: string;
  state?: string;
  status?: { app?: string; state?: string } | string | null;
  labels?: Record<string, string>;
  argv?: string[];
  foreground?: { argv?: string[]; name?: string; pid?: number; cwd?: string } | null;
  cwd?: string;
  cols?: number;
  rows?: number;
  title?: string;
  turn?: number;
  created_ms?: number;
  status_ms?: number | null;
  [k: string]: unknown;
}

/**
 * Events: "terminals" (address | null for all), "doc" (name).
 */
export class HerdrState extends EventEmitter {
  rpc: HcConnection;
  sub: HcConnection;
  terminals = new Map<string, Terminal>();
  herdrApp: { value: any; version: number } = { value: null, version: 0 };
  watchedDocs: Set<string>;

  constructor(bin: string, watchedDocs: string[] = ["herdr-app"]) {
    super();
    this.watchedDocs = new Set(watchedDocs);
    this.rpc = new HcConnection({ bin, name: "rpc" });
    this.rpc.on("up", (h) => {
      log(`hc rpc up: core ${h?.core?.name} generation ${h?.generation} version ${h?.version}`);
      void this.refreshDoc("herdr-app");
    });
    // An unfiltered subscription hears every terminal and every document (M0).
    this.sub = new HcConnection({
      bin,
      name: "events",
      subscribe: {
        params: {},
        onSnapshot: (r) => {
          this.terminals.clear();
          for (const t of r?.terminals ?? []) this.terminals.set(t.address, t);
          this.emit("terminals", null);
          if (this.rpc.ready) void this.refreshDoc("herdr-app");
        },
        onEvent: (method, params) => this.onEvent(method, params),
      },
    });
  }

  start(): void {
    this.rpc.start();
    this.sub.start();
  }

  close(): void {
    this.rpc.close();
    this.sub.close();
  }

  // hc serializes calls per connection. An attachment paste waits up to five
  // seconds for the turn that the next (caption) send will start.
  async pasteMedia(address: string, paths: string[]) {
    const paste = new HcConnection({ bin: this.rpc.opts.bin, name: "media" });
    paste.start();
    try {
      return await paste.call("terminal.send", { terminal: address, text: paths.join(" ") }, 90_000);
    } finally { paste.close(); }
  }

  get ready(): boolean {
    return this.rpc.ready && this.sub.ready;
  }

  call(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    return this.rpc.call(method, params, timeoutMs);
  }

  async refreshDoc(name: string): Promise<void> {
    if (name !== "herdr-app") {
      this.emit("doc", name);
      return;
    }
    try {
      const doc = await this.rpc.call("doc.get", { name });
      if (doc.version !== this.herdrApp.version || this.herdrApp.value === null) {
        this.herdrApp = doc;
        this.emit("doc", name);
      }
    } catch (e) {
      log(`doc.get ${name} failed:`, String((e as Error).message));
    }
  }

  private async refetch(address: string): Promise<void> {
    try {
      const t = await this.rpc.call("terminal.get", { terminal: address });
      if (t?.address) {
        this.terminals.set(t.address, t);
        this.emit("terminals", t.address);
      }
    } catch (e) {
      // not_found: it is gone
      if (this.terminals.delete(address)) this.emit("terminals", address);
    }
  }

  onEvent(method: string, params: any): void {
    if (method === "missed") {
      log("hc events: missed, reloading terminal list");
      this.rpc
        .call("terminal.list", {})
        .then((r) => {
          const list = Array.isArray(r) ? r : (r?.terminals ?? []);
          this.terminals.clear();
          for (const t of list) this.terminals.set(t.address, t);
          this.emit("terminals", null);
        })
        .catch(() => {});
      void this.refreshDoc("herdr-app");
      return;
    }
    if (method !== "event" || !params) return;
    const { type, terminal: address, data = {} } = params;
    if (type === "doc") {
      if (this.watchedDocs.has(data.name)) void this.refreshDoc(data.name);
      return;
    }
    if (typeof address !== "string") return;
    const t = this.terminals.get(address);
    switch (type) {
      case "created":
        this.terminals.set(address, { ...data, address });
        this.emit("terminals", address);
        return;
      case "removed":
        if (this.terminals.delete(address)) this.emit("terminals", address);
        return;
      case "status":
        if (t) {
          t.status = data.status ?? null;
          t.status_ms = data.status_ms ?? null;
          this.emit("terminals", address);
        }
        return;
      case "turn":
        if (t) {
          t.turn = data.turn;
          this.emit("terminals", address);
        }
        return;
      case "foreground":
        if (t) {
          t.foreground = data;
          this.emit("terminals", address);
        }
        return;
      case "title":
      case "size":
      case "labels":
      case "keep":
        if (t) {
          Object.assign(t, data);
          this.emit("terminals", address);
        } else void this.refetch(address);
        return;
      default:
        // finished, lost, restarted, and anything new: ask for the whole record
        void this.refetch(address);
    }
  }
}
