// HTTP and SSE client.

export class ApiError extends Error {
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

/** The company login in front of us expired: a non-JSON answer. Reload to log in again. */
function loginExpired(res: Response): boolean {
  const type = res.headers.get("content-type") ?? "";
  return res.redirected || (!type.includes("application/json") && res.status !== 204);
}

/** Page-relative: the same code works at / and under /herdr-mobile/ behind nginx. */
const rel = (path: string) => path.replace(/^\//, "");

export async function api<T = any>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(rel(path), {
    signal: init.signal,
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: "same-origin",
    cache: "no-store",
  });
  if (res.status === 413 && !res.headers.get("content-type")?.includes("application/json")) throw new ApiError(413, "TOO_LARGE", "消息太大，请减少图片或缩短文字");
  if (res.status >= 500 && !res.headers.get("content-type")?.includes("application/json")) {
    throw new ApiError(res.status, "GATEWAY", "服务暂时不可用，请稍后重试");
  }
  if (loginExpired(res)) {
    location.reload();
    throw new ApiError(res.status, "LOGIN_EXPIRED", "登录已过期，正在重新加载");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? "ERROR", data?.error?.message ?? `HTTP ${res.status}`, data?.error?.terminal);
  return data as T;
}

type Handler = (data: any, event: string) => void;

/**
 * One EventSource for the app. Changing the focused session reopens it with
 * the last seen position, so the hub replays what came in between.
 */
class Events {
  es: EventSource | null = null;
  instance: string | null = null;
  seq: number | null = null;
  focus: string | null = null;
  focusedSession: string | null = null;
  handlers = new Map<string, Set<Handler>>();
  lastSeen = Date.now();
  connected = false;
  private watchdog: number | null = null;
  private statusListeners = new Set<(ok: boolean) => void>();

  on(event: string, fn: Handler): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  onStatus(fn: (ok: boolean) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private setConnected(ok: boolean) {
    if (this.connected === ok) return;
    this.connected = ok;
    for (const fn of this.statusListeners) fn(ok);
  }

  private emit(event: string, data: any) {
    for (const fn of this.handlers.get(event) ?? []) {
      try {
        fn(data, event);
      } catch (e) {
        console.error(e);
      }
    }
  }

  setFocus(sessionId: string | null) {
    if (sessionId === this.focus && this.es) return;
    this.focus = sessionId;
    this.open();
  }

  open() {
    this.es?.close();
    this.focusedSession = null;
    this.lastSeen = Date.now();
    const q = new URLSearchParams();
    if (this.focus) q.set("focus", this.focus);
    if (this.seq !== null) q.set("after", String(this.seq));
    if (this.instance) q.set("instance", this.instance);
    const es = new EventSource(`api/events?${q}`);
    this.es = es;
    const names = ["hello", "ping", "tree", "live", "notify", "entries", "stream", "tool", "run", "queue", "session.reload"];
    for (const name of names) {
      es.addEventListener(name, (ev) => {
        if (this.es !== es) return;
        const me = ev as MessageEvent;
        this.lastSeen = Date.now();
        if (me.lastEventId && /^\d+$/.test(me.lastEventId)) this.seq = Number(me.lastEventId);
        let data: any = null;
        try {
          data = JSON.parse(me.data);
        } catch {
          return;
        }
        if (name === "hello") {
          const changed = this.instance !== null && this.instance !== data.instanceId;
          this.instance = data.instanceId;
          // During replay the hello ID is the last acknowledged event, not the end of the backlog.
          if (data.replay !== "replay") this.seq = data.seq;
          this.focusedSession = data.focus?.[0] ?? null;
          this.setConnected(true);
          if (data.replay === "resync" || changed) this.emit("resync", data);
        }
        this.emit(name, data);
      });
    }
    es.onmessage = () => (this.lastSeen = Date.now());
    es.onerror = () => {
      if (this.es !== es) return;
      this.focusedSession = null;
      this.setConnected(false);
      // CLOSED means the browser gave up (e.g. a 401): try again later ourselves.
      if (es.readyState === EventSource.CLOSED && this.es === es) setTimeout(() => this.es === es && this.open(), 5000);
    };
    // Pings come every 15 s; a silent stream (phone slept, proxy dropped it) is reopened.
    if (this.watchdog === null) {
      this.watchdog = window.setInterval(() => {
        if (Date.now() - this.lastSeen > 45_000) {
          this.lastSeen = Date.now();
          this.open();
        }
      }, 10_000);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && (Date.now() - this.lastSeen > 20_000 || this.es?.readyState !== EventSource.OPEN)) this.open();
      });
    }
  }
}

export const events = new Events();
