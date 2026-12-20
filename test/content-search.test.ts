import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { Api } from "../server/api.ts";
import { Service } from "../server/service.ts";
import { sessionDirFor } from "../server/session-index.ts";

const project = { key: "p", name: "Demo", path: "/demo" };
const line = (row: object) => JSON.stringify(row) + "\n";
const msg = (id: string, parentId: string | null, role: string, content: unknown, extra: object = {}) =>
  line({ type: "message", id, parentId, message: { role, content, ...extra } });
const reply = (id: string, parentId: string, text: string) => msg(id, parentId, "assistant", [{ type: "text", text }], { stopReason: "stop" });

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-search-"));
  const sessionsDir = path.join(root, "sessions");
  const folder = sessionDirFor(sessionsDir, project.path);
  fs.mkdirSync(folder, { recursive: true });
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir, bridgeSock: path.join(root, "unused"), hcBin: "/bin/false" });
  svc.projects = [project];
  svc.herdr.call = async () => assert.fail("search must not access the terminal");
  t.after(() => { svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const write = (id: string, entries: string) => {
    const file = path.join(folder, `${id}.jsonl`);
    fs.writeFileSync(file, line({ type: "session", id, cwd: project.path }) + line({ type: "session_info", id: "title", parentId: null, name: id }) + entries);
    return file;
  };
  const find = (query: string) => svc.search.find(query, svc.tree().projects);
  return { svc, root, folder, write, find };
}

test("search: paired POST returns only a short excerpt, combines project and body, and prefers questions", async (t) => {
  const { root, svc, write } = fixture(t);
  write("answer", msg("a", "title", "user", "other") + reply("b", "a", "支持   Markdown 表格"));
  write("question", msg("a", "title", "user", "需要 Markdown，" + "文".repeat(900) + "隐藏尾巴") + reply("b", "a", "不重复展示 markdown"));
  write("Markdown", msg("a", "title", "user", "Markdown"));
  await svc.rescan();
  assert.ok(!JSON.stringify(svc.tree()).includes("隐藏尾巴"));
  let paired = false;
  svc.auth.authenticate = () => paired ? { id: "test" } as any : null;
  const api = new Api(svc, { publicHosts: [], staticDir: root });
  const server = http.createServer((req, res) => api.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}/api/search`;
  const post = (query: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }) });
  assert.equal((await post("markdown")).status, 401);
  paired = true;
  for (const q of [null, [], "   ", "a", "x".repeat(101), "1 2 3 4 5 6 7 8 9"]) assert.equal((await post(q)).status, 400);
  const response = await post("  DEMO  mArkDown ");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json();
  assert.deepEqual(data.hits.map((h: any) => [h.id, h.role, h.match]), [["question", "user", "Markdown"], ["answer", "assistant", "Markdown"]]);
  assert.equal(data.hits[1].after, " 表格");
  assert.ok(!JSON.stringify(data).includes("隐藏尾巴"));
  assert.equal(data.more, false);
  assert.equal(data.partial, false);
});

test("search: respect pi branch, partial lines, message boundaries, roles and attachment privacy", async (t) => {
  const { svc, write, find, folder } = fixture(t);
  const file = write("sample", msg("a", "title", "user", [{ type: "image", data: "privatephoto" }, { type: "text", text: "图片预览" }]) +
    reply("abandoned", "a", "privatebranch") + msg("b", "a", "system", "privatesystem") +
    msg("c", "b", "toolResult", "privateoutput") + msg("d", "c", "assistant", [{ type: "text", text: "privateinterim" }, { type: "toolCall", name: "privatecall" }]) +
    msg("e", "d", "assistant", [{ type: "text", text: "privatefailed" }], { stopReason: "error", errorMessage: "privateerror" }) +
    msg("f", "e", "assistant", [{ type: "thinking", thinking: "privatethinking" }, { type: "text", text: "长按放大" }]) +
    msg("g", "f", "user", "privatepartial").trimEnd());
  fs.symlinkSync(file, path.join(folder, "link.jsonl"));
  await svc.rescan();
  assert.equal(svc.tree().projects[0].sessions.length, 1);
  const [hidden, combined] = await Promise.all([find("private"), find("图片 放大")]);
  assert.equal(hidden.hits.length, 0);
  assert.equal(combined.hits[0].match, "图片");
  assert.equal((await find("图片 missing")).hits.length, 0);
  fs.appendFileSync(file, "\n");
  await svc.rescan();
  assert.equal((await find("privatepartial")).hits.length, 1);
  write("sample", msg("a", "title", "user", "重写后的内容"));
  await svc.rescan();
  assert.equal((await find("privatepartial")).hits.length, 0);
  assert.equal((await find("重写")).hits.length, 1);
  svc.projects = [];
  await svc.rescan();
  assert.equal((await find("重写")).hits.length, 0);
});

test("search: cap scanned bytes, message counts and text, keeping long conclusions", async (t) => {
  const { svc, write, find } = fixture(t);
  let history = msg("old", "title", "user", "outsidewindow") + msg("tool", "old", "toolResult", "大".repeat(190000));
  for (let i = 0; i < 13; i++) {
    history += msg(`u${i}`, i ? `a${i - 1}` : "tool", "user", `prompt-${i}!`);
    history += reply(`a${i}`, `u${i}`, `answer-${i}!`);
  }
  write("long", history + reply("last", "a12", "开头" + "a".repeat(900) + "middlemarker" + "z".repeat(900) + "最终结论"));
  await svc.rescan();
  for (const q of ["outsidewindow", "prompt-0!", "answer-5!", "middlemarker"]) assert.equal((await find(q)).hits.length, 0, q);
  for (const q of ["prompt-1!", "answer-6!", "开头", "最终结论"]) assert.equal((await find(q)).hits.length, 1, q);
});

test("search: cap result count and isolate missing files", async (t) => {
  const { svc, write, find } = fixture(t);
  for (let i = 0; i < 42; i++) write(`s${i}`, msg("a", "title", "user", "目标文本"));
  const removed = write("unavailable", msg("a", "title", "user", "移除"));
  await svc.rescan();
  fs.unlinkSync(removed);
  const result = await find("目标");
  assert.equal(result.hits.length, 40);
  assert.equal(result.more, true);
  assert.equal(result.partial, true);
  await svc.rescan();
  assert.equal((await find("移除")).partial, false);
});
