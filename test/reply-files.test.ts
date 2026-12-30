import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Api } from "../server/api.ts";
import { Service } from "../server/service.ts";
import { fileSpans, replyFile } from "../server/reply-files.ts";
import { sessionDirFor } from "../server/session-index.ts";

test("file references keep the original Markdown offsets, not the link label or part of a URL", () => {
  const text = "文档 📄 [报告](<docs/发布 说明.md>)、`src/main.ts:42` 和 ./data.csv.\n\nhttps://example.org/file.html ![图](pic.png) [官网](https://example.org/README.md)";
  assert.deepEqual(fileSpans(text).map(s => text.slice(s.start, s.end)), ["[报告](<docs/发布 说明.md>)", "`src/main.ts:42`", "./data.csv"]);
  assert.equal(fileSpans("file.md ".repeat(300)).length, 128);
});

test("paired file previews follow explicit cross-project links only in current assistant replies", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-files-"));
  const cwd = path.join(root, "demo"), dir = sessionDirFor(root, cwd);
  fs.mkdirSync(dir);
  fs.mkdirSync(cwd);
  const html = "<h2>报告</h2><script>unused()</script>";
  fs.writeFileSync(path.join(cwd, "report.html"), html);
  fs.writeFileSync(path.join(cwd, "note 1.md"), "# 标题");
  fs.writeFileSync(path.join(cwd, "report.json"), "{}");
  fs.writeFileSync(path.join(root, "other.json"), "[]");
  fs.writeFileSync(path.join(cwd, "big.md"), Buffer.alloc(1024 * 1024 + 1));
  const text = `见 [页面](file://${cwd}/report.html) 和 [文档](note%201.md#intro) 或 \`report.json\`。[跨项目](file://${root}/other.json) [丢失](gone.md) [大文件](big.md)`;
  const reply = { role: "assistant", content: [{ type: "thinking", thinking: text }, { type: "text", text }] };
  const rows = [{ type: "session", id: "sample", cwd },
    { type: "message", id: "u", parentId: null, message: { role: "user", content: text } },
    { type: "message", id: "old", parentId: "u", message: reply },
    { type: "message", id: "a", parentId: "u", message: reply }];
  fs.writeFileSync(path.join(dir, "test_sample.jsonl"), rows.map(r => JSON.stringify(r) + "\n").join(""));
  const uuid = "aaaa1234-bbcc-4abc-8ddd-000000000000";
  const logs = path.join(root, "brain", uuid, ".system_generated/logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", source: "MODEL", content: text }) + "\n");
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT)");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, 'Test', '', ?, '', '')").run(uuid, JSON.stringify([pathToFileURL(cwd).href]));
  db.close();
  const svc = new Service({ stateDir: root, agentDir: root, agyDir: root, sessionsDir: root, bridgeSock: path.join(root, "unused"), hcBin: "/bin/false" });
  svc.projects = [{ key: "demo", name: "demo", path: cwd }];
  let paired = false;
  svc.auth.authenticate = () => paired ? { id: "demo" } as any : null;
  const api = new Api(svc, { publicHosts: [], staticDir: path.join(root, "empty") });
  const server = http.createServer((req, res) => api.handle(req, res));
  t.after(() => { server.closeAllConnections(); server.close(); svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await svc.rescan();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}/api/sessions/`;
  const get = (offset: number, entry = "a", block = 1, sid = "sample") => fetch(`${base}${sid}/entries/${entry}/files/${block}/${offset}`);
  const start = text.indexOf("[");
  assert.equal((await get(start)).status, 401);
  paired = true;
  const page = await (await fetch(base + "sample/entries")).json();
  assert.deepEqual(page.entries[1].blocks[1].files, fileSpans(text));
  const response = await get(start);
  assert.match(response.headers.get("content-type")!, /^application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { kind: "html", name: "report.html", content: html });
  assert.deepEqual(await (await get(text.indexOf("[文档"))).json(), { kind: "markdown", name: "note 1.md", content: "# 标题" });
  assert.deepEqual(await (await get(text.indexOf("`"), "s0", 0, `antigravity:${uuid}`)).json(), { kind: "text", name: "report.json", content: "{}" });
  for (const [offset, id, block] of [[start, "old", 1], [start, "u", 0], [start, "a", 0], [text.indexOf("report.html"), "a", 1], [start, "a", 2]] as const) {
    assert.equal((await get(offset, id, block)).status, 404);
  }
  for (const [entry, block, session] of [["a", 1, "sample"], ["s0", 0, `antigravity:${uuid}`]] as const) {
    assert.deepEqual(await (await get(text.indexOf("[跨项目"), entry, block, session)).json(), { kind: "text", name: "other.json", content: "[]" });
  }
  for (const [label, status, code] of [["[丢失", 404, "FILE_NOT_FOUND"], ["[大文件", 413, "PREVIEW_TOO_LARGE"]] as const) {
    const res = await get(text.indexOf(label));
    assert.equal(res.status, status);
    const { error } = await res.json();
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /或/);
  }
  svc.projects = [];
  assert.equal((await get(start)).status, 404);
});

test("file preview rejects untrusted paths, private files, symlinks, binary data and oversized files", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-file-scope-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "demo");
  fs.mkdirSync(path.join(cwd, ".private"), { recursive: true });
  for (const name of ["../outside.md", ".private/x.md", "auth.json", "tokens.txt", "report.pdf", "x.md", "diagram.svg"]) fs.writeFileSync(path.join(cwd, name), "ok");
  fs.symlinkSync(path.join(cwd, "x.md"), path.join(cwd, "alias.md"));
  fs.symlinkSync(cwd, path.join(cwd, "nested"));
  fs.writeFileSync(path.join(cwd, "blob.txt"), Buffer.from([255, 254]));
  fs.writeFileSync(path.join(cwd, "large.md"), Buffer.alloc(1024 * 1024 + 1, 65));
  for (const name of ["../outside.md", path.join(root, "outside.md"), "%2e%2e/outside.md"]) {
    assert.equal((await replyFile(cwd, `[file](${name})`, 0))?.content, "ok");
  }
  fs.writeFileSync(path.join(cwd, "binary.txt"), "a\0b");
  fs.writeFileSync(path.join(cwd, "fake.png"), "hello");
  for (const [name, code] of [["alias.md", "SYMLINK"], ["nested/x.md", "SYMLINK"], ["blob.txt", "INVALID_UTF8"],
    ["binary.txt", "BINARY_FILE"], ["large.md", "PREVIEW_TOO_LARGE"], ["report.pdf", "UNSUPPORTED_TYPE"], ["fake.png", "INVALID_IMAGE"]]) {
    await assert.rejects(replyFile(cwd, `[file](${name})`, 0), { code });
  }
  for (const name of [".private/x.md", "auth.json", "tokens.txt", "https://example.org/x.md", "file://other/x.md", "//x.md"]) {
    assert.equal(await replyFile(cwd, `[file](${name})`, 0), null, name);
  }
});
