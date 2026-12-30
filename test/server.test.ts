import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { HistoryCache, SessionFile, leadingString, normalizeEntry, TOOL_TEXT_LIMIT } from "../server/history.ts";
import { agyEditor, menuMatches, rewindClearCount, rewindMenu, rewindOpen, samePrompt } from "../server/agy.ts";
import { SessionIndex, sessionDirFor, parentIdOf } from "../server/session-index.ts";
import { Hub } from "../server/hub.ts";
import { Auth, createPairing } from "../server/auth.ts";
import { Dedupe } from "../server/dedupe.ts";
import { buildTree, liveSessions, sessionFromArgv } from "../server/tree.ts";
import { LiveState } from "../server/live-state.ts";
import { normalize } from "../org-core/org.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hm-test-"));
const line = (o: object) => JSON.stringify(o) + "\n";

function writeSession(dir: string, id: string, rows: object[], extra: object = {}) {
  const file = path.join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  fs.writeFileSync(file, line({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/p", ...extra }) + rows.map(line).join(""));
  return file;
}

const msg = (id: string, parentId: string | null, message: object) => ({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:01.000Z", message });

test("pi history: recent pages stop early and stale cursors never cross a branch", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = Array.from({ length: 600 }, (_, i) => msg(`m${i}`, i ? `m${i - 1}` : null, { role: "user", content: `${i}` }));
  const file = writeSession(dir, "many", [...rows,
    msg("abandoned", "m599", { role: "user", content: "off-branch" }),
    { type: "custom", id: "hidden", parentId: "m599", data: {} },
    msg("last", "hidden", { role: "user", content: "last" }),
  ]);
  const sf = new SessionFile(file);
  sf.update();
  let reads = 0;
  const get = sf.byId.get.bind(sf.byId);
  sf.byId.get = (id) => { reads++; return get(id); };
  const latest = sf.page(null, 2);
  assert.deepEqual(latest.entries.map((e) => e.id), ["m599", "last"]);
  assert.equal(latest.hasMore, true);
  assert.ok(reads <= 4, `visited ${reads} refs for two visible entries`);
  for (const id of ["hidden", "abandoned", "missing"]) assert.deepEqual(sf.page(id, 2), latest);
  assert.deepEqual(sf.page("m0", 2), { entries: [], hasMore: false, leafId: "last" });
  const turns = sf.turns();
  assert.equal(turns.length, 500);
  assert.equal(turns[0].id, "m101");
  assert.equal(turns.at(-1)?.id, "last");
  reads = 0;
  assert.deepEqual(sf.turns(), turns);
  assert.equal(reads, 0);
  fs.appendFileSync(file, line(msg("cycle", "cycle", { role: "user", content: "cycle" })));
  sf.update();
  assert.deepEqual(sf.turns().map((e) => e.id), ["cycle"]);
  assert.deepEqual(sf.page(null, 2).entries.map((e) => e.id), ["cycle"]);
  fs.writeFileSync(file, line({ type: "session", id: "other" }) + line(msg("new", null, { role: "user", content: "new" })));
  sf.update();
  assert.deepEqual(sf.turns().map((e) => e.id), ["new"]);
});

test("cold history is shared; previews avoid extra reads and follow rewrites, partial lines and rewinds", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prompt = (id: string, parent: string | null, text: string) => msg(id, parent, { role: "user", content: text });
  const file = writeSession(dir, "history", [prompt("a", null, "first"), prompt("b", "a", "second")]);
  const cache = new HistoryCache();
  const primed = t.mock.method(SessionFile.prototype, "prime");
  await Promise.all([cache.prime(file), cache.prime(file)]);
  assert.equal(primed.mock.callCount(), 1);
  const sf = cache.get(file);
  const read = t.mock.method(fs, "readSync");
  assert.deepEqual(sf.turns().map((x) => x.text), ["first", "second"]);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(sf.page(null, 15).entries.map((e) => e.id), ["a", "b"]);
  assert.equal(read.mock.callCount(), 1);
  const partial = line(prompt("c", "a", "new branch"));
  fs.appendFileSync(file, partial.slice(0, -1));
  assert.equal(cache.get(file).leafId, "b");
  fs.appendFileSync(file, "\n");
  assert.deepEqual(cache.get(file).turns().map((x) => x.text), ["first", "new branch"]);
  const rewritten = fs.readFileSync(file, "utf8").replace("first", "FIRST");
  fs.writeFileSync(file, rewritten);
  fs.utimesSync(file, 1, 1);
  assert.equal(cache.get(file).turns()[0].text, "FIRST");
  assert.equal(sf.generation, 1);
});

test("history: branch, paging, visibility, appends, truncation", () => {
  const dir = tmp();
  const big = "x".repeat(TOOL_TEXT_LIMIT + 10);
  const file = writeSession(dir, "s1", [
    msg("a", null, { role: "system", content: "", sections: {} }),
    msg("b", "a", { role: "user", content: "hello" }),
    msg("c", "b", { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "hi" }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }] }),
    msg("d", "c", { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: big }], isError: false }),
    { type: "custom", id: "e", parentId: "d", timestamp: "x", customType: "k", data: {} },
    msg("f", "b", { role: "assistant", content: [{ type: "text", text: "other branch" }] }),
    msg("g", "e", { role: "user", content: [{ type: "text", text: "next" }, { type: "image", data: "", mimeType: "image/png" }] }),
  ]);
  const sf = new SessionFile(file);
  sf.update();
  assert.equal(sf.header.id, "s1");
  assert.equal(sf.leafId, "g");
  assert.deepEqual(
    sf.branch().map((r) => r.id),
    ["a", "b", "c", "d", "e", "g"],
  );
  const p = sf.page(null, 2);
  assert.deepEqual(
    p.entries.map((e) => e.id),
    ["d", "g"],
  ); // system and custom entries are hidden; "f" is off-branch
  assert.equal(p.hasMore, true);
  const d = p.entries[0];
  assert.ok(d.kind === "toolResult" && d.truncated && d.text.length === TOOL_TEXT_LIMIT);
  const g = p.entries[1];
  assert.ok(g.kind === "user" && g.images === 1 && g.text === "next");
  const older = sf.page("d", 10);
  assert.deepEqual(
    older.entries.map((e) => e.id),
    ["b", "c"],
  );
  assert.equal(older.hasMore, false);

  // append, with a partial last line that must wait
  fs.appendFileSync(file, line(msg("h", "g", { role: "assistant", content: [{ type: "text", text: "ok" }] })) + '{"type":"message","id":"i"');
  const added = sf.update();
  assert.deepEqual(
    added.map((r) => r.id),
    ["h"],
  );
  fs.appendFileSync(file, ',"parentId":"h","timestamp":"t","message":{"role":"user","content":"z"}}\n');
  assert.deepEqual(
    sf.update().map((r) => r.id),
    ["i"],
  );

  // replaced file: index rebuilt, generation bumped
  const gen = sf.generation;
  fs.rmSync(file);
  writeSession(dir, "s1", [msg("z", null, { role: "user", content: "fresh" })]);
  sf.update();
  assert.equal(sf.generation, gen + 1);
  assert.equal(sf.leafId, "z");
});

test("history: prompts on the current branch, reading only the start of very large lines", () => {
  const dir = tmp();
  const photo = { type: "image", mimeType: "image/png", data: "A".repeat(200_000) };
  const file = writeSession(dir, "s1", [
    msg("a", null, { role: "user", content: "第一轮\n  提问" }),
    msg("b", "a", { role: "assistant", content: [] }),
    msg("c", "b", { role: "user", content: [{ type: "text", text: "看图：" + "很长".repeat(100) }, photo] }),
    msg("d", "b", { role: "user", content: [photo, { type: "text", text: "先图后字" }] }),
    msg("e", "d", { role: "user", content: "最后一条" }),
  ]);
  const sf = new SessionFile(file);
  sf.update();
  // "c" is on an abandoned branch; "d" is too big to parse and starts with a photo.
  assert.deepEqual(sf.turns().map((t) => [t.id, t.text]), [["a", "第一轮 提问"], ["d", ""], ["e", "最后一条"]]);
  assert.equal(sf.turns()[1].ts, "2026-01-01T00:00:01.000Z");
  assert.equal(leadingString('{"text":"半个\\u4e', "text"), "半个");
  assert.equal(leadingString('{"text":"引号\\"和断开\\', "text"), '引号"和断开');
  assert.equal(leadingString('{"content":[{"text":"在里面"}]}', "content"), "");
});

test("AGY screen: picker rows, the input box and matching rows against the log", () => {
  const rule = "─".repeat(118);
  const picker = ["", "  tok0 tok1", rule, ">", rule, "Rewind Conversation", "", "  AGYDEMO alpha", "    (just now)", "",
    "> AGYDEMO bravo", "    (just now)", "", "  (current)", "", "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel", " ".repeat(120)].join("\n");
  const items = rewindMenu(picker)!;
  assert.deepEqual(items.items, [{ text: "AGYDEMO alpha", selected: false }, { text: "AGYDEMO bravo", selected: true }, { text: "(current)", selected: false }]);
  assert.equal(agyEditor(picker), "");
  assert.ok(menuMatches(items, ["AGYDEMO alpha", "AGYDEMO bravo"], 1));
  assert.ok(!menuMatches(items, ["AGYDEMO alpha", "AGYDEMO bravo"], 0));
  assert.ok(!menuMatches(items, ["别的", "AGYDEMO bravo"], 1));
  assert.equal(rewindMenu("> AGYDEMO alpha\nKeyboard:"), null);
  // A list taller than the panel shows only a window of prompts plus its scroll position (AGY 1.5.14).
  const scrolled = picker.replace("  (current)", "  (current)\n  [2-3 of 3 items]").replace("  AGYDEMO alpha\n    (just now)\n", "");
  const windowed = rewindMenu(scrolled)!;
  assert.deepEqual(windowed.items.map((i) => i.text), ["AGYDEMO bravo", "(current)"]);
  assert.ok(menuMatches(windowed, ["AGYDEMO alpha", "AGYDEMO bravo"], 1));
  assert.ok(rewindOpen(scrolled) && rewindOpen(picker.replace("> AGYDEMO bravo", "? 认不出的行")));
  assert.ok(!rewindOpen(rule + "\n>\n" + rule + "\n? for shortcuts"));
  const box = ["> AGYDEMO alpha", "", "  tok0", rule.slice(0, 60), rule, "> AGYDEMO charlie", "  第二行", rule, "? for shortcuts"].join("\n");
  assert.equal(agyEditor(box), "AGYDEMO charlie\n第二行");
  assert.equal(agyEditor("Loading…"), null);
  // A background task strip between the input box and the footer must not hide the box.
  const task = [rule, ">", rule, "  ● [20:48:26] brainctl exec running", rule, "? for shortcuts  gemini"].join("\n");
  assert.equal(agyEditor(task), "");
  const typed = [rule, "> AGYDEMO delta", "  第二行", rule, "  ● [20:48:26] brainctl exec running", rule, "? for shortcuts"].join("\n");
  assert.equal(agyEditor(typed), "AGYDEMO delta\n第二行");
  // The picker cuts long prompts; short ones must match exactly.
  assert.ok(samePrompt("请把整个移动端的分支与回退流程重新梳理…", "请把整个移动端的分支与回退流程重新梳理一遍"));
  // AGY 1.5.14 truncates rows by bytes and can split the last CJK character.
  assert.ok(samePrompt("第4个问题：请检查这一段很长的说明文字，请检查这一段\uFFFD...", "第4个问题：请检查这一段很长的说明文字，请检查这一段很长的说明文字，"));
  assert.ok(!samePrompt("第4个问题：请检查这一段很长的说明文字，请检查这一段\uFFFD...", "第5个问题：请检查这一段很长的说明文字，请检查这一段很长的"));
  assert.ok(!samePrompt("继续", "继续看看"));
});

test("AGY clears only a complete restored prompt and counts real lines, not soft wraps", () => {
  assert.equal(rewindClearCount("开头\n换行\n\n  text\nwrapped", "开头换行\n\n  text wrapped"), 4);
  assert.equal(rewindClearCount("开头\n换行", "开头换行"), 1);
  assert.equal(rewindClearCount("↑ 3 more lines\n尾部", "完整提问\n尾部"), 0);
  assert.equal(rewindClearCount("开头\n另一个草稿", "开头\n换行"), 0);
  assert.equal(rewindClearCount("只显示开头", "只显示开头和结尾"), 0);
});

test("AGY rewind anchors a desktop fork's visible suffix by native position, not a repeated prompt", () => {
  const screen = ["Rewind Conversation", "  parent", "> repeat", "  repeat", "  (current)", "  [31-34 of 34 items]", "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel"].join("\n");
  const menu = rewindMenu(screen)!;
  const prompts = ["repeat", "repeat"];
  assert.ok(menuMatches(menu, prompts, 0, 31));
  assert.ok(!menuMatches(menu, prompts, 0, 30));
  assert.ok(!menuMatches(menu, prompts, 1, 31));
  assert.ok(!menuMatches(menu, ["repeat", "edited"], 0, 31));
  assert.equal(rewindMenu(screen.replace("31-34", "30-34")), null);
  assert.equal(rewindMenu(screen.replace("of 34", "of 33")), null);
  const away = screen.replace("  (current)\n", "").replace("31-34", "31-33");
  assert.ok(menuMatches(rewindMenu(away)!, prompts, 0, 31));
  assert.ok(!menuMatches(rewindMenu(away.replace("31-33", "30-32"))!, prompts, 0, 31));
});

test("normalizeEntry hides non-display custom messages and keeps compaction", () => {
  assert.equal(normalizeEntry({ type: "custom_message", id: "x", display: false, content: "c" }), null);
  const c = normalizeEntry({ type: "compaction", id: "y", summary: "s", tokensBefore: 10 });
  assert.equal(c?.kind, "compaction");
});

test("session index: names, first message, fork parent, incremental append", async () => {
  const root = tmp();
  const dir = sessionDirFor(root, "/home/u/proj");
  assert.equal(path.basename(dir), "--home-u-proj--");
  fs.mkdirSync(dir, { recursive: true });
  const file = writeSession(dir, "s2", [msg("b", null, { role: "user", content: "  first   line\nmore " }), { type: "session_info", id: "c", parentId: "b", name: "One" }], { parentSession: "/x/2026_parentid.jsonl" });
  const idx = new SessionIndex({ sessionsDir: root, trashDir: path.join(root, "trash") });
  let [s] = await idx.scanProject("/home/u/proj");
  assert.equal(s.id, "s2");
  assert.equal(s.first, "first line more");
  assert.equal(s.name, "One");
  assert.equal(s.parent, "parentid");
  fs.appendFileSync(file, line({ type: "session_info", id: "d", parentId: "c", name: "Two" }));
  [s] = await idx.scanProject("/home/u/proj");
  assert.equal(s.name, "Two");
  assert.deepEqual(s.names, ["One", "Two"]);
  assert.equal(parentIdOf(null), null);
});

test("a delayed scan keeps the last snapshot, coalesces refreshes, and drops superseded projects", async (t) => {
  const root = tmp();
  const { Service } = await import("../server/service.ts");
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: root, bridgeSock: path.join(root, "none"), hcBin: "/bin/false" });
  t.after(() => { svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const projects = ["a", "b"].map((key) => ({ key, path: `/${key}`, name: key }));
  for (const p of projects) {
    const dir = sessionDirFor(root, p.path);
    fs.mkdirSync(dir);
    writeSession(dir, p.key, []);
  }
  svc.projects = [projects[0]];
  await svc.rescan();
  const scan = svc.index.scanProject.bind(svc.index);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  svc.index.scanProject = async (cwd) => {
    calls.push(cwd);
    await gate;
    return scan(cwd);
  };
  const pending = svc.rescan();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["/a"]);
  assert.deepEqual([...svc.index.byId.keys()], ["a"]);
  svc.projects = [projects[1]];
  for (let i = 0; i < 5; i++) assert.equal(svc.rescan(), pending);
  release();
  await pending;
  assert.deepEqual(calls, ["/a", "/b"]);
  assert.deepEqual([...svc.index.byId.keys()], ["b"]);
  assert.deepEqual([...svc.sessionsByProject.keys()], ["b"]);
});

test("hub replay: fresh, replay, resync", () => {
  const hub = new Hub({ maxEvents: 3 });
  for (let i = 0; i < 5; i++) hub.publish("x", { i });
  assert.equal(hub.replay(null, null).mode, "fresh");
  assert.equal(hub.replay(4, hub.instanceId).entries.length, 1);
  assert.equal(hub.replay(1, hub.instanceId).mode, "resync"); // evicted
  assert.equal(hub.replay(9, null).mode, "resync"); // ahead
  assert.equal(hub.replay(4, "other").mode, "resync");
});

test("auth: single-use code, lockout, cookie credential", () => {
  const dir = tmp();
  let now = 1_000_000;
  const auth = new Auth(dir, () => now);
  const { code } = createPairing(dir, now);
  assert.throws(() => auth.pair("WRONGCOD", "x", ""), /不正确/);
  const { credential } = auth.pair(code.toLowerCase(), "phone", "ua");
  assert.throws(() => auth.pair(code, "x", ""), /不正确/); // used up
  const req: any = { headers: { cookie: `hm_device=${credential}` } };
  assert.equal(auth.authenticate(req)?.name, "phone");
  assert.equal(auth.authenticate({ headers: { cookie: `hm_device=${credential}x` } } as any), null);
  for (let i = 0; i < 5; i++) assert.throws(() => auth.pair("AAAAAAAA", "x", ""));
  const fresh = createPairing(dir, now);
  assert.throws(() => auth.pair(fresh.code, "x", ""), /锁定/);
  now += 11 * 60_000;
  const later = createPairing(dir, now);
  assert.ok(auth.pair(later.code, "x", "").credential);
  // expired code
  const old = createPairing(dir, now);
  now += 6 * 60_000;
  assert.throws(() => auth.pair(old.code, "x", ""), /过期/);
  // devices.json keeps only hashes
  assert.ok(!fs.readFileSync(path.join(dir, "devices.json"), "utf8").includes(credential.split(".")[1]));
});

test("dedupe survives a restart and forgets refusals", () => {
  const dir = tmp();
  const a = new Dedupe(dir);
  a.begin("k1", "s");
  a.finish("k1", { via: "bridge" });
  a.begin("k2", "s");
  a.forget("k2");
  const b = new Dedupe(dir);
  assert.equal(b.get("k1")?.state, "done");
  assert.equal(b.get("k2"), null);
});

test("tree: live mapping, folders, archive, order, spaces", () => {
  assert.equal(sessionFromArgv(["/bin/bash", "-lic", "export x=1; pi --session abc-1; exec bash -l"]), "abc-1");
  assert.equal(sessionFromArgv(["pi", "--session-id=xyz"]), "xyz");
  const herdrApp = {
    spaces: [{ id: "sp1", name: "P", folder: "/p", tabs: [{ id: "tb1", name: "T", root: { type: "row", children: [{ type: "block", id: "adopt:p:t1", content: { terminal: "t1" } }] } }] }],
  };
  const terminals = [
    { address: "t1", state: "live", status: { app: "pi", state: "working" }, labels: { "pi.session": "s1" }, argv: [], title: "π - S1 - p" },
    { address: "t2", state: "live", status: { app: "antigravity", state: "idle" }, labels: { "herdr.space": "sp1", "pi.harness": "antigravity" }, title: "agy" },
    { address: "t3", state: "finished", labels: { "pi.session": "s2" } },
  ];
  const live = liveSessions(terminals as any, herdrApp, [{ terminal: "t1", sessionId: "s1b" }]);
  assert.equal(live.sessions.get("s1b")?.status, "working"); // the bridge knows better than the label
  assert.equal(live.sessions.has("s2"), false);
  assert.equal(live.loose.length, 1);
  const org = normalize({
    projects: { "m:/p": { folders: [{ id: "f1", parentId: null, name: "F" }], placements: { s3: "f1", s4: "gone" }, order: ["s4", "s3"] } },
    archived: ["s5"],
    pins: [{ id: "s3", key: "m:/p", name: "S3" }],
  });
  const meta = (id: string, mtime: number) => ({ id, name: id.toUpperCase(), names: [], first: null, created: null, parent: null, mtime, size: 1, path: `/x/${id}`, cwd: "/p" });
  const tree = buildTree({ projects: [{ key: "m:/p", name: "P", path: "/p" }], org, index: new Map([["m:/p", [meta("s5", 5), meta("s3", 3), meta("s4", 2)]]]), live, herdrApp });
  const p = tree.projects[0];
  assert.deepEqual(
    p.sessions.map((s) => s.id),
    ["s4", "s3", "s5", "s1b", "terminal:t2:0"],
  );
  assert.equal(p.sessions.find((s) => s.id === "s3")?.folderId, "f1");
  assert.equal(p.sessions.find((s) => s.id === "s4")?.folderId, null); // placement into a deleted folder falls back to root
  assert.equal(p.sessions.find((s) => s.id === "s5")?.archived, true);
  assert.equal(p.sessions.find((s) => s.id === "s3")?.pinned, true);
  assert.equal(tree.spaces[0].tabs[0].panes[0].sessionId, "s1b");
  assert.equal(tree.spaces[0].projectKey, "m:/p");
});

test("phone snapshots track bridge runs and confirmed replies without changing terminal status", async (t) => {
  const root = tmp();
  const { Service } = await import("../server/service.ts");
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: root, bridgeSock: path.join(root, "none"), hcBin: "/bin/false" });
  t.after(() => { svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const status = { app: "pi", state: "done" };
  svc.herdr.terminals.set("t1", { address: "t1", state: "live", status, status_ms: 1234, turn: 7, created_ms: 10 });
  svc.bridges.conns.set("mock", { hello: { terminal: "t1", sessionId: "a" }, socket: { destroy() {} } } as any);
  svc.live.hello("a", "t1", null, null, true);
  const current = () => svc.tree().live[0];
  assert.equal(current().turn, 7);
  assert.equal(current().status, "done");
  assert.equal(current().completedAt, 1234);
  svc.live.event("a", { type: "agent_start" });
  assert.equal(current().status, "working");
  assert.equal(current().completedAt, undefined);
  assert.equal(svc.liveInfos().all[0].status, "done", "push and controls see the original hc state");
  status.state = "blocked";
  assert.equal(current().status, "blocked");
  status.state = "idle";
  svc.live.event("a", { type: "message_end", role: "assistant", stopReason: "stop" });
  assert.equal(current().status, "working", "wait for agent_settled");
  svc.live.event("a", { type: "agent_settled", ts: 5000 });
  assert.equal(current().status, "done");
  const completedAt = current().completedAt;
  assert.equal(completedAt, 5000);
  svc.live.event("a", { type: "agent_settled", ts: 5100 });
  svc.live.event("a", { type: "session_info_changed" });
  svc.herdr.onEvent("event", { type: "status", terminal: "t1", data: { status, status_ms: completedAt + 100 } });
  assert.equal(current().completedAt, completedAt);
  for (const stopReason of ["aborted", "error", "toolUse"]) {
    svc.live.event("a", { type: "agent_start" });
    assert.equal(current().status, "working");
    svc.live.event("a", { type: "message_end", role: "assistant", stopReason });
    svc.live.event("a", { type: "agent_settled", aborted: stopReason === "aborted" });
    assert.equal(current().status, "idle");
    assert.equal(current().completedAt, undefined);
  }
  svc.herdr.onEvent("event", { type: "status", terminal: "t1", data: { status: { app: "pi", state: "done" }, status_ms: 7890 } });
  assert.equal(current().completedAt, 7890);
  svc.herdr.onEvent("event", { type: "turn", terminal: "t1", data: { state: "done", turn: 8 } });
  assert.equal(current().turn, 8);
});

test("phone org edits: an org.json-only phone can move a session; the first edit seeds pi.org", async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { Service } = await import("../server/service.ts");
  const svc = new Service({ stateDir: root, agentDir: root, sessionsDir: path.join(root, "sessions"), bridgeSock: path.join(root, "none"), hcBin: "/bin/false" });
  t.after(() => svc.stop());
  fs.writeFileSync(path.join(root, "org.json"), JSON.stringify({
    version: 1, machine: "m", projects: [{ key: "m:/p", name: "P", path: "/p" }],
    org: { projects: { "m:/p": { folders: [{ id: "f1", parentId: null, name: "F", collapsed: false }], placements: {}, order: [] } }, pins: [], archived: [] },
  }));
  assert.equal(await svc.loadOrg(), true);
  assert.equal(svc.tree().orgEditable, true, "org.json alone is enough to edit");
  let doc: { version: number; value: any } = { version: 0, value: null };
  const calls: string[] = [];
  svc.herdr.call = async (method, params: any) => {
    calls.push(method);
    if (method === "doc.get") return doc;
    if (method === "doc.set") {
      if (params.version !== doc.version) throw Object.assign(new Error("conflict"), { kind: "conflict" });
      doc = { version: doc.version + 1, value: params.value };
      return { version: doc.version };
    }
    assert.fail(method);
  };
  await svc.orgOp({ type: "moveSession", key: "m:/p", sid: "antigravity:11111111-1111-4111-8111-111111111111", folderId: "f1" });
  assert.deepEqual(calls, ["doc.get", "doc.set", "doc.set"]); // seed pi.org from org.json, then apply the move
  assert.equal(doc.value.org.projects["m:/p"].placements["antigravity:11111111-1111-4111-8111-111111111111"], "f1");
  assert.equal(svc.orgShared, true);
  assert.deepEqual(svc.tree().projects[0].folders.map((f: any) => f.id), ["f1"]);
  await assert.rejects(svc.orgOp({ type: "moveSession", key: "m:/p", sid: "s", folderId: "gone" }), /不存在/);
});

test("steers stay listed from pi's ack until the message is in the transcript", () => {
  const hub = new Hub();
  const live = new LiveState(hub);
  live.hello("s", "t1", null, null, false);
  live.addSteer("s", "m1", "插话内容", 0);
  assert.equal(live.snapshot("s")!.steers.length, 1);
  assert.deepEqual(hub.entries.at(-1)!.event, "run");
  // pi starts the steered message before it writes it; keep showing it meanwhile.
  live.event("s", { type: "message_start", role: "user", text: "插话内容", images: 0 });
  assert.equal(live.snapshot("s")!.steers.length, 1);
  live.event("s", { type: "message_end", role: "user", text: "别的消息", images: 0 });
  assert.equal(live.snapshot("s")!.steers.length, 1);
  live.event("s", { type: "message_end", role: "user", text: "插话内容", images: 0 });
  assert.equal(live.snapshot("s")!.steers.length, 0);
  live.addSteer("s", "m2", "", 2);
  live.event("s", { type: "agent_settled" });
  assert.equal(live.snapshot("s")!.steers.length, 0);
  live.addSteer("s", "m3", "x", 0);
  live.closed("s");
  assert.equal(live.snapshot("s")!.steers.length, 0);
});
