// herdr-mobile bridge: forwards pi events to the herdr-mobile service over a
// unix socket and runs the service's commands (send, abort, models, setModel).
//
// Rules: every handler is wrapped in try/catch and never awaits the network;
// when the service is away, events are dropped (history comes from the jsonl).
// Only active inside a herdr terminal (HC_TERMINAL_ID) in TUI mode.

import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { sessionActions } from "./branches.js";

const PROTOCOL = 1;
const RECONNECT_MS = 2000;
const FLUSH_MS = 80;
const MAX_BACKLOG_BYTES = 1024 * 1024;
const MAX_TOOL_PREVIEW = 16 * 1024;
const MAX_ARGS_BYTES = 8 * 1024;

const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const stateDir = process.env.HERDR_MOBILE_STATE_DIR || path.join(agentDir, "herdr-mobile");
const SOCK = process.env.HERDR_MOBILE_SOCK || path.join(stateDir, "bridge.sock");
const STATS = process.env.HERDR_MOBILE_BRIDGE_STATS === "1";

function piVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fs.realpathSync(process.execPath)), "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

function clip(text, max) {
  const s = typeof text === "string" ? text : "";
  return s.length > max ? { text: s.slice(-max), truncated: true } : { text: s, truncated: false };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text").map((b) => b.text ?? "").join("");
}

function argsPreview(args) {
  try {
    const s = JSON.stringify(args ?? {});
    return s.length > MAX_ARGS_BYTES ? { json: s.slice(0, MAX_ARGS_BYTES), truncated: true } : { json: s, truncated: false };
  } catch {
    return { json: "{}", truncated: true };
  }
}

function modelRef(m) {
  return m ? {
    provider: m.provider, id: m.id, name: m.name ?? m.id, reasoning: Boolean(m.reasoning),
    imageInput: m.input?.includes("image") === true,
  } : null;
}

export default function herdrMobileBridge(pi, SessionManager) {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal) return;

  let ctx = null;
  let sock = null;
  let connected = false;
  let timer = null;
  let stopped = true;
  let inbuf = "";

  // Streaming state for the current assistant message.
  let msgSeq = 0;
  let live = null; // { mid, sent: Map<index, {kind, len}>, pending: event|null, flushTimer }
  const stats = { updates: 0, sentBytes: 0, dropped: 0, samples: [] };

  function write(obj) {
    if (!connected || !sock) return false;
    try {
      if (sock.writableLength > MAX_BACKLOG_BYTES) {
        stats.dropped += 1;
        return false;
      }
      const line = JSON.stringify(obj) + "\n";
      stats.sentBytes += line.length;
      sock.write(line);
      return true;
    } catch {
      return false;
    }
  }

  function safe(fn, always = false) {
    return (event, c) => {
      try {
        if (c && !stopped) ctx = c;
        if (always || !stopped) fn(event ?? {}, c);
      } catch {
        // never let the bridge break pi
      }
    };
  }

  function hello(reason) {
    if (!ctx) return;
    let sessionId = null;
    let sessionFile = null;
    let sessionName = null;
    try {
      sessionId = ctx.sessionManager.getSessionId() ?? null;
      sessionFile = ctx.sessionManager.getSessionFile() ?? null;
      sessionName = ctx.sessionManager.getSessionName?.() ?? null;
    } catch {}
    let idle = true;
    try {
      idle = ctx.isIdle();
    } catch {}
    write({
      t: "hello",
      protocol: PROTOCOL,
      imageMessages: true,
      branchActions: Boolean(action),
      canReload: Boolean(action),
      slashCommands: typeof ctx.compact === "function",
      reason,
      pid: process.pid,
      terminal,
      sessionId,
      sessionFile,
      sessionName,
      cwd: ctx.cwd ?? process.cwd(),
      model: modelRef(ctx.model),
      thinkingLevel: (() => {
        try {
          return pi.getThinkingLevel();
        } catch {
          return null;
        }
      })(),
      idle,
      piVersion: piVersion(),
    });
  }

  function emit(type, data = {}) {
    write({ t: "event", type, ts: Date.now(), ...data });
  }

  function connect(reason) {
    if (stopped || sock) return;
    let s;
    try {
      s = net.connect(SOCK);
    } catch {
      schedule();
      return;
    }
    sock = s;
    s.setEncoding("utf8");
    s.on("connect", () => {
      connected = true;
      hello(reason);
    });
    s.on("data", (chunk) => {
      inbuf += chunk;
      if (inbuf.length > 4 * MAX_BACKLOG_BYTES) inbuf = "";
      let nl;
      while ((nl = inbuf.indexOf("\n")) >= 0) {
        const line = inbuf.slice(0, nl);
        inbuf = inbuf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        handleCommand(msg);
      }
    });
    const drop = () => {
      if (sock !== s) return;
      sock = null;
      connected = false;
      inbuf = "";
      schedule();
    };
    s.on("error", () => {});
    s.on("close", drop);
  }

  function schedule() {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, RECONNECT_MS);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    timer = null;
    if (live?.flushTimer) clearTimeout(live.flushTimer);
    live = null;
    try {
      sock?.end();
    } catch {}
    sock = null;
    connected = false;
  }

  // ---------------------------------------------------------------- commands

  function ack(id, ok, extra = {}) {
    write({ t: "ack", id, ok, ...extra });
  }

  const action = pi.registerCommand && SessionManager && sessionActions(pi, ack, SessionManager);

  let compacting = false;
  function commands() {
    const seen = new Set(["herdr-mobile-session", "compact", "model", "reload", "session", "name", "thinking"]);
    const list = [];
    for (const { name, description, source } of pi.getCommands?.() ?? []) {
      if (!/^[\w:-]{1,128}$/.test(name) || seen.has(name) || name.startsWith("herdr-mobile-session:")) continue;
      seen.add(name);
      list.push({ name, description: String(description ?? "").slice(0, 140), source });
      if (list.length === 500) break;
    }
    return list;
  }

  function slash({ sessionId, id, name, args }) {
    if (ctx.sessionManager.getSessionId() !== sessionId) throw new Error("会话已变化，请刷新");
    if (compacting || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("请等 pi 空闲且队列清空后再操作");
    if (ctx.ui.getEditorText() !== "") throw new Error("桌面还有未发送的草稿，请先处理");
    if (typeof args !== "string") throw new Error("命令参数无效");
    const done = notice => ack(id, true, { delivered: "command", notice });
    switch (name) {
      case "compact":
        compacting = true;
        try {
          ctx.compact({
            customInstructions: args || undefined,
            onComplete: () => { compacting = false; done("上下文已压缩"); },
            onError: (e) => { compacting = false; ack(id, false, { error: `压缩失败：${e.message}` }); },
          });
        } catch (e) { compacting = false; throw e; }
        return;
      case "session": {
        if (args) throw new Error("/session 不需要参数");
        const usage = ctx.getContextUsage();
        return done(`${ctx.model?.id ?? "未选择模型"} · 思考 ${pi.getThinkingLevel()} · 上下文 ${usage?.tokens ?? "未知"} / ${usage?.contextWindow ?? "未知"}`);
      }
      case "name":
        if (args.length > 200 || /[\x00-\x1f]/.test(args)) throw new Error("会话名限单行 200 字");
        if (args) pi.setSessionName(args);
        return done(`会话名称：${pi.getSessionName() || "未命名"}`);
      case "thinking":
        if (args && !["off", "minimal", "low", "medium", "high", "xhigh"].includes(args)) throw new Error("思考档位：off、minimal、low、medium、high、xhigh");
        if (args) pi.setThinkingLevel(args);
        return done(`当前思考档位：${pi.getThinkingLevel()}`);
      default:
        // Re-resolve on this connection; never enable expansion for ordinary messages.
        if (!commands().some(c => c.name === name)) throw new Error("当前 pi 没有这个命令，请输入 / 查看可用命令");
        pi.sendUserMessage(`/${name}${args ? ` ${args}` : ""}`, { expandPromptTemplates: true });
        return done(`已提交 /${name}`);
    }
  }

  function handleCommand(msg) {
    if (stopped || !msg || msg.t !== "cmd" || typeof msg.id !== "string") return;
    const { id } = msg;
    try {
      switch (msg.cmd) {
        case "commands":
          if (ctx.sessionManager.getSessionId() !== msg.sessionId) throw new Error("会话已变化，请刷新");
          return ack(id, true, { result: commands() });
        case "slash":
          return slash(msg);
        case "fork":
        case "rewind":
        case "reload":
          if (!action) return ack(id, false, { error: "当前 pi 不支持该会话操作" });
          void action(msg, ctx).catch((e) => ack(id, false, { error: String(e.message) }));
          return;
        case "send": {
          const text = typeof msg.text === "string" ? msg.text : "";
          if (text.trim() === "/reload") return ack(id, false, { error: "不能将 /reload 作为消息发送，请更新手机服务" });
          if (/^\/compact(?:\s|$)/.test(text.trim())) return ack(id, false, { error: "不能将 /compact 作为消息发送" });
          if (compacting) return ack(id, false, { error: "正在压缩上下文，请稍候" });
          const images = msg.images ?? [];
          if (!Array.isArray(images) || images.length > 3 || images.some((image) =>
            image?.type !== "image" || !["image/png", "image/jpeg"].includes(image.mimeType) || typeof image.data !== "string" || !image.data)) {
            return ack(id, false, { error: "invalid images" });
          }
          if (!text.trim() && !images.length) return ack(id, false, { error: "empty" });
          // A queued command can arrive after the user switched models.
          if (images.length && !ctx.model?.input?.includes("image")) return ack(id, false, { error: "当前模型不支持图片" });
          const content = images.length ? [...(text.trim() ? [{ type: "text", text }] : []), ...images] : text;
          const idle = ctx.isIdle();
          if (idle) pi.sendUserMessage(content);
          else pi.sendUserMessage(content, { deliverAs: msg.deliverAs === "steer" ? "steer" : "followUp" });
          return ack(id, true, { delivered: idle ? "now" : msg.deliverAs === "steer" ? "steer" : "followUp" });
        }
        case "abort":
          ctx.abort();
          return ack(id, true);
        case "models": {
          const scoped = (ctx.scopedModels ?? []).map((s) => modelRef(s.model));
          const list = () => ack(id, true, { result: { current: modelRef(ctx.model), models: (scoped.length ? scoped : (ctx.modelRegistry.getAvailable?.() ?? []).map(modelRef)).slice(0, 200) } });
          if (scoped.length || typeof ctx.modelRegistry?.refresh !== "function") return list();
          // getAvailable() is a startup snapshot; reread models.json so new models show up without /reload.
          Promise.resolve(ctx.modelRegistry.refresh({ allowNetwork: false })).then(list, list);
          return;
        }
        case "setModel": {
          const model = ctx.modelRegistry.find(String(msg.provider ?? ""), String(msg.modelId ?? ""));
          if (!model) return ack(id, false, { error: "unknown model" });
          Promise.resolve(pi.setModel(model)).then(
            (ok) => ack(id, Boolean(ok), ok ? {} : { error: "no auth for provider" }),
            (e) => ack(id, false, { error: String(e?.message ?? e) }),
          );
          return;
        }
        case "stats":
          return ack(id, true, { result: stats });
        default:
          return ack(id, false, { error: `unknown command ${msg.cmd}` });
      }
    } catch (e) {
      ack(id, false, { error: String(e?.message ?? e) });
    }
  }

  // ---------------------------------------------------------------- streaming

  // Send only what is new since the last flush, per content block.
  function flushLive() {
    if (!live) return;
    live.flushTimer = null;
    const message = live.pending;
    live.pending = null;
    if (!message || !Array.isArray(message.content)) return;
    const deltas = [];
    message.content.forEach((block, i) => {
      if (!block) return;
      let kind;
      let full;
      if (block.type === "text") (kind = "text"), (full = block.text ?? "");
      else if (block.type === "thinking") (kind = "thinking"), (full = block.thinking ?? "");
      else if (block.type === "toolCall") {
        const prev = live.sent.get(i);
        if (!prev) {
          live.sent.set(i, { kind: "toolCall", len: 0, full: "" });
          deltas.push({ i, kind: "toolCall", id: block.id, name: block.name });
        }
        return;
      } else return;
      const prev = live.sent.get(i);
      if (prev && prev.kind === kind && full.startsWith(prev.full)) {
        if (full.length > prev.full.length) deltas.push({ i, kind, text: full.slice(prev.full.length) });
      } else {
        deltas.push({ i, kind, text: full, set: true });
      }
      live.sent.set(i, { kind, full });
    });
    if (deltas.length) emit("message_update", { mid: live.mid, deltas });
  }

  function sample(event) {
    if (stats.samples.length >= 8) return;
    try {
      const ame = event.assistantMessageEvent ?? {};
      stats.samples.push({
        ameType: ame.type,
        ameKeys: Object.keys(ame),
        deltaLen: typeof ame.delta === "string" ? ame.delta.length : null,
        eventBytes: JSON.stringify(event).length,
        messageTextLen: (event.message?.content ?? []).reduce((n, b) => n + (b?.text?.length ?? b?.thinking?.length ?? 0), 0),
      });
    } catch {}
  }

  // ---------------------------------------------------------------- events

  pi.on(
    "session_start",
    safe((event, c) => {
      if (c?.mode !== "tui") return;
      stopped = false;
      ctx = c;
      connect(event.reason);
      if (connected) hello(event.reason);
    }, true),
  );

  pi.on("session_shutdown", (event) => {
    try {
      emit("session_shutdown", { reason: event?.reason ?? null });
      stop();
    } catch {}
  });

  for (const type of ["agent_start", "turn_start", "turn_end"]) {
    pi.on(type, safe((event) => emit(type, type === "turn_start" || type === "turn_end" ? { turnIndex: event.turnIndex ?? null } : {})));
  }
  pi.on("agent_end", safe(() => emit("agent_end")));
  pi.on("agent_settled", safe((event) => emit("agent_settled", { aborted: Boolean(event.aborted) })));

  pi.on(
    "message_start",
    safe((event) => {
      const m = event.message ?? {};
      if (m.role === "assistant") {
        if (live?.flushTimer) clearTimeout(live.flushTimer);
        msgSeq += 1;
        live = { mid: `${process.pid}:${msgSeq}`, sent: new Map(), pending: null, flushTimer: null };
        emit("message_start", { mid: live.mid, role: "assistant", model: m.model ?? null, provider: m.provider ?? null });
      } else {
        emit("message_start", {
          role: m.role ?? null,
          text: m.role === "user" ? clip(textOf(m.content), 4096).text : undefined,
          images: m.role === "user" && Array.isArray(m.content) ? m.content.filter((b) => b?.type === "image").length : undefined,
        });
      }
    }),
  );

  pi.on(
    "message_update",
    safe((event) => {
      stats.updates += 1;
      if (STATS) sample(event);
      if (!live) return;
      live.pending = event.message;
      if (!live.flushTimer) {
        live.flushTimer = setTimeout(() => {
          try {
            flushLive();
          } catch {}
        }, FLUSH_MS);
        live.flushTimer.unref?.();
      }
    }),
  );

  pi.on(
    "message_end",
    safe((event) => {
      const m = event.message ?? {};
      if (m.role === "assistant" && live) {
        if (live.flushTimer) clearTimeout(live.flushTimer);
        live.pending = m;
        flushLive();
        emit("message_end", { mid: live.mid, role: "assistant", stopReason: m.stopReason ?? null, errorMessage: m.errorMessage ? clip(m.errorMessage, 2000).text : undefined });
        live = null;
      } else {
        emit("message_end", {
          role: m.role ?? null,
          text: m.role === "user" ? clip(textOf(m.content), 4096).text : undefined,
          images: m.role === "user" && Array.isArray(m.content) ? m.content.filter((b) => b?.type === "image").length : undefined,
        });
      }
    }),
  );

  pi.on(
    "tool_execution_start",
    safe((event) => {
      if (event.parentToolCallId) return;
      emit("tool_execution_start", { toolCallId: event.toolCallId, toolName: event.toolName, args: argsPreview(event.args) });
    }),
  );
  pi.on(
    "tool_execution_update",
    safe((event) => {
      if (event.parentToolCallId) return;
      const out = clip(textOf(event.partialResult?.content), MAX_TOOL_PREVIEW);
      emit("tool_execution_update", { toolCallId: event.toolCallId, output: out.text, truncated: out.truncated });
    }),
  );
  pi.on(
    "tool_execution_end",
    safe((event) => {
      if (event.parentToolCallId) return;
      emit("tool_execution_end", { toolCallId: event.toolCallId, toolName: event.toolName, isError: Boolean(event.isError), durationMs: event.durationMs ?? null });
    }),
  );

  pi.on("ui_prompt_start", safe((event) => emit("ui_prompt_start", { kind: event.kind ?? null, title: event.title ? String(event.title).slice(0, 300) : null })));
  pi.on("ui_prompt_end", safe(() => emit("ui_prompt_end")));
  pi.on("model_select", safe((event) => emit("model_select", { model: modelRef(event.model) })));
  pi.on("thinking_level_select", safe((event) => emit("thinking_level_select", { level: event.level ?? null })));
  pi.on("session_info_changed", safe((event) => emit("session_info_changed", { name: event.name ?? null })));
  pi.on("session_compact", safe(() => emit("session_compact")));
}
