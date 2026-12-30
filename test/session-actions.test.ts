import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { Api } from "../server/api.ts";
import { Service } from "../server/service.ts";
import { sanitizeHello } from "../server/bridges.ts";
import { sessionDirFor } from "../server/session-index.ts";
import { forkFolder } from "./fixtures/fork-org.ts";

const sid = "998606a4-7490-44e0-80a0-592c4f91170c";
const project = { key: "demo", path: "/demo", name: "Demo" };
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-launch-"));
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: root, bridgeSock: path.join(root, "none"), hcBin: "/bin/false" });
  svc.projects = [project];
  svc.herdr.herdrApp.value = { spaces: [{ id: "sp", folder: project.path, tabs: [] }] };
  const starts: any[] = [];
  svc.herdr.call = async (method, args) => {
    assert.equal(method, "terminal.run");
    starts.push(args);
    return { address: "test" };
  };
  t.after(() => { svc.bridges.conns.clear(); svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, svc, starts };
}

test("server shell: pair first, deduplicate opens, reuse only this device's live local terminal", async (t) => {
  const { root, svc, starts } = fixture(t);
  const live = { address: "t1", state: "live", labels: { "herdr-mobile.shell": "phone" } };
  const terminals = [{ ...live, state: "finished" }, { ...live, address: "other/t1" },
    { ...live, address: "t2", labels: { "herdr-mobile.shell": "other" } }];
  let reads = 0;
  svc.herdr.call = async (method, args: any) => {
    assert.deepEqual(args.labels, live.labels);
    if (method === "terminal.list") { reads++; return { terminals }; }
    assert.equal(method, "terminal.run");
    starts.push(args);
    const created = { ...live, address: "t3" };
    terminals.push(created);
    return created;
  };
  let paired = false;
  svc.auth.authenticate = () => paired ? { id: "phone" } as any : null;
  const api = new Api(svc, { publicHosts: [], staticDir: root });
  const server = http.createServer((req, res) => api.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const open = () => fetch(`http://127.0.0.1:${addr.port}/api/terminals/shell`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ argv: ["ignored"], cwd: "/other", address: "t2", deviceId: "other" }) });
  assert.equal((await open()).status, 401);
  assert.equal(reads, 0);
  paired = true;
  assert.deepEqual(await (await open()).json(), { address: "t3" });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].cwd, os.homedir());
  assert.equal(starts[0].argv.length, 2);
  assert.equal(starts[0].argv[1], "-l");
  assert.ok(starts[0].no_parent && starts[0].rm);
  assert.equal(svc.herdr.terminals.get("t3")?.state, "live");
  svc.herdr.terminals.clear();
  const opening = svc.serverShell("phone");
  assert.equal(opening, svc.serverShell("phone"));
  assert.deepEqual(await opening, { address: "t3" });
  assert.equal(reads, 2);
  terminals.push(live);
  assert.equal((await open()).status, 409);
  assert.equal(starts.length, 1);
});

test("new pi: accept one fresh UUID, skip repeated file searches and never type into the startup shell", async (t) => {
  const { svc, root, starts } = fixture(t);
  let searches = 0;
  svc.index.locate = () => { searches++; return null; };
  const creating = svc.newSession(project.key, null, sid);
  await assert.rejects(svc.newSession(project.key, null, sid), /已存在/);
  assert.equal((await creating).sessionId, sid);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].no_parent, true);
  assert.equal(starts[0].labels["pi.session"], sid);
  svc.herdr.terminals.set("test", { address: "test", state: "live", labels: starts[0].labels });
  assert.deepEqual(svc.page(sid, null, 15)?.entries, []);
  svc.setFocus([sid], []);
  svc.checkTail(sid);
  await assert.rejects(svc.send(sid, "demo", "message1", undefined), /未连接/);
  const hello = sanitizeHello({ terminal: "test", sessionId: sid, sessionFile: path.join(root, "future.jsonl"), idle: true });
  const conn = { id: "conn", hello, connectedAt: 1 } as any;
  svc.bridges.conns.set(conn.id, conn);
  svc.bridges.emit("hello", conn);
  svc.checkTail(sid);
  assert.equal(searches, 1);
  assert.equal(svc.liveInfos().sessions.get(sid)?.bridge, true);
  svc.bridges.conns.clear();
  await assert.rejects(svc.send(sid, "demo", "message2", undefined), /断开/);
  svc.setFocus([], [sid]);
});

test("a slow initial history read catches up bridge events but never resurrects a closed focus", async (t) => {
  const { svc, root } = fixture(t);
  const dir = sessionDirFor(root, project.path);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, `test_${sid}.jsonl`), JSON.stringify({ type: "session", id: sid, cwd: project.path }) + "\n");
  await svc.rescan();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  svc.prepareHistory = () => gate;
  svc.setFocus([sid], []);
  svc.checkTail(sid);
  svc.setFocus([], [sid]);
  svc.setFocus([sid], []);
  svc.checkTail(sid);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(svc.tails.size, 1);
  assert.equal(svc.tails.get(sid)?.initializing, false);
  assert.equal(svc.hub.entries.filter((e) => e.event === "session.reload").length, 1);
  svc.setFocus([], [sid]);
});

test("new pi: invalid and existing IDs never reach terminal.run", async (t) => {
  const { svc, starts } = fixture(t);
  await assert.rejects(svc.newSession(project.key, null, "invalid;echo"), /无效/);
  svc.index.locate = () => "existing";
  await assert.rejects(svc.newSession(project.key, null, sid), /已存在/);
  assert.equal(starts.length, 0);
});

test("pi slash dispatch refuses old bridges, drafts in the queue and duplicate compactions", async t => {
  const { svc } = fixture(t);
  const terminal = { address: "test", state: "live", foreground: { pid: 42 }, status: { app: "pi", state: "idle" }, labels: { "pi.session": sid } };
  svc.herdr.terminals.set("test", terminal);
  svc.herdr.call = async () => assert.fail("no terminal fallback");
  const send = () => svc.send(sid, "/compact keep decisions", "compact001", undefined);
  await assert.rejects(send(), /reload/);
  const hello = sanitizeHello({ terminal: "test", sessionId: sid, pid: 42 });
  svc.bridges.conns.set("one", { id: "one", hello, connectedAt: 1 } as any);
  await assert.rejects(send(), /reload/);
  hello.slashCommands = true;
  let commands = 0;
  svc.bridges.command = async (_, cmd, args) => {
    if (cmd === "commands") return { result: [{ name: "review" }] };
    commands++;
    assert.equal(cmd, "slash");
    assert.deepEqual(args, { name: "compact", args: "keep decisions", sessionId: sid });
    return { delivered: "command", notice: "done" };
  };
  assert.deepEqual(await svc.commands(sid), { supported: true, commands: [{ name: "review" }] });
  await assert.rejects(svc.send(sid, "/compact", "id", "steer"), /插话/);
  svc.live.get(sid).running = true;
  await assert.rejects(send(), /空闲/);
  assert.deepEqual(svc.queue.view(sid), []);
  svc.live.get(sid).running = false;
  terminal.status.state = "blocked";
  await assert.rejects(send(), /前台/);
  terminal.status.state = "error"; // A provider failure may be the reason for compacting.
  await send(); await send();
  assert.equal(commands, 1);
});

test("pi /reload never goes to the terminal, queue or model; retries do not reload twice", async (t) => {
  const { svc } = fixture(t);
  const terminal = { address: "test", state: "live", foreground: { pid: 42 }, status: { app: "pi", state: "idle" }, labels: { "pi.session": sid } };
  svc.herdr.terminals.set("test", terminal);
  svc.herdr.call = async () => assert.fail("no terminal fallback");
  const reload = () => svc.send(sid, " /reload\n", "reload001", undefined);
  await assert.rejects(reload(), /重载/);
  const hello = sanitizeHello({ terminal: "test", sessionId: sid, pid: 42 });
  const conn = { id: "one", hello, connectedAt: 1 } as any;
  svc.bridges.conns.set(conn.id, conn);
  await assert.rejects(reload(), /终端/);
  assert.equal(svc.liveInfos().sessions.get(sid)?.canReload, false);
  hello.canReload = true;
  assert.equal(svc.liveInfos().sessions.get(sid)?.canReload, true);
  const calls: string[] = [];
  svc.bridges.command = async (target, cmd, args) => {
    assert.equal(target, conn);
    calls.push(cmd);
    if (cmd === "send") { assert.equal(args?.text, "/reload 是什么？"); return { delivered: "now" }; }
    assert.deepEqual(args, { sessionId: sid });
    await assert.rejects(svc.send(sid, "hi", "other0001", undefined), /正在切换/);
    return { delivered: "reloaded" };
  };
  svc.live.get(sid).running = true;
  await assert.rejects(reload(), /空闲/);
  await assert.rejects(svc.send(sid, "/reload", "id", "steer"), /插话/);
  await assert.rejects(svc.send(sid, "/reload", "id", "followUp"), /排队/);
  assert.deepEqual(svc.queue.view(sid), []);
  svc.live.get(sid).running = false;
  await assert.rejects(svc.send(sid, "/reload", "id", undefined, [{ type: "image", mimeType: "image/png", data: "AA==" }]), /附图/);
  terminal.foreground.pid++;
  await assert.rejects(reload(), /前台/);
  terminal.foreground.pid--;
  svc.queue.add(sid, "old", conn.id, "/reload", []);
  await assert.rejects(svc.queue.deliver(sid, "old", true), /不能从队列/);
  await assert.rejects(reload(), /队列/);
  svc.queue.discard(sid, "old");
  assert.deepEqual(calls, []);
  assert.deepEqual(await reload(), { ok: true, via: "bridge", delivered: "reloaded" });
  assert.deepEqual(await reload(), { ok: true, duplicate: true, pending: false, result: { via: "bridge", delivered: "reloaded" } });
  await svc.send(sid, "/reload 是什么？", "message01", undefined);
  assert.deepEqual(calls, ["reload", "send"]);
  svc.bridges.command = async () => { throw new Error("bridge reload timed out"); };
  await assert.rejects(svc.send(sid, "/reload", "timeout01", undefined), /未确认/);
  assert.deepEqual(svc.dedupe.get(`${sid}:timeout01`)?.result, { via: "bridge", uncertain: true });
});

test("pi branch actions require one idle bridge, lock out sends and verify the child before launching", async (t) => {
  const { svc, root, starts } = fixture(t);
  const dir = sessionDirFor(root, project.path);
  fs.mkdirSync(dir);
  const file = path.join(dir, `test_${sid}.jsonl`);
  const child = "12345678-1234-1234-1234-123456789abc";
  const hello = sanitizeHello({ terminal: "test", sessionId: sid, cwd: project.path, sessionFile: file, idle: true });
  const conn = { id: "one", hello, connectedAt: 1 } as any;
  svc.bridges.conns.set(conn.id, conn);
  const fork = () => svc.branch(sid, "u1", "a2", "fork", false);
  await assert.rejects(fork(), /reload/);
  hello.branchActions = true;
  await assert.rejects(fork(), /终端前台/);
  svc.herdr.terminals.set("test", { address: "test", state: "live", labels: { "pi.session": sid } });
  svc.herdr.terminals.set("other", { address: "other", state: "live", labels: { "pi.session": sid } });
  await assert.rejects(fork(), /多个终端/);
  svc.herdr.terminals.delete("other");
  svc.bridges.conns.set("two", { ...conn, id: "two" });
  await assert.rejects(fork(), /多个终端/);
  svc.bridges.conns.delete("two");
  svc.queue.add(sid, "waiting", conn.id, "test", []);
  await assert.rejects(fork(), /队列/);
  svc.queue.discard(sid, "waiting");
  svc.bridges.command = async (_, cmd, args) => {
    if (cmd === "rewind") return { result: { draft: "question" } };
    assert.equal(cmd, "fork");
    assert.deepEqual(args, { sessionId: sid, entryId: "u1", leafId: "a2", previous: false });
    await assert.rejects(svc.send(sid, "demo", "send0001", undefined), /正在切换/);
    await assert.rejects(fork(), /另一个/);
    return { result: { sessionId: child } };
  };
  await assert.rejects(fork(), /核对新分支/);
  assert.deepEqual(starts, []);
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: sid, cwd: project.path }) + "\n");
  const folder = await forkFolder(svc, sid);
  const header = { type: "session", id: child, parentSession: file, cwd: project.path };
  fs.writeFileSync(path.join(dir, `test_${child}.jsonl`), JSON.stringify(header) + "\n");
  await fork();
  assert.deepEqual(folder(), [child, sid]);
  await svc.orgOp({ type: "moveSession", key: project.key, sid: child, folderId: null });
  await svc.rescan();
  assert.deepEqual(folder(), [sid]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].labels["pi.session"], child);
  assert.equal(starts[0].no_parent, true);
  assert.ok(starts[0].argv[2].includes(`pi --session ${child};`));
  assert.deepEqual(await svc.branch(sid, "a2", "a2", "rewind", true), { ok: true, draft: "question" });
  assert.equal(starts.length, 1);
});
