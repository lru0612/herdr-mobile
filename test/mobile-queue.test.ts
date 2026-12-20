import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { Api } from "../server/api.ts";
import { Service } from "../server/service.ts";
import type { BridgeConn } from "../server/bridges.ts";
import { MobileQueue } from "../server/mobile-queue.ts";

const sid = "demo";
const first = "client-001";
const second = "client-002";
const image = { type: "image", mimeType: "image/png", data: fs.readFileSync(new URL("../web/public/apple-touch-icon.png", import.meta.url), "base64") } as const;

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-queue-"));
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: root, bridgeSock: path.join(root, "unused"), hcBin: "/bin/false" });
  const conn = { id: "fake", connectedAt: 1, hello: { sessionId: sid, terminal: "mock", imageMessages: true } } as BridgeConn;
  svc.bridges.conns.set(conn.id, conn);
  svc.live.hello(sid, "mock", { provider: "p", id: "vision", imageInput: true }, null, false);
  const calls: any[] = [];
  svc.herdr.call = async () => assert.fail("never use a terminal for queue actions");
  svc.bridges.command = async (target, cmd, args) => {
    assert.equal(target, conn);
    assert.equal(cmd, "send");
    calls.push(args);
    return { delivered: svc.live.get(sid).running ? args?.deliverAs : "now" };
  };
  const event = (type: string, fields = {}) => svc.bridges.emit("event", conn, { type, ...fields });
  t.after(() => { svc.bridges.conns.clear(); svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  return { svc, root, conn, calls, event, file: path.join(root, "mobile-queue.json") };
}

test("mobile queue: promote only the chosen ID, retain images and remove its preview when pi receives it", async (t) => {
  const { svc, calls, root, file, event } = fixture(t);
  await svc.send(sid, "same", first, "followUp");
  await svc.send(sid, "same", second, "followUp", [image]);
  await svc.send(sid, "same", second, "followUp", [image]);
  assert.equal(calls.length, 0);
  assert.deepEqual(svc.queue.view(sid).map((m) => m.id), [first, second]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(path.join(root, "sent.json"), "utf8"), /same|base64/);
  const events = svc.hub.entries.filter((e) => e.event === "queue");
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e.sessionId === sid && !e.frame.includes(image.data)));
  await svc.queue.deliver(sid, second, true);
  assert.deepEqual(calls, [{ text: "same", deliverAs: "steer", images: [image] }]);
  // The queue row goes at once; the sent steer shows in its own pill until pi writes it.
  assert.deepEqual(svc.queue.view(sid).map((m) => m.id), [first]);
  assert.equal(svc.live.snapshot(sid)!.steers.length, 1);
  assert.ok(!fs.readFileSync(file, "utf8").includes(image.data));
  await assert.rejects(svc.queue.deliver(sid, second, true), /已提交|已移除/);
  event("message_start", { role: "user", text: "same" });
  assert.equal(svc.live.snapshot(sid)!.steers.length, 1);
  event("message_end", { role: "user", text: "same" });
  assert.equal(svc.live.snapshot(sid)!.steers.length, 0);
  event("turn_end"); event("agent_end");
  assert.equal(calls.length, 1);
  event("agent_settled");
  await Promise.resolve();
  assert.deepEqual(calls[1], { text: "same", images: [], deliverAs: "followUp" });
  assert.deepEqual(svc.queue.view(sid), []);
  await svc.send(sid, "same", first, "followUp");
  assert.equal(calls.length, 2);
});

test("mobile queue: only one follow-up per settlement, even if a tap and a second settlement race it", async (t) => {
  const { svc, calls, event } = fixture(t);
  await svc.send(sid, "one", first, "followUp");
  await svc.send(sid, "two", second, "followUp");
  event("agent_settled");
  assert.equal(svc.queue.view(sid)[0].state, "sending");
  await assert.rejects(svc.queue.deliver(sid, first, true), /已提交/);
  event("agent_settled");
  assert.deepEqual(calls.map((m) => m.text), ["one"]);
  event("agent_start"); event("agent_settled");
  await Promise.resolve();
  assert.deepEqual(calls.map((m) => m.text), ["one", "two"]);
  assert.deepEqual(svc.queue.view(sid), []);
  await svc.send(sid, "idle", "client-003", "followUp");
  assert.equal(calls[2].text, "idle");
});

test("mobile queue: stop, lost bridge and service restart require an explicit decision", async (t) => {
  const { svc, root, event, conn, calls } = fixture(t);
  await svc.send(sid, "one", first, "followUp");
  event("agent_settled", { aborted: true });
  assert.equal(svc.queue.view(sid)[0].state, "paused");
  event("agent_start"); event("agent_settled");
  assert.equal(calls.length, 0);
  svc.queue.discard(sid, first);
  event("agent_start");
  await svc.send(sid, "two", second, "followUp");
  svc.bridges.conns.delete(conn.id);
  svc.bridges.emit("close", conn);
  assert.equal(svc.queue.view(sid)[0].state, "paused");
  await assert.rejects(svc.queue.deliver(sid, second, true), /断开/);
  await assert.rejects(svc.send(sid, "do not type", "client-003", "followUp"), /断开/);
  svc.bridges.conns.set(conn.id, conn);
  svc.queue = new MobileQueue(root, svc.hub, svc.bridges, svc.live);
  assert.equal(svc.queue.view(sid)[0].state, "paused");
  await svc.queue.deliver(sid, second, true);
  assert.equal(calls.length, 1);
});

test("mobile queue: a refusal permits retry, an uncertain send never permits a second dispatch", async (t) => {
  const { svc, root } = fixture(t);
  await svc.send(sid, "test", first, "followUp");
  svc.bridges.command = async () => { throw new Error("not writable"); };
  await assert.rejects(svc.queue.deliver(sid, first, true), /not writable/);
  assert.equal(svc.queue.view(sid)[0].state, "paused");
  svc.bridges.command = async () => { throw new Error("bridge send timed out"); };
  const sending = svc.queue.deliver(sid, first, true);
  const recovered = new MobileQueue(root, svc.hub, svc.bridges, svc.live);
  assert.equal(recovered.view(sid)[0].state, "uncertain");
  await assert.rejects(sending, /不确定/);
  await assert.rejects(svc.queue.deliver(sid, first, true), /已提交/);
  assert.equal(svc.queue.view(sid)[0].state, "uncertain");
});

test("mobile queue: a different bridge cannot auto-deliver saved photos or turn them into plain text", async (t) => {
  const { svc, conn, calls, event } = fixture(t);
  await svc.send(sid, "photo", first, "followUp", [image]);
  const replacement = { ...conn, connectedAt: 2, id: "replacement", hello: { ...conn.hello!, imageMessages: false } };
  svc.bridges.conns.set(replacement.id, replacement);
  event("agent_settled");
  await Promise.resolve();
  assert.equal(svc.queue.view(sid)[0].state, "paused");
  await assert.rejects(svc.queue.deliver(sid, first, true), /接收图片/);
  assert.equal(calls.length, 0);
});

test("mobile queue: a damaged queue file is preserved and new messages are not acknowledged", async (t) => {
  const { svc, root, file, calls } = fixture(t);
  fs.writeFileSync(file, "broken");
  svc.queue = new MobileQueue(root, svc.hub, svc.bridges, svc.live);
  await assert.rejects(svc.send(sid, "one", first, "followUp"), /无法读取队列/);
  assert.equal(fs.readFileSync(file, "utf8"), "broken");
  assert.equal(svc.dedupe.get(`${sid}:${first}`), null);
  assert.equal(calls.length, 0);
});

test("HTTP mobile queue: paired, scoped snapshots; promotion takes no replacement content", async (t) => {
  const { svc, calls, root } = fixture(t);
  let paired = true;
  svc.auth.authenticate = () => paired ? { id: "test" } as any : null;
  const api = new Api(svc, { publicHosts: [], staticDir: path.join(root, "empty") });
  const server = http.createServer((req, res) => api.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api/sessions`;
  const post = (route: string, body = {}) => fetch(`${base}/${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const queued = await (await post("demo/send", { text: "original", clientMessageId: first, deliverAs: "followUp" })).json();
  assert.deepEqual(queued.queue, [{ id: first, text: "original", images: 0, state: "queued" }]);
  assert.deepEqual((await (await fetch(`${base}/demo/live`)).json()).queue, queued.queue);
  assert.deepEqual((await (await fetch(`${base}/other/live`)).json()).queue, []);
  const route = `queue/${first}/steer`;
  paired = false;
  assert.equal((await post(`demo/${route}`)).status, 401);
  paired = true;
  assert.equal((await post(`other/${route}`)).status, 409);
  assert.equal((await post("demo/queue/bad/steer")).status, 400);
  assert.equal((await post(`demo/${route}`, { text: "replacement" })).status, 200);
  assert.equal((await post(`demo/${route}`)).status, 409);
  assert.deepEqual(calls, [{ text: "original", images: [], deliverAs: "steer" }]);
});
