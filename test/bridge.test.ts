import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { BridgeServer, type BridgeConn } from "../server/bridges.ts";
import { parsePhotos } from "../server/images.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hm-bridge-"));
const sock = path.join(dir, "bridge.sock");
process.env.HERDR_MOBILE_SOCK = sock;
process.env.HC_TERMINAL_ID = "t99";
const { default: bridge } = await import("../bridge/index.js");

function fakePi() {
  const handlers = new Map<string, Function[]>();
  const sent: Array<{ text: string; opts?: any }> = [];
  const picked: string[] = [];
  return {
    handlers,
    sent,
    picked,
    on(name: string, fn: Function) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    fire(name: string, event: any, ctx?: any) {
      for (const fn of handlers.get(name) ?? []) fn(event, ctx);
    },
    sendUserMessage(text: string, opts?: any) {
      sent.push({ text, opts });
    },
    getThinkingLevel: () => "high",
    setModel: async (m: any) => {
      picked.push(m.id);
      return true;
    },
  };
}

function fakeCtx(over: Record<string, any> = {}) {
  return {
    mode: "tui",
    cwd: "/tmp/x",
    model: { provider: "p", id: "m", input: ["text", "image"] },
    isIdle: () => true,
    abort() {
      this.aborted = true;
    },
    aborted: false,
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => "/tmp/s1.jsonl", getSessionName: () => "name" },
    ...over,
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timeout");
    await wait(20);
  }
}

test("bridge connects, streams deltas, runs commands", async (t) => {
  const server = new BridgeServer(sock);
  await server.start();
  t.after(() => server.stop());
  const events: any[] = [];
  server.on("event", (_c: BridgeConn, m: any) => events.push(m));

  const pi = fakePi();
  bridge(pi);
  const ctx = fakeCtx();
  pi.fire("session_start", { reason: "startup" }, ctx);
  const conn = await until(() => [...server.conns.values()].find((c) => c.hello));
  assert.equal(conn.hello!.terminal, "t99");
  assert.equal(conn.hello!.sessionId, "s1");
  assert.equal(conn.hello!.imageMessages, true);
  assert.equal(conn.hello!.model?.imageInput, true);

  // streaming: same object mutated, bridge sends only the new text
  const message: any = { role: "assistant", content: [{ type: "text", text: "" }] };
  pi.fire("message_start", { message }, ctx);
  message.content[0].text = "Hello";
  pi.fire("message_update", { message }, ctx);
  message.content[0].text = "Hello world";
  pi.fire("message_update", { message }, ctx);
  await wait(150);
  message.content[0].text = "Hello world!";
  message.content.push({ type: "toolCall", id: "c1", name: "bash", arguments: {} });
  message.stopReason = "toolUse";
  pi.fire("message_end", { message }, ctx);
  await until(() => events.find((e) => e.type === "message_end"));
  const text = events
    .filter((e) => e.type === "message_update")
    .flatMap((e) => e.deltas)
    .filter((d: any) => d.kind === "text")
    .map((d: any) => d.text)
    .join("");
  assert.equal(text, "Hello world!");
  assert.ok(events.some((e) => e.type === "message_update" && e.deltas.some((d: any) => d.kind === "toolCall" && d.name === "bash")));

  // commands
  const ack = await server.command(conn, "send", { text: "hi" });
  assert.equal(ack.delivered, "now");
  assert.deepEqual(pi.sent[0], { text: "hi", opts: undefined });
  ctx.isIdle = () => false;
  await server.command(conn, "send", { text: "more", deliverAs: "steer" });
  assert.deepEqual(pi.sent[1], { text: "more", opts: { deliverAs: "steer" } });
  await server.command(conn, "abort");
  assert.equal(ctx.aborted, true);
  await assert.rejects(server.command(conn, "send", { text: "  " }), /empty/);

  const data = fs.readFileSync(new URL("../web/public/apple-touch-icon.png", import.meta.url), "base64");
  const images = parsePhotos([{ mimeType: "image/png", data }]);
  await server.command(conn, "send", { text: "describe", images, deliverAs: "followUp" });
  assert.deepEqual(pi.sent[2], { text: [{ type: "text", text: "describe" }, ...images], opts: { deliverAs: "followUp" } });
  ctx.isIdle = () => true;
  await server.command(conn, "send", { images });
  assert.deepEqual(pi.sent[3], { text: images, opts: undefined });
  ctx.model.input = ["text"];
  await assert.rejects(server.command(conn, "send", { text: "caption", images }), /不支持图片/);
  assert.equal(pi.sent.length, 4);

  pi.fire("session_shutdown", { reason: "quit" }, ctx);
  await until(() => server.conns.size === 0);
});

test("bridge lists the session's models and switches to one, with image support reported", async (t) => {
  const server = new BridgeServer(sock);
  await server.start();
  t.after(() => server.stop());
  const pi = fakePi();
  bridge(pi);
  const models = [
    { provider: "anthropic", id: "claude-opus", name: "Claude Opus", input: ["text", "image"] },
    { provider: "anthropic", id: "claude-haiku", name: "Claude Haiku", input: ["text"] },
  ];
  const ctx: any = fakeCtx({ modelRegistry: { getAvailable: () => models, find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id) }, scopedModels: [] });
  pi.fire("session_start", { reason: "startup" }, ctx);
  const conn = await until(() => [...server.conns.values()].find((c) => c.hello));

  const ack = await server.command(conn, "models");
  assert.deepEqual(ack.result, {
    current: { provider: "p", id: "m", name: "m", reasoning: false, imageInput: true },
    models: [
      { provider: "anthropic", id: "claude-opus", name: "Claude Opus", reasoning: false, imageInput: true },
      { provider: "anthropic", id: "claude-haiku", name: "Claude Haiku", reasoning: false, imageInput: false },
    ],
  });
  await server.command(conn, "setModel", { provider: "anthropic", modelId: "claude-haiku" });
  assert.deepEqual(pi.picked, ["claude-haiku"]);
  await assert.rejects(server.command(conn, "setModel", { provider: "anthropic", modelId: "nope" }), /unknown model/);
  // A session with no scoping lists every available model; a scoped one lists just those.
  assert.equal((await server.command(conn, "models")).result.models.length, 2);
  ctx.scopedModels = [{ model: models[1] }];
  assert.deepEqual((await server.command(conn, "models")).result.models.map((m: any) => m.id), ["claude-haiku"]);
  pi.fire("model_select", { model: models[1] });
  pi.fire("session_shutdown", {}, ctx);
});

test("slash commands bind to this pi, wait for compaction and never expand unknown input", async t => {
  const server = new BridgeServer(sock);
  await server.start();
  const pi = { ...fakePi(), getCommands: () => [
    { name: "herdr-mobile-session", source: "extension" },
    { name: "review", source: "extension", description: "Review", sourceInfo: { path: "private" } },
    { name: "skill:demo", source: "skill" },
  ] };
  let pending: any;
  let draft = "";
  const ctx = fakeCtx({ compact: (opts: any) => { pending = opts; }, hasPendingMessages: () => false,
    ui: { getEditorText: () => draft }, getContextUsage: () => ({ tokens: 5, contextWindow: 42 }) });
  bridge(pi);
  pi.fire("session_start", {}, ctx);
  t.after(() => { pi.fire("session_shutdown", {}, ctx); server.stop(); });
  const conn = await until(() => server.bySession("s1"));
  assert.equal(conn.hello!.slashCommands, true);
  const slash = (name: string, args = "", sessionId = "s1") => server.command(conn, "slash", { name, args, sessionId });
  assert.deepEqual((await server.command(conn, "commands", { sessionId: "s1" })).result, [
    { name: "review", description: "Review", source: "extension" }, { name: "skill:demo", description: "", source: "skill" },
  ]);
  await assert.rejects(slash("compact", "", "s2"), /会话已变化/);
  draft = "typing";
  await assert.rejects(slash("compact"), /草稿/);
  draft = "";
  await assert.rejects(server.command(conn, "send", { text: "/compact now" }), /不能将/);
  for (const name of ["unknown", "herdr-mobile-session", "reload"]) await assert.rejects(slash(name), /没有这个命令/);
  const done = slash("compact", "keep plans");
  await until(() => pending);
  assert.equal(pending.customInstructions, "keep plans");
  await assert.rejects(slash("compact"), /空闲/);
  pending.onComplete();
  assert.equal((await done).notice, "上下文已压缩");
  pending = null;
  const fail = slash("compact");
  await until(() => pending);
  pending.onError(new Error("cancelled"));
  await assert.rejects(fail, /压缩失败：cancelled/);
  assert.match((await slash("session")).notice, /5 \/ 42/);
  assert.deepEqual(pi.sent, []);
  await slash("review", "one");
  assert.deepEqual(pi.sent, [{ text: "/review one", opts: { expandPromptTemplates: true } }]);
});

test("bridge rereads models.json before listing models", async (t) => {
  const server = new BridgeServer(sock);
  await server.start();
  t.after(() => server.stop());
  const pi = fakePi();
  bridge(pi);
  const models: any[] = [{ provider: "p", id: "old", name: "Old", input: ["text"] }];
  const calls: string[] = [];
  const ctx: any = fakeCtx({
    scopedModels: [],
    modelRegistry: {
      refresh: async (opts: any) => { calls.push(JSON.stringify(opts)); models.push({ provider: "p", id: "new", name: "New", input: ["text", "image"] }); },
      getAvailable: () => [...models],
      find: () => undefined,
    },
  });
  pi.fire("session_start", { reason: "startup" }, ctx);
  const conn = await until(() => [...server.conns.values()].find((c) => c.hello));
  const ack = await server.command(conn, "models");
  assert.deepEqual(calls, ['{"allowNetwork":false}']);
  assert.deepEqual(ack.result.models.map((m: any) => m.id), ["old", "new"]);
  // A failed refresh still lists the cached models.
  ctx.modelRegistry.refresh = async () => { throw new Error("bad models.json"); };
  assert.equal((await server.command(conn, "models")).result.models.length, 2);
  pi.fire("session_shutdown", {}, ctx);
});

test("bridge branches only from the active path and rewinds the last response before its question", async (t) => {
  const server = new BridgeServer(sock);
  await server.start();
  t.after(() => server.stop());
  const pi = fakePi();
  const calls: string[] = [];
  const branch = [
    { id: "a1", type: "message", message: { role: "assistant", content: [] } },
    { id: "q2", parentId: "a1", type: "message", message: { role: "user", content: [{ type: "text", text: "retry me" }] } },
    { id: "tool", type: "message", message: { role: "assistant", content: [{ type: "toolCall" }] } },
    { id: "a2", type: "message", message: { role: "assistant", content: [] } },
  ];
  let editor = "draft", queued = false, leaf = "a2";
  const sm = {
    getSessionId: () => "s1", getLeafId: () => leaf, getBranch: () => branch,
    getSessionFile: () => "demo.jsonl", getSessionDir: () => "demo", getHeader: () => ({ version: 3 }),
  };
  const ctx = fakeCtx({ sessionManager: sm, hasPendingMessages: () => queued, ui: { getEditorText: () => editor },
    navigateTree: async (id: string) => { calls.push(id); return { cancelled: false }; } });
  let command: any;
  bridge({ ...pi,
    registerCommand(name: string, config: any) { command = { name, ...config }; },
    getCommands: () => [{ name: command.name, source: "extension" }],
    sendUserMessage(text: string) {
      const [name, token] = text.split(" ");
      assert.equal(name, `/${command.name}`);
      void command.handler(token, ctx);
    },
    appendEntry(type: string) { calls.push(type); leaf = "hidden"; },
  }, { open: () => ({ ...sm, getEntry: () => branch[0], createBranchedSession(id: string) { calls.push(`fork:${id}`); this.getSessionId = () => "child"; } }) });
  pi.fire("session_start", {}, ctx);
  t.after(() => pi.fire("session_shutdown", {}, ctx));
  const conn = await until(() => server.bySession("s1"));
  assert.equal(conn.hello!.branchActions, true);
  const args = { sessionId: "s1", leafId: leaf, entryId: "a2", previous: true };
  const rewind = (extra = {}) => server.command(conn, "rewind", { ...args, ...extra });
  await assert.rejects(rewind({ sessionId: "s2" }), /已变化/);
  await assert.rejects(rewind({ entryId: "another-path" }), /当前分支/);
  await assert.rejects(rewind({ entryId: "tool" }), /工具调用/);
  await assert.rejects(rewind(), /草稿/);
  editor = "";
  queued = true;
  await assert.rejects(rewind(), /队列/);
  queued = false;
  await assert.rejects(rewind({ entryId: "a1" }), /本轮提问/);
  await command.handler("unexpected", ctx);
  assert.deepEqual(calls, []);
  const fork = await server.command(conn, "fork", { ...args, entryId: "a1", previous: false });
  assert.equal(fork.result.sessionId, "child");
  // Like pi's /fork, a branch from a prompt starts before it and hands the prompt back.
  assert.deepEqual((await server.command(conn, "fork", { ...args, entryId: "q2", previous: false })).result, { sessionId: "child", draft: "retry me" });
  assert.deepEqual((await rewind()).result, { leafId: "hidden", draft: "retry me" });
  await assert.rejects(rewind(), /已变化/);
  assert.deepEqual(calls, ["fork:a1", "fork:a1", "q2", "herdr-mobile.rewind"]);
});

test("pi reload is a guarded command, confirmed only by a matching replacement bridge", async (t) => {
  const server = new BridgeServer(sock);
  await server.start();
  const pi = fakePi();
  let command: any, editor = "draft", reloads = 0;
  const ctx = fakeCtx({ hasPendingMessages: () => false, ui: { getEditorText: () => editor }, reload: async () => { reloads++; } });
  bridge({ ...pi,
    registerCommand(name: string, config: any) { command = { name, ...config }; },
    getCommands: () => [{ name: command.name, source: "extension" }],
    sendUserMessage(text: string, opts: any) {
      const [name, token] = text.split(" ");
      assert.equal(name, `/${command.name}`);
      assert.deepEqual(opts, { expandPromptTemplates: true });
      void command.handler(token, ctx);
    },
  }, {});
  const next = fakePi();
  bridge(next);
  t.after(() => { for (const instance of [pi, next]) instance.fire("session_shutdown", {}); server.stop(); });
  pi.fire("session_start", { reason: "startup" }, ctx);
  const conn = await until(() => server.bySession("s1"));
  assert.equal(conn.hello!.canReload, true);
  const reload = () => server.command(conn, "reload", { sessionId: "s1" });
  await command.handler("unsolicited", ctx);
  await assert.rejects(server.command(conn, "send", { text: "/reload" }), /不能将/);
  await assert.rejects(reload(), /草稿/);
  editor = "";
  ctx.isIdle = () => false;
  await assert.rejects(reload(), /空闲/);
  ctx.isIdle = () => true;
  assert.equal(reloads, 0);
  const result = reload();
  await until(() => reloads === 1);
  pi.fire("session_shutdown", { reason: "reload" });
  await until(() => server.conns.size === 0);
  next.fire("session_start", { reason: "startup" }, ctx);
  await until(() => server.bySession("s1"));
  assert.equal(server.waiters.size, 1);
  next.fire("session_start", { reason: "reload" }, fakeCtx({ sessionManager: { getSessionId: () => "other" } }));
  await until(() => server.bySession("other"));
  assert.equal(server.waiters.size, 1);
  next.fire("session_start", { reason: "reload" }, ctx);
  assert.equal((await result).delivered, "reloaded");
  assert.equal(server.waiters.size, 0);
  assert.equal(reloads, 1);
});

test("bridge stays off outside TUI mode and survives broken ctx", async (t) => {
  const server = new BridgeServer(sock);
  await server.start();
  t.after(() => server.stop());
  const pi = fakePi();
  bridge(pi);
  pi.fire("session_start", { reason: "startup" }, fakeCtx({ mode: "print" }));
  await wait(200);
  assert.equal(server.conns.size, 0);

  const pi2 = fakePi();
  bridge(pi2);
  const broken = fakeCtx({
    sessionManager: {
      getSessionId() {
        throw new Error("boom");
      },
    },
    isIdle() {
      throw new Error("boom");
    },
  });
  assert.doesNotThrow(() => pi2.fire("session_start", { reason: "startup" }, broken));
  assert.doesNotThrow(() => pi2.fire("message_update", { message: null }, broken));
  const conn = await until(() => [...server.conns.values()].find((c) => c.hello));
  assert.equal(conn.hello!.sessionId, null);
  pi2.fire("session_shutdown", {}, broken);
});
