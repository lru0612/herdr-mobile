// Repeatable local read benchmark. No live terminals, accounts or user history.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { Api } from "../server/api.ts";
import { Service } from "../server/service.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-history-bench-"));
const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: root, bridgeSock: path.join(root, "unused"), hcBin: "/bin/false", agyDir: root });
const pi = "11111111-1111-4111-8111-111111111111";
const uuid = "22222222-2222-4222-8222-222222222222";
const agy = `antigravity:${uuid}`;
const count = 10_000;
const ts = "2026-01-01T00:00:00Z";
const json = (row: object) => JSON.stringify(row) + "\n";
const log = path.join(root, "transcript.jsonl");
const file = path.join(root, "pi.jsonl");
const api = new Api(svc, { publicHosts: [], staticDir: path.join(root, "empty") });
svc.auth.authenticate = () => ({ id: "benchmark", name: "benchmark", tokenHash: "", createdAt: 0, lastSeenAt: 0, userAgent: "" });
const server = http.createServer((req, res) => {
  if (req.method !== "GET" || !req.url?.endsWith("/entries?limit=15")) { res.writeHead(404).end(); return; }
  return api.handle(req, res);
});
const lag = monitorEventLoopDelay({ resolution: 1 });
const digest = createHash("sha256");

async function bench(name: string, run: () => unknown, n = 100) {
  const times: number[] = [];
  for (let i = 0; i < n + 10; i++) {
    const start = performance.now();
    const result = await run();
    if (i >= 10) times.push(performance.now() - start);
    if (i === 10 || i === n + 9) digest.update(JSON.stringify(result));
  }
  times.sort((a, b) => a - b);
  console.log(name, ...[50, 95, 99].map((p) => times[Math.ceil(n * p / 100) - 1].toFixed(3)));
}

try {
  fs.writeFileSync(file, json({ type: "session", id: pi, version: 3, cwd: "/demo" }));
  for (let start = 0; start < count; start += 100) {
    let a = "", p = "";
    for (let i = start; i < start + 100; i++) {
      const user = i % 20 === 0, tool = i % 20 > 0 && i % 20 < 19;
      const content = `Example ${i} · ${"消息".repeat(40)}`;
      p += json({ type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : null, timestamp: ts,
        message: user ? { role: "user", content } : { role: "assistant", content: [{ type: "text", text: content }] } });
      a += json({ step_index: i, type: user ? "USER_INPUT" : tool && !(i % 2) ? "GENERIC" : "PLANNER_RESPONSE",
        source: user ? "USER_EXPLICIT" : "MODEL", created_at: ts, status: "DONE", content,
        tool_calls: tool && i % 2 ? [{ name: "read_file", args: { path: "demo.txt" } }] : undefined });
    }
    fs.appendFileSync(file, p);
    fs.appendFileSync(log, a);
  }
  const ask = { step_index: count, type: "PLANNER_RESPONSE", source: "MODEL", created_at: ts, status: "DONE",
    tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Color?", options: ["Red", "Blue"] }] } }] };
  fs.appendFileSync(log, json(ask));
  fs.mkdirSync(path.join(root, "conversations"));
  const db = new DatabaseSync(path.join(root, "conversations", `${uuid}.db`));
  db.exec(`CREATE TABLE steps(idx INTEGER PRIMARY KEY); INSERT INTO steps VALUES (${count})`);
  db.close();
  svc.index.locate = () => file;
  svc.agy!.byId.set(agy, { id: agy, name: "demo", cwd: "/demo", path: log, mtime: 0, stamp: "", parent: null });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  console.log(`Node ${process.version}, ${count} steps, ms p50 p95 p99`);
  for (const [name, id] of [["pi", pi], ["AGY", agy]]) {
    const start = performance.now();
    assert.equal(svc.page(id, null, 15)?.entries.length, 15);
    console.log(name, "first page (ms)", (performance.now() - start).toFixed(2));
    await bench(`${name} page`, () => svc.page(id, null, 15));
    await bench(`${name} turns`, () => svc.turns(id));
    lag.enable();
    await bench(`${name} HTTP page`, async () => {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/sessions/${id}/entries?limit=15`);
      assert.equal(res.status, 200);
      return (await res.json()).entries;
    });
    lag.disable();
    console.log(name, "HTTP loop p99 (ms)", (lag.percentile(99) / 1e6).toFixed(2));
    lag.reset();
  }
  assert.equal(svc.agy!.pendingQuestion(agy)?.id, `s${count}:0`);
  await bench("AGY pending", () => svc.agy!.pendingQuestion(agy));
  await bench("AGY rewrite + page", () => {
    fs.appendFileSync(log, json(ask));
    return svc.page(agy, null, 15);
  });
  console.log("sample SHA256", digest.digest("hex"), "peak RSS KiB", process.resourceUsage().maxRSS);
} finally {
  lag.disable();
  server.closeAllConnections();
  server.close();
  svc.stop();
  fs.rmSync(root, { recursive: true, force: true });
}
