import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { Api } from "../server/api.ts";
import { Service } from "../server/service.ts";
import { replyFile } from "../server/reply-files.ts";
import { markdownImage, parsePhotos } from "../server/images.ts";
import { sessionDirFor } from "../server/session-index.ts";

const png = fs.readFileSync(new URL("../web/public/apple-touch-icon.png", import.meta.url));
const image = { mimeType: "image/png", data: png.toString("base64") };

test("reject invalid images and strip unexpected fields before forwarding", () => {
  assert.deepEqual(parsePhotos([{ ...image, name: "ignored", type: "other" }]), [{ ...image, type: "image" }]);
  for (const bad of [null, {}, [null], [{ ...image, mimeType: "image/jpeg" }], [{ ...image, data: image.data + "!" }],
    [{ ...image, data: "A".repeat(600000) }], [image, image, image, image]]) {
    assert.throws(() => parsePhotos(bad));
  }
});

test("Markdown images use the original assistant block and a paired, project-scoped preview", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-preview-"));
  const cwd = path.join(root, "demo");
  const dir = sessionDirFor(root, cwd);
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(cwd, "docs"), { recursive: true });
  // Synthetic 1x1 lossless WebP, independent of screenshots or local data.
  const webp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
  fs.writeFileSync(path.join(cwd, "docs/ui-preview.webp"), webp);
  fs.writeFileSync(path.join(cwd, "docs/图 1.png"), png);
  const text = "📱 预览\n\n![首页](docs/ui-preview.webp)\n\n![图](<docs/图 1.png>)";
  const rows = [{ type: "session", id: "demo", cwd },
    { type: "message", id: "u", parentId: null, message: { role: "user", content: text } },
    { type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "thinking", thinking: text }, { type: "text", text }] } }];
  fs.writeFileSync(path.join(dir, "sample_demo.jsonl"), rows.map((row) => JSON.stringify(row) + "\n").join(""));
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: root, bridgeSock: path.join(root, "unused"), hcBin: "/bin/false" });
  svc.projects = [{ key: "m:demo", name: "demo", path: cwd }];
  await svc.rescan();
  let paired = false;
  svc.auth.authenticate = () => paired ? { id: "mock" } as any : null;
  const api = new Api(svc, { publicHosts: [], staticDir: path.join(root, "empty") });
  const server = http.createServer((req, res) => api.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}/api/sessions/demo/entries`;
  const get = (offset: number, block = 1, id = "a") => fetch(`${base}/${id}/markdown-images/${block}/${offset}`);
  const start = text.indexOf("![");
  assert.equal((await get(start)).status, 401);
  paired = true;
  const page = await (await fetch(base)).json();
  assert.deepEqual(page.entries[1].blocks[1].imageSource, { entryId: "a", block: 1 });
  const picture = await get(start);
  assert.equal(picture.headers.get("content-type"), "image/webp");
  assert.equal(picture.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), webp);
  assert.deepEqual(Buffer.from(await (await get(text.lastIndexOf("!["))).arrayBuffer()), png);
  assert.equal((await get(start + 1)).status, 404);
  assert.equal((await get(start, 0)).status, 404);
  assert.equal((await get(start, 0, "u")).status, 404);
  svc.projects = [];
  assert.equal((await get(start)).status, 404);
  fs.writeFileSync(path.join(root, "outside.png"), png);
  assert.equal((await replyFile(cwd, "![test](../outside.png)", 0))?.content, `data:image/png;base64,${png.toString("base64")}`);
  fs.symlinkSync(path.join(root, "outside.png"), path.join(cwd, "link.png"));
  fs.writeFileSync(path.join(cwd, "not.png"), "this is not a picture");
  for (const destination of ["../outside.png", "link.png", "not.png", "https://example.org/image.jpg", "docs/gone.png"]) {
    assert.equal(await markdownImage(cwd, `![test](${destination})`, 0), null);
  }
});

test("HTTP photos: require pairing and a new bridge, deduplicate, read user images only on demand", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-photos-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // No hc process or real agent is started. All paths are within the temporary directory.
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: root, bridgeSock: path.join(root, "unused"), hcBin: "/bin/false" });
  let paired = false;
  svc.auth.authenticate = () => paired ? { id: "mock" } as any : null;
  const calls: any[] = [];
  svc.bridges.command = async (_, cmd, args) => { calls.push({ cmd, args }); return { delivered: "now" }; };
  svc.herdr.call = async () => { assert.fail("never type an image into a terminal"); };
  const api = new Api(svc, { publicHosts: [], staticDir: path.join(root, "empty") });
  const server = http.createServer((req, res) => api.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const session = `http://127.0.0.1:${addr.port}/api/sessions/demo`;
  const post = (body: object) => fetch(`${session}/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const body = { clientMessageId: "one-photo", images: [image] };
  assert.equal((await post(body)).status, 401);
  paired = true;
  assert.equal((await post(body)).status, 409);
  const hello = { terminal: "fake", sessionId: "demo", imageMessages: false };
  svc.bridges.conns.set("demo", { hello, connectedAt: 1 } as any);
  assert.equal((await post({ ...body, text: "caption" })).status, 409);
  assert.equal(calls.length, 0);
  hello.imageMessages = true;
  assert.equal((await post({ ...body, images: [] })).status, 400);
  assert.equal((await post({ ...body, text: "x".repeat(2 ** 21) })).status, 413);
  assert.equal((await post(body)).status, 200);
  assert.equal((await (await post(body)).json()).duplicate, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "send");
  assert.deepEqual(calls[0].args.images, [{ type: "image", ...image }]);
  assert.equal(fs.readFileSync(path.join(root, "sent.json"), "utf8").includes(image.data), false);

  const file = path.join(root, "mock.jsonl");
  const content = [{ type: "text", text: "caption" }, { type: "image", ...image }];
  const rows = [{ type: "session", id: "demo" }, { type: "message", id: "a", parentId: null, message: { role: "user", content } },
    { type: "message", id: "b", parentId: "a", message: { role: "system", content } }];
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  svc.sessionFile = () => file;
  const get = (id: string, index: number) => fetch(`${session}/entries/${id}/images/${index}`);
  const page = await (await fetch(`${session}/entries`)).json();
  assert.equal(page.entries[0].images, 1);
  assert.ok(!JSON.stringify(page).includes(image.data));
  const photo = await get("a", 0);
  assert.equal(photo.headers.get("content-type"), "image/png");
  assert.equal(photo.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), png);
  assert.equal((await get("b", 0)).status, 404);
  assert.equal((await get("a", 1)).status, 404);
  paired = false;
  assert.equal((await get("a", 0)).status, 401);
});
