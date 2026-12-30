// Live state reported by bridges, per pi session: running, open dialog,
// the assistant message being streamed and running tools. Publishes
// session-scoped hub events; the persisted transcript comes from the jsonl.

import type { Hub } from "./hub.ts";

const LIVE_TEXT_LIMIT = 512 * 1024;

export interface StreamBlock {
  kind: string;
  text?: string;
  id?: string;
  name?: string;
}
export interface SessionLive {
  sessionId: string;
  terminal: string | null;
  running: boolean;
  /** A final reply is not complete until agent_settled. */
  answered?: boolean;
  completedAt?: number;
  prompt: { kind: string | null; title: string | null; since: number } | null;
  stream: { mid: string; blocks: StreamBlock[]; model: string | null; startedAt: number } | null;
  tools: Map<string, { toolCallId: string; name: string; args: string; output: string; truncated: boolean; startedAt: number }>;
  model: { provider: string; id: string; name?: string; imageInput?: boolean } | null;
  thinkingLevel: string | null;
  /** Steers accepted by pi but not yet in the transcript (it inserts them after the current tools). */
  steers: Array<{ id: string; text: string; images: number; since: number }>;
  updatedAt: number;
}

export class LiveState {
  hub: Hub;
  sessions = new Map<string, SessionLive>();
  /** Called after events that mean "the transcript file just grew" (message_end and friends). */
  onPersisted: (sessionId: string) => void = () => {};
  onChange: (sessionId: string, what: "run" | "prompt") => void = () => {};

  constructor(hub: Hub) {
    this.hub = hub;
  }

  get(sessionId: string): SessionLive {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { sessionId, terminal: null, running: false, prompt: null, stream: null, tools: new Map(), model: null, thinkingLevel: null, steers: [], updatedAt: Date.now() };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  hello(sessionId: string, terminal: string, model: SessionLive["model"], thinkingLevel: string | null, idle: boolean): void {
    const s = this.get(sessionId);
    s.terminal = terminal;
    s.model = model;
    s.thinkingLevel = thinkingLevel;
    s.running = !idle;
    s.answered = false;
    s.completedAt = undefined;
    if (idle) s.steers = [];
    s.updatedAt = Date.now();
    this.hub.publish("run", this.runOf(s), sessionId);
  }

  /** pi accepted a steer; show it until the message reaches the transcript. */
  addSteer(sessionId: string, id: string, text: string, images: number): void {
    const s = this.get(sessionId);
    if (!s.steers.some((x) => x.id === id)) s.steers.push({ id, text: text.slice(-4096), images, since: Date.now() });
    this.hub.publish("run", this.runOf(s), sessionId);
  }

  /** The bridge went away: whatever was streaming will not finish here. */
  closed(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const hadPrompt = Boolean(s.prompt);
    s.terminal = null;
    s.prompt = null;
    s.running = false;
    s.steers = [];
    if (s.stream) this.hub.publish("stream", { sessionId, op: "end", mid: s.stream.mid, lost: true }, sessionId);
    s.stream = null;
    for (const id of s.tools.keys()) this.hub.publish("tool", { sessionId, op: "end", toolCallId: id, lost: true }, sessionId);
    s.tools.clear();
    this.hub.publish("run", this.runOf(s), sessionId);
    if (hadPrompt) this.onChange(sessionId, "prompt");
    this.onChange(sessionId, "run");
  }

  runOf(s: SessionLive) {
    return { sessionId: s.sessionId, running: s.running, prompt: s.prompt, model: s.model, thinkingLevel: s.thinkingLevel, steers: s.steers };
  }

  snapshot(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return { ...this.runOf(s), terminal: s.terminal, stream: s.stream, tools: [...s.tools.values()] };
  }

  event(sessionId: string, msg: any): void {
    const s = this.get(sessionId);
    s.updatedAt = Date.now();
    const pub = (event: string, data: object) => this.hub.publish(event, { sessionId, ...data }, sessionId);
    switch (msg.type) {
      case "agent_start":
        s.answered = false;
        s.completedAt = undefined;
        if (!s.running) {
          s.running = true;
          pub("run", this.runOf(s));
          this.onChange(sessionId, "run");
        }
        return;
      case "agent_settled":
        if (msg.aborted) s.answered = false;
        if (!s.answered) s.completedAt = undefined;
        else s.completedAt ??= Number.isSafeInteger(msg.ts) && msg.ts > 0 ? msg.ts : s.updatedAt;
        s.running = false;
        s.stream = null;
        s.tools.clear();
        s.steers = [];
        pub("run", this.runOf(s));
        this.onChange(sessionId, "run");
        return;
      case "message_start":
        if (msg.role === "assistant" && typeof msg.mid === "string") {
          s.stream = { mid: msg.mid, blocks: [], model: msg.model ?? null, startedAt: Date.now() };
          pub("stream", { op: "start", mid: msg.mid, model: msg.model ?? null });
        }
        return;
      case "message_update": {
        if (!s.stream || s.stream.mid !== msg.mid || !Array.isArray(msg.deltas)) return;
        const deltas = [];
        for (const d of msg.deltas) {
          const i = Number(d?.i);
          if (!Number.isInteger(i) || i < 0 || i > 1000) continue;
          const kind = String(d.kind ?? "");
          const b = (s.stream.blocks[i] ??= { kind });
          if (kind === "toolCall") {
            b.kind = kind;
            b.id = String(d.id ?? "");
            b.name = String(d.name ?? "");
            deltas.push({ i, kind, id: b.id, name: b.name });
            continue;
          }
          const text = typeof d.text === "string" ? d.text : "";
          let next = d.set || b.kind !== kind ? text : (b.text ?? "") + text;
          if (next.length > LIVE_TEXT_LIMIT) next = next.slice(-LIVE_TEXT_LIMIT);
          b.text = next;
          b.kind = kind;
          deltas.push({ i, kind, text, ...(d.set ? { set: true } : {}) });
        }
        if (deltas.length) pub("stream", { op: "delta", mid: msg.mid, deltas });
        return;
      }
      case "message_end": {
        if (msg.role === "assistant") s.answered = msg.stopReason === "stop" && !msg.errorMessage;
        // Persisted entries first, then the end of the live copy, so the phone never shows a gap.
        this.onPersisted(sessionId);
        if (msg.role === "assistant" && s.stream && s.stream.mid === msg.mid) {
          s.stream = null;
          pub("stream", { op: "end", mid: msg.mid, stopReason: msg.stopReason ?? null, error: msg.errorMessage ?? null });
        }
        if (msg.role === "user" && s.steers.length) {
          // Only now is the message in the transcript. message_start fires earlier, while pi waits for the turn.
          const at = s.steers.findIndex((x) => x.text === msg.text && (!msg.images || x.images === msg.images));
          if (at >= 0) {
            s.steers.splice(at, 1);
            pub("run", this.runOf(s));
          }
        }
        return;
      }
      case "tool_execution_start": {
        const id = String(msg.toolCallId ?? "");
        if (!id) return;
        const t = { toolCallId: id, name: String(msg.toolName ?? ""), args: String(msg.args?.json ?? ""), output: "", truncated: false, startedAt: Date.now() };
        s.tools.set(id, t);
        pub("tool", { op: "start", ...t });
        return;
      }
      case "tool_execution_update": {
        const t = s.tools.get(String(msg.toolCallId ?? ""));
        if (!t) return;
        t.output = String(msg.output ?? "");
        t.truncated = Boolean(msg.truncated);
        pub("tool", { op: "update", toolCallId: t.toolCallId, output: t.output, truncated: t.truncated });
        return;
      }
      case "tool_execution_end": {
        const id = String(msg.toolCallId ?? "");
        s.tools.delete(id);
        pub("tool", { op: "end", toolCallId: id, isError: Boolean(msg.isError), durationMs: msg.durationMs ?? null });
        return;
      }
      case "ui_prompt_start":
        s.prompt = { kind: msg.kind ?? null, title: msg.title ?? null, since: Date.now() };
        pub("run", this.runOf(s));
        this.onChange(sessionId, "prompt");
        return;
      case "ui_prompt_end":
        s.prompt = null;
        pub("run", this.runOf(s));
        this.onChange(sessionId, "prompt");
        return;
      case "model_select":
        s.model = msg.model ?? null;
        pub("run", this.runOf(s));
        return;
      case "thinking_level_select":
        s.thinkingLevel = msg.level ?? null;
        pub("run", this.runOf(s));
        return;
      case "turn_end":
      case "session_compact":
        this.onPersisted(sessionId);
        return;
      default:
        return;
    }
  }
}
