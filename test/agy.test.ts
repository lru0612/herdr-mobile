import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { agyEditor, agyQueue } from "../server/agy.ts";
import { currentAgyModel, modelCompletion, modelConfirmed, modelPrompt, parseAgyModels } from "../server/agy-models.ts";
import { Service } from "../server/service.ts";
import { Api } from "../server/api.ts";
import { questionMenu, questionsOf, readAnswer } from "../server/agy-questions.ts";
import { TOOL_TEXT_LIMIT } from "../server/history.ts";
import { forkFolder } from "./fixtures/fork-org.ts";

const uuid = "18e51992-b9e6-48b0-b146-0c1779aaaaaa";
const sid = `antigravity:${uuid}`;
const project = { key: "m:/demo repo", name: "Demo", path: "/demo repo" };
const line = (step_index: number, type: string, fields: object = {}) =>
  JSON.stringify({ step_index, type, source: "MODEL", status: "DONE", created_at: "2026-12-15T10:00:00Z", ...fields }) + "\n";
const user = line(0, "USER_INPUT", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\n请检查\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>" });

function fixture(t: TestContext, content: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hm-agy-"));
  const agyDir = path.join(root, "agy");
  fs.mkdirSync(agyDir);
  const db = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT)`);
  const insert = (id: string, cwd: string, parent: string | null = null) => {
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)").run(id, "会话标题", "", JSON.stringify([pathToFileURL(cwd).href]), "2026-12-15 10:00:00.12+00:00", parent);
    const dir = path.join(agyDir, "brain", id, ".system_generated", "logs");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "transcript_full.jsonl");
  };
  const file = insert(uuid, project.path);
  fs.writeFileSync(file, content);
  const svc = new Service({ agyDir, stateDir: root, agentDir: root, sessionsDir: path.join(root, "sessions"), bridgeSock: path.join(root, "unused.sock"), hcBin: "/bin/false" });
  svc.projects = [project];
  svc.herdr.call = async () => { assert.fail("read-only history must not send terminal commands"); };
  t.after(() => { svc.stop(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, svc, file, insert, agyDir };
}

test("AGY: project-scoped, read-only WAL index and safe fallback to abridged logs", async (t) => {
  const { svc, insert, file } = fixture(t, user);
  fs.renameSync(file, path.join(path.dirname(file), "transcript.jsonl"));
  fs.writeFileSync(insert(uuid.replace(/a+$/, "bbbbbb"), project.path + "/other"), user);
  fs.writeFileSync(insert(uuid.replace(/a+$/, "cccccc"), project.path, uuid), line(0, "SYSTEM_MESSAGE", { content: "internal" }));
  fs.symlinkSync(path.join(path.dirname(file), "transcript.jsonl"), insert(uuid.replace(/a+$/, "dddddd"), project.path));
  await svc.rescan();
  const rows = svc.tree().projects[0].sessions;
  assert.deepEqual(rows.map((e) => [e.id, e.kind, e.title]), [[sid, "antigravity", "会话标题"]]);
  assert.equal(svc.page(sid, null, 15)?.entries.length, 1);
  assert.equal(svc.page("antigravity:../../outside", null, 15), null);
  svc.projects = [];
  await svc.rescan();
  assert.equal(svc.page(sid, null, 15), null);
});

test("AGY: search only explicit prompts and final visible text from the newest step version", async (t) => {
  const { svc, file } = fixture(t, user + line(4, "PLANNER_RESPONSE", { content: "old response" }) +
    line(1, "SYSTEM_MESSAGE", { content: "private system" }) + line(2, "GENERIC", { content: "private output" }) +
    line(3, "PLANNER_RESPONSE", { content: "private interim", tool_calls: [{ name: "read_file" }] }) +
    line(4, "PLANNER_RESPONSE", { content: "缓存策略", thinking: "private reasoning" }) +
    line(5, "PLANNER_RESPONSE", { status: "RUNNING", content: "private unfinished" }));
  await svc.rescan();
  const search = (q: string) => svc.search.find(q, svc.tree().projects);
  assert.equal((await search("private")).hits.length, 0);
  assert.equal((await search("old")).hits.length, 0);
  assert.equal((await search("AGY 缓存")).hits[0].id, sid);
  assert.equal((await search("检查")).hits[0].role, "user");
  fs.appendFileSync(file, line(4, "PLANNER_RESPONSE", { content: "新回复" }));
  await svc.rescan();
  assert.equal((await search("缓存")).hits.length, 0);
  assert.equal((await search("新回复")).hits[0].role, "assistant");
});

test("AGY: read one matching timing header, not embedded, stale or unfinished times", async (t) => {
  const header = "Created At: 2026-12-15T10:00:00+00:00\nCompleted At: 2026-12-15T10:00:11+00:00\n";
  const { svc } = fixture(t, user + line(1, "GENERIC", { content: header + header + "ok" }) +
    line(2, "GENERIC", { content: "log\n" + header }) + line(3, "GENERIC", { content: header, status: "RUNNING" }) +
    line(4, "GENERIC", { content: header, created_at: "2026-12-15T10:00:03Z" }));
  await svc.rescan();
  const rows = svc.page(sid, null, 15)!.entries.filter((e) => e.kind === "toolResult");
  assert.deepEqual(rows.map((e) => e.durationMs), [11000, undefined, undefined, undefined]);
  assert.equal(rows[0].text, "ok");
});

test("AGY: normalize steps by index, pair tool calls across pages, replace partial steps and read full output", async (t) => {
  const long = "x".repeat(TOOL_TEXT_LIMIT + 50);
  const response = line(1, "PLANNER_RESPONSE", { model: "demo", content: "**正在检查**", tool_calls: [
    { name: "read_file", args: { Path: '"/test"' } }, { name: "run_command", args: { CommandLine: "demo" } },
  ] });
  const { svc, file } = fixture(t, user + line(2, "GENERIC", { content: "outdated" }) + response +
    line(3, "SYSTEM_MESSAGE", { content: "internal" }) + line(4, "GENERIC", { status: "RUNNING" }) +
    line(2, "GENERIC", { content: `Created At: 2026-12-15\n${long}` }) + "bad line\n");
  await svc.rescan();
  const latest = svc.page(sid, null, 2)!;
  assert.equal(latest.hasMore, true);
  assert.deepEqual(latest.entries.map((e) => e.id), ["s2", "s4"]);
  const [first, second] = latest.entries;
  assert.ok(first.kind === "toolResult" && first.toolCallId === "s1:0" && first.truncated && first.text.length === TOOL_TEXT_LIMIT);
  assert.ok(second.kind === "toolResult" && second.toolCallId === "s1:1" && second.pending);
  const full = svc.entryFull(sid, "s2");
  assert.ok(full?.kind === "toolResult" && full.text === long);
  assert.equal(svc.entryFull(sid, "s3"), null);
  const [prompt, answer] = svc.page(sid, "s2", 15)!.entries;
  assert.ok(prompt.kind === "user" && prompt.text === "请检查");
  assert.ok(answer.kind === "assistant" && answer.blocks[1].type === "toolCall" && answer.blocks[1].args === '{"Path":"/test"}');
  const finish = Buffer.from(line(4, "GENERIC", { status: "ERROR", error: "失败" }));
  const split = finish.indexOf("失") + 1;
  fs.appendFileSync(file, finish.subarray(0, split));
  assert.deepEqual(svc.page(sid, null, 2), latest);
  fs.appendFileSync(file, finish.subarray(split));
  const updated = svc.page(sid, null, 1)!.entries[0];
  assert.ok(updated.kind === "toolResult" && !updated.pending && updated.isError && updated.text === "失败");
  fs.writeFileSync(file, line(7, "CHECKPOINT", { content: "summary", input_tokens: 10, cache_read_tokens: 20 }) + line(8, "ERROR_MESSAGE", { error: "timeout" }));
  const [checkpoint, failed] = svc.page(sid, null, 15)!.entries;
  assert.ok(checkpoint.kind === "compaction" && checkpoint.tokensBefore === 30);
  assert.ok(failed.kind === "assistant" && failed.error === "timeout");
});

test("AGY: resolve only known conversations, keep one row, disallow pi actions and notify focused readers", async (t) => {
  const { svc, root, file } = fixture(t, user);
  const terminal = { address: "t7", pid: 7, created_ms: 100, labels: { "pi.harness": "antigravity", "pi.item": sid, "herdr.space": "sp" }, status: { app: "antigravity", state: "working" } };
  svc.herdr.terminals.set("t7", terminal);
  svc.herdr.herdrApp.value = { spaces: [{ id: "sp", folder: project.path, tabs: [{ id: "tab", root: { type: "block", id: "a", content: { terminal: "t7" } } }] }] };
  const dir = path.join(root, "herdr-native-sessions");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "metadata.json"), JSON.stringify({ aliases: { a: { kind: "antigravity", cwd: project.path, new: sid, incarnation: { address: "m/t7", created_ms: 100, pid: 7 } } } }));
  await svc.rescan();
  const tree = svc.tree();
  assert.equal(tree.projects[0].sessions.length, 1);
  assert.equal(tree.projects[0].sessions[0].live?.pi, false);
  assert.equal(tree.spaces[0].tabs[0].panes[0].sessionId, sid);
  assert.equal(svc.agy!.resolve({ address: "t1", foreground: { argv: ["agy", "--conversation", uuid] } }), sid);
  assert.equal(svc.agy!.resolve({ ...terminal, labels: {} }), sid);
  assert.equal(svc.agy!.resolve({ ...terminal, labels: {}, created_ms: 101 }), null);
  assert.equal(svc.agy!.resolve({ ...terminal, foreground: { argv: ["agy", "--conversation", uuid.replace(/a+$/, "cccccc")] } }), null);
  const api = new Api(svc, { publicHosts: [], staticDir: path.join(root, "empty") });
  svc.auth.authenticate = () => ({ id: "local" }) as any;
  svc.setFocus([sid], []);
  const seq = svc.hub.seq;
  fs.appendFileSync(file, line(1, "PLANNER_RESPONSE", { content: "new" }));
  svc.checkTail(sid);
  svc.checkTail(sid);
  assert.deepEqual(svc.hub.replay(seq, null).entries.map((e) => [e.event, e.sessionId]), [["session.reload", sid]]);
  svc.setFocus([], [sid]);
  assert.equal(svc.tails.size, 0);
});

test("AGY: send and stop only through the terminal that holds the conversation, and resume it by uuid", async (t) => {
  const { svc, root, agyDir, insert } = fixture(t, user);
  const calls: Array<{ method: string; params: any }> = [];
  const box = (draft: string) => ["─".repeat(80), `> ${draft}`.trimEnd(), "─".repeat(80), "? for shortcuts"].join("\n");
  let screen = box(""), started = true;
  svc.herdr.call = async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "terminal.get") return terminal;
    if (method === "terminal.read") return { text: screen };
    if (method === "terminal.send" && params.text === "卡住") screen = box("卡住");
    return method === "terminal.run" ? { address: "t9" } : method === "terminal.interrupt" ? { outcome: "stopped" } : { started };
  };
  svc.herdr.herdrApp.value = { spaces: [{ id: "sp", folder: project.path, tabs: [] }] };
  const presence = path.join(agyDir, "presence");
  fs.mkdirSync(presence);
  const lock = path.join(presence, `${uuid}.lock`);
  fs.writeFileSync(lock, "");
  const st = fs.statSync(lock);
  const dev = [(st.dev >> 8) & 4095, (st.dev & 255) | ((st.dev >> 12) & ~255)].map((x) => x.toString(16).padStart(2, "0")).join(":");
  const locks = path.join(root, "locks");
  fs.writeFileSync(locks, [
    "1: POSIX  ADVISORY  WRITE 99999 08:ffff:1 0 EOF",
    `2: FLOCK  ADVISORY  WRITE 4242 ${dev}:${st.ino} 0 EOF`,
    `3: FLOCK  ADVISORY  READ  4243 ${dev}:${st.ino} 0 EOF`,
  ].join("\n") + "\n");
  svc.agy!.locksFile = locks;
  assert.equal(svc.agy!.ownerPid(sid), 4242);
  assert.equal(svc.agy!.ownerPid("antigravity:../../x"), null);
  const terminal = { address: "t7", state: "live", cwd: project.path, created_ms: 100, labels: { "pi.item": sid }, foreground: { pid: 4242 }, status: { app: "antigravity", state: "idle" } };
  svc.herdr.terminals.set("t7", terminal);
  await svc.rescan();

  const sent = await svc.send(sid, "你好", "demo-id2", undefined);
  assert.deepEqual(sent, { ok: true, via: "agy", started: true });
  assert.deepEqual(calls.map((c) => [c.method, c.params.terminal, c.params.text]), [["terminal.read", "t7", undefined], ["terminal.send", "t7", "你好"]]);
  // The same id resolves to the first result instead of a second paste.
  await svc.send(sid, "你好", "demo-id2", undefined);
  assert.equal(calls.length, 2);
  assert.deepEqual(await svc.abort(sid), { ok: true, via: "agy", outcome: "stopped" });
  assert.deepEqual(calls.at(-1), { method: "terminal.interrupt", params: { terminal: "t7", timeout: 5 } });

  // An open rewind picker swallows typed text and Enter picks a row: refuse before pasting.
  calls.length = 0;
  screen = `${box("")}\nRewind Conversation\n  你好\n    (just now)\n> (current)\n  [2-2 of 2 items]\nKeyboard: ↑/↓ Navigate  enter Select  esc Cancel`;
  await assert.rejects(svc.send(sid, "菜单", "demo-menu", undefined), { code: "AGY_INPUT" });
  screen = box("未清空的回退草稿");
  await assert.rejects(svc.send(sid, "新提问", "demo-draft", undefined), { code: "AGY_INPUT" });
  assert.ok(!calls.some((c) => c.method === "terminal.send"));
  // Nothing began and AGY's box is empty: say so, keep the text, and let the same id retry.
  screen = box("");
  started = false;
  await assert.rejects(svc.send(sid, "丢了", "demo-lost", undefined), { code: "NOT_SENT" });
  started = true;
  assert.deepEqual(await svc.send(sid, "丢了", "demo-lost", undefined), { ok: true, via: "agy", started: true });
  // The text may sit in AGY's box: neither confirm nor invite a second paste.
  started = false;
  await assert.rejects(svc.send(sid, "卡住", "demo-stuck", undefined), { code: "UNCERTAIN" });
  assert.equal((await svc.send(sid, "卡住", "demo-stuck", undefined)).result?.uncertain, true);
  started = true;
  screen = box("");

  calls.length = 0;
  // After /fork the same process owns a new lock but the launch label has not changed.
  const child = uuid.replace(/a+$/, "bbbbbb");
  const transcript = insert(child, project.path);
  const newLock = path.join(presence, `${child}.lock`);
  fs.renameSync(lock, newLock);
  await svc.rescan();
  assert.equal(svc.agy!.resolve(terminal), null);
  fs.writeFileSync(transcript, user);
  await svc.rescan();
  assert.equal(svc.agy!.resolve(terminal), `antigravity:${child}`);
  assert.equal(svc.agy!.resolve({ ...terminal, cwd: "/other" }), null);
  await assert.rejects(svc.send(sid, "old", "demo-old", undefined), /找不到/);
  fs.renameSync(newLock, lock);
  await svc.rescan();

  // A shell that took over the terminal, or a stopped conversation, is not the owner.
  calls.length = 0;
  svc.herdr.terminals.set("t7", { ...terminal, foreground: { pid: 5555 } });
  await assert.rejects(svc.send(sid, "again", "demo-id3", undefined), /找不到正在运行这个会话的终端/);
  assert.deepEqual(calls, []);
  svc.herdr.terminals.delete("t7");
  await assert.rejects(svc.abort(sid), /找不到正在运行这个会话的终端/);
  await assert.rejects(svc.send(sid, "x", "demo-id4", undefined, [photo]), /找不到正在运行这个会话的终端/);

  const resumed = await svc.resume(sid);
  assert.equal(resumed.address, "t9");
  const run = calls.at(-1)!;
  assert.equal(run.method, "terminal.run");
  const [shell] = run.params.argv;
  assert.deepEqual(run.params.argv.slice(1), [`-lic`, `agy --conversation ${uuid}; exec ${shell} -l`]);
  assert.equal(run.params.cwd, project.path);
  assert.equal(run.params.labels["herdr.space"], "sp");
  // Same labels as the desktop's harness launch (pi-projects launch()).
  assert.equal(run.params.labels["pi.harness"], "antigravity");
  assert.equal(run.params.labels["pi.item"], sid);
});

const menuRule = "─".repeat(68);
const png = fs.readFileSync(new URL("../web/public/apple-touch-icon.png", import.meta.url));
const photo = { type: "image", mimeType: "image/png", data: png.toString("base64") } as const;
const editor = `${menuRule}\n>\n${menuRule}\n? for shortcuts`;
const attached = (n: number) => `  ▸ 📎 ${n} media attached  (ctrl+o to expand)\n${editor}`;

const catalog = "alpha-high\tAlpha (High)\nbeta-2.1-low\tBeta 2.1 (Low)\nbeta-2.1-low\tbeta-2.1-low\n";
const modelBox = (label: string) => `${menuRule}\n>\n${menuRule}\n? for shortcuts     ${label}`;
const completion = (rows: string) => `${menuRule}\n> /model beta-2.1-low\n${menuRule}\n${rows}\n\n  ↑/↓ Navigate · enter Select · tab Complete\n          Alpha · high`;
const exact = "> Beta 2.1 (Low)     beta-2.1-low";
const ack = `> /model\n  ⎿  Model set to Beta 2.1 (Low)\n\n${modelBox("Beta 2.1 · low")}`;

test("AGY models: deduplicate IDs, require the exact effort, editor, completion and fresh acknowledgement", () => {
  const models = parseAgyModels(catalog + "not a model\n/other\tCommand\nbad id\tInvalid\na;b\tInvalid\n");
  assert.deepEqual(models.map((m) => m.id), ["alpha-high", "beta-2.1-low"]);
  assert.equal(models[1].name, "Beta 2.1 (Low)");
  assert.equal(currentAgyModel(models, modelPrompt(modelBox("Alpha · high"))!.label), models[0]);
  assert.equal(currentAgyModel(models, "alpha (low)"), null);
  assert.equal(modelPrompt(modelBox("Alpha · high").replace(">", "> draft")), null);
  const plan = modelBox("plan · Alpha · high").replace(">", "> Plan mode: research & plan only (shift+tab to cycle)");
  assert.equal(modelPrompt(plan)?.label, "alpha (high)");
  assert.equal(modelPrompt(plan.replace("? for shortcuts", "")), null);
  assert.equal(modelPrompt(plan.replace("plan ·", "accept-edits ·")), null);
  assert.equal(modelPrompt(modelBox("accept-edits · Alpha · high"))?.label, "alpha (high)");
  assert.equal(modelPrompt(`${modelBox("Alpha · high")}\nSwitch Model`), null);
  assert.equal(modelPrompt(modelBox("Alpha · high").replace("? for", `  ● [22:01:02] test running\n${menuRule}\n? for`))?.label, "alpha (high)");
  assert.equal(modelPrompt(modelBox("Alpha · high").replace("? for", `  ● build(project) running\n${menuRule}\n? for`))?.label, "alpha (high)");
  assert.equal(modelCompletion(completion(exact), models[1])?.offset, 0);
  assert.equal(modelCompletion(completion(`> beta-2.1-low-1m\n  ${exact.slice(2)}`), models[1])?.offset, 1);
  assert.equal(modelCompletion(completion(exact + "-1m"), models[1]), null);
  assert.equal(modelCompletion(completion(exact).replace("/model", "/other"), models[1]), null);
  assert.ok(modelConfirmed(ack, models[1]));
  assert.ok(modelConfirmed(ack.replace("Model set", "Model already set"), models[1]));
  assert.ok(!modelConfirmed(ack.replace("· low", "· high"), models[1]));
  assert.ok(!modelConfirmed(ack.replace("(Low)", "(High)"), models[1]));
  assert.ok(!modelConfirmed(ack.replace("\n\n", "\nother answer\n"), models[1]));
});

test("AGY models: reading never types; validate catalog and live owner before committing the choice", async (t) => {
  const { svc } = fixture(t, user);
  await svc.rescan();
  const terminal = { address: "t7", state: "live", foreground: { pid: 42 }, labels: { "pi.item": sid }, status: { app: "agy", state: "idle" } };
  svc.herdr.terminals.set(terminal.address, terminal);
  let owner = 42, screen = modelBox("Alpha · high"), available = catalog, changeOwner = false;
  svc.agy!.ownerPid = () => owner;
  t.mock.method(svc as any, "agyModels", async () => parseAgyModels(available));
  const typed: string[] = [];
  svc.herdr.call = async (method, p: any) => {
    assert.equal(p.terminal, terminal.address);
    if (method === "terminal.get") return terminal;
    if (method === "terminal.read") return { text: screen };
    assert.equal(method, "terminal.keys");
    const keys = p.keys.join("");
    typed.push(keys);
    if (keys === "enter") screen = ack;
    else if (keys === "down") screen = completion(exact);
    else {
      screen = completion(`> beta-2.1-low-1m\n  ${exact.slice(2)}`);
      if (changeOwner) owner++;
    }
    return {};
  };
  const { token, current } = await svc.models(sid);
  assert.equal(current.id, "alpha-high");
  const select = () => svc.setModel(sid, "AGY", "beta-2.1-low", token);
  await assert.rejects(svc.setModel(sid, "AGY", "beta-2.1-low\n/reload", token), /列表/);
  available = "alpha-high\tAlpha (High)";
  await assert.rejects(select(), /列表/);
  available = catalog;
  terminal.status.state = "working";
  await assert.rejects(select(), /空闲/);
  terminal.status.state = "done";
  screen = modelBox("Alpha · high").replace(">", "> desktop draft");
  await assert.rejects(select(), /草稿/);
  screen = modelBox("Beta 2.1 · low");
  await assert.rejects(select(), /刷新/);
  assert.deepEqual(typed, []);
  screen = modelBox("Alpha · high");
  changeOwner = true;
  await assert.rejects(select(), /空闲|变化/);
  assert.deepEqual(typed, ["/modelspacebeta-2.1-low"]);
  owner = 42;
  changeOwner = false;
  screen = modelBox("Alpha · high");
  const switching = select();
  await assert.rejects(select(), /另一个/);
  const result = await switching;
  assert.equal(result.model?.id, "beta-2.1-low");
  assert.deepEqual(typed.slice(1), ["/modelspacebeta-2.1-low", "down", "enter"]);
  assert.equal((await svc.models(sid)).current.id, "beta-2.1-low");
});

const workingBox = `⣽  Generating...\n${menuRule}\n>\n${menuRule}\nesc to cancel   model`;
const queuedBox = (text: string, sending = false) => `⣽  Generating...\n▸ ${text}${sending ? "\n  ⎿  Sending to agent..." : " (alt+m to send immediately)"}\n${menuRule}\n>\n${menuRule}\n  Press up to edit queued messages    model`;

test("AGY steer: match only a single complete queue row above an empty editor", () => {
  assert.equal(agyQueue(workingBox, "消息"), "empty");
  assert.equal(agyQueue(queuedBox("消息"), "消息"), "ready");
  assert.equal(agyQueue(queuedBox("消息", true), "消息"), "sending");
  for (const bad of [queuedBox("消息..."), queuedBox("消息").replace("▸ ", "▸ other\n▸ "), queuedBox("消息").replace(">", "> draft"),
    queuedBox("消息").replace("alt+m", "alt+x"), queuedBox("消息").replace("Press up", "changed"), editor, ""]) {
    assert.equal(agyQueue(bad, "消息"), null);
  }
});

test("AGY steer: do not promote other messages, cross turns, resend, or mark unconfirmed delivery as immediate", async (t) => {
  const { svc } = fixture(t, user);
  await svc.rescan();
  const terminal = { address: "t", state: "live", labels: { "pi.item": sid }, foreground: { pid: 42 }, status: { app: "agy", state: "working" }, turn: 5 };
  svc.herdr.terminals.set("t", terminal);
  svc.agy!.ownerPid = () => 42;
  let screen = queuedBox("desktop"), changeTurn = false, failKeys = false;
  const sent: string[] = [];
  svc.herdr.call = async (method, p: any) => {
    assert.equal(p.terminal, "t");
    if (method === "terminal.get") return terminal;
    if (method === "terminal.read") return { text: screen };
    if (method === "terminal.send") {
      assert.equal(p.if, "working");
      sent.push(p.text);
      screen = queuedBox(p.text);
      const turn = terminal.turn;
      if (changeTurn) terminal.turn++;
      return { started: true, turn, status: "working" };
    }
    assert.equal(method, "terminal.keys");
    sent.push(...p.keys);
    if (failKeys) throw Object.assign(new Error("busy"), { kind: "unavailable" });
    screen = queuedBox("消息", true);
    return {};
  };
  const steer = (id: string) => svc.send(sid, "消息", id, "steer");
  await assert.rejects(steer("test-steer"), /排队/);
  screen = workingBox.replace(">", "> draft");
  await assert.rejects(steer("test-steer"), /输入框/);
  assert.deepEqual(sent, []);
  screen = workingBox;
  assert.equal((await steer("test-steer") as any).delivered, "steer");
  await steer("test-steer");
  assert.deepEqual(sent, ["消息", "alt+m"]);
  screen = workingBox;
  changeTurn = true;
  await assert.rejects(steer("stale-id"), /不会自动重发/);
  assert.equal((await steer("stale-id") as any).result.uncertain, true);
  assert.deepEqual(sent, ["消息", "alt+m", "消息"]);
  screen = workingBox;
  changeTurn = false;
  failKeys = true;
  await assert.rejects(steer("refused-keys"), /不会自动重发/);
  assert.equal((await steer("refused-keys") as any).result.uncertain, true);
  assert.deepEqual(sent, ["消息", "alt+m", "消息", "消息", "alt+m"]);
  await assert.rejects(svc.send(sid, "message\ncontinued", "two-lines", "steer"), /单行/);
});

test("AGY photos: recognize pending media, not images from completed prompts", () => {
  assert.equal(agyEditor(`  ▸ 📎 1 image(s) (104 B)  (ctrl+o to expand)\nanswer\n${editor}`), "");
  assert.equal(agyEditor(attached(2)), null);
  assert.equal(agyEditor(attached(2), 1), null);
  assert.equal(agyEditor(attached(2), 2), "");
  const expanded = `  ▾ 📎 1 Media(s) attached\n  1. file · 104 B · image/png\n  (ctrl+o to collapse)\n${editor}`;
  assert.equal(agyEditor(expanded), null);
  assert.equal(agyEditor(expanded, 1), "");
});

test("AGY photos: verify both steps, clean files, never repeat an uncertain paste", async (t) => {
  const { svc, root } = fixture(t, user);
  await svc.rescan();
  const terminal = { address: "t7", state: "live", created_ms: 71, labels: { "pi.item": sid }, foreground: { pid: 42 }, status: { app: "agy", state: "working" } };
  svc.herdr.terminals.set("t7", terminal);
  let owner = 42, screen = editor, switchOwner = false;
  svc.agy!.ownerPid = () => owner;
  const files: string[] = [], captions: string[] = [];
  svc.herdr.pasteMedia = async (address, paths) => {
    assert.equal(address, "t7");
    for (const file of paths) {
      assert.deepEqual(fs.readFileSync(file), png);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    }
    files.push(...paths);
    screen = attached(paths.length);
    if (switchOwner) owner++;
    return { started: false };
  };
  svc.herdr.call = async (method, p: any) => {
    assert.equal(p.terminal, "t7");
    if (method === "terminal.get") return terminal;
    if (method === "terminal.read") return { text: screen };
    assert.equal(method, "terminal.send");
    assert.equal(p.force, undefined);
    captions.push(p.text);
    screen = editor;
    return { started: true };
  };
  const send = (text: string, id = "demo-photos") => svc.send(sid, text, id, undefined, [photo, photo]);
  await assert.rejects(send("/rewind"), /命令/);
  screen = editor.replace(">", "> draft");
  await assert.rejects(send("看图"), /输入框/);
  screen = attached(1);
  await assert.rejects(send("看图"), /附件/);
  screen = editor;
  terminal.status.state = "blocked";
  await assert.rejects(send("看图"), /对话框/);
  assert.equal(files.length, 0);
  terminal.status.state = "working";
  const sending = send("看图");
  await assert.rejects(svc.send(sid, "second", "other-id", undefined), /稍后发送/);
  assert.equal((await send("看图") as any).pending, true);
  await sending;
  await send("看图");
  terminal.status.state = "idle";
  await send("", "no-caption");
  switchOwner = true;
  await assert.rejects(send("不要发", "changed-id"), /不会自动重发/);
  assert.equal((await send("不要发", "changed-id") as any).result.uncertain, true);
  assert.deepEqual(captions, ["看图", "请看图。"]);
  assert.equal(files.length, 6);
  assert.ok(files.every((file) => !fs.existsSync(path.dirname(file))));
  assert.ok(!fs.readFileSync(path.join(root, "sent.json"), "utf8").includes(photo.data));
});

test("AGY photos: only read the visible user step's own original uploads, including fork history", async (t) => {
  const { svc, agyDir, file, insert } = fixture(t, user);
  const dir = path.join(agyDir, "brain", uuid, ".user_uploaded");
  fs.mkdirSync(dir);
  const saved = path.join(dir, "uploaded_media_0_1797694993387.png");
  fs.writeFileSync(saved, png);
  const link = path.join(dir, "uploaded_media_1797694993399.png");
  fs.symlinkSync(saved, link);
  const other = uuid.replace(/a+$/, "bbbbbb");
  const row = (uri: string) => line(0, "USER_INPUT", { source: "USER_EXPLICIT", content: "提问", media: [{ mime_type: "image/png", uri }] });
  fs.appendFileSync(file, row(saved));
  fs.writeFileSync(insert(other, project.path), line(1, "PLANNER_RESPONSE", { content: "ok" }));
  const branch = `antigravity:${other}`;
  svc.agy!.recordFork(branch, sid, 1);
  await svc.rescan();
  for (const id of [sid, branch]) {
    const entry = svc.entryFull(id, "s0");
    assert.ok(entry?.kind === "user" && entry.images === 1 && !JSON.stringify(entry).includes(dir));
    assert.deepEqual((await svc.userImage(id, "s0", 0))?.bytes, png);
    assert.equal(await svc.userImage(id, "s0", 1), null);
  }
  for (const unsafe of [link, saved.replace(uuid, other), path.join(dir, "other.png"), dir + "/../.user_uploaded/" + path.basename(saved)]) {
    fs.appendFileSync(file, row(unsafe));
    assert.equal(await svc.userImage(sid, "s0", 0), null);
  }
  fs.appendFileSync(file, line(0, "SYSTEM_MESSAGE", {}));
  assert.equal(await svc.userImage(sid, "s0", 0), null);
});
const questions = [
  { question: "颜色？", options: ["(Recommended) 暖色", "蓝色"] },
  { question: "水果？", options: ["橙子", "梨"], is_multi_select: true },
];
const firstMenu = ["Question", menuRule, "", "Question 1/2: 颜色？", "", "> 1. (Recommended) 暖色", "  2. 蓝色", "  3. Write-in...",
  "", "  ↑/↓ Navigate · → Next · enter Select · esc Skip", "esc to cancel    model"].join("\n");
const secondMenu = ["Question", menuRule, "", "Question 2/2: 水果？", "", "> 1. [x] 橙子", "  2. [ ] 梨", "  3. Write-in...",
  "", "  ↑/↓ Navigate · ← Back · space Toggle · enter Submit All · esc Skip", "esc to cancel"].join("\n");

test("AGY questions: check all wrapped labels, selection mode and empty write-in; reject invalid answers", () => {
  const parsed = questionsOf(JSON.stringify(questions))!;
  assert.equal(questionsOf([{ question: "bad", options: [1, 2] }]), undefined);
  const wrapped = firstMenu.replace("颜色", "颜\n色").replace(" 暖色", "\n暖色");
  assert.deepEqual(questionMenu(wrapped, parsed), { index: 0, cursor: 0, checked: [], writing: false, custom: undefined });
  for (const s of [firstMenu.replace("蓝色", "蓝…"), firstMenu.replace("1/2", "1/3"), firstMenu.replace("  2.", "> 2."),
    firstMenu.replace("enter Select", "enter Confirm"), secondMenu.replace("[x] ", ""), "Permission required"]) {
    assert.equal(questionMenu(s, parsed), null);
  }
  const writeIn = secondMenu.replace("> 1.", "  1.").replace("  3.", "> 3.").replace("enter Submit All", "enter Write-in");
  assert.equal(questionMenu(writeIn, parsed)?.cursor, 2);
  const writing = writeIn.replace(/  ↑.*Skip/, "  Your answer:\n\n\n  enter Submit All · esc Back");
  assert.equal(questionMenu(writing, parsed)?.writing, true);
  assert.equal(questionMenu(writing.replace("Your answer:", "Your answer:\n  已有草稿"), parsed), null);
  for (const selection of [[], [0, 0], [1, 0], [-1], [2], [1.5], ["1"]]) assert.throws(() => readAnswer(parsed[0], selection, ""));
  assert.throws(() => readAnswer(parsed[0], [1], "另填"));
  assert.throws(() => readAnswer(parsed[1], [], "a\nb"));
  assert.deepEqual(readAnswer(parsed[1], [1], " 苹果 "), { selected: [1], text: "苹果" });
});

test("AGY questions: previous moves left only, checks stale menus and restores native answers", async (t) => {
  const { svc } = fixture(t, user + line(1, "PLANNER_RESPONSE", { tool_calls: [{ name: "ask_question", args: { questions } }] }));
  await svc.rescan();
  const terminal = { address: "t", state: "live", labels: { "pi.item": sid }, foreground: { pid: 42 }, status: { app: "agy", state: "blocked" } };
  svc.herdr.terminals.set("t", terminal);
  svc.agy!.ownerPid = () => 42;
  let screen = secondMenu;
  const sent: string[][] = [];
  svc.herdr.call = async (method, p: any) => {
    if (method === "terminal.get") return terminal;
    if (method === "terminal.read") return { text: screen };
    assert.equal(method, "terminal.keys");
    sent.push(p.keys);
    screen = firstMenu.replace("蓝色", "✓ 蓝色");
    return {};
  };
  const get = async () => { const p = await svc.agyQuestion(sid); assert.ok("token" in p); return p; };
  const second = await get();
  const back = (token: string) => svc.agyQuestion(sid, { token, previous: true });
  screen = secondMenu.replace("[x]", "[ ]");
  await assert.rejects(back(second.token), /变化/);
  screen = secondMenu;
  assert.deepEqual(await back(second.token), { done: false });
  await assert.rejects(back(second.token), /变化/);
  const first = await get();
  assert.deepEqual(first.checked, [1]);
  await assert.rejects(back(first.token), /第一题/);
  assert.deepEqual(sent, [["left"]]);
  screen = firstMenu.replace("Write-in...", "✓ 薄荷绿");
  assert.equal((await get()).custom, "薄荷绿");
  assert.equal(questionMenu(screen.replace("蓝色", "✓ 蓝色"), questions), null);
});

test("AGY questions: answer only a matching live dialog, never replay a submitted or desktop answer", async (t) => {
  const { svc, file } = fixture(t, user + line(1, "PLANNER_RESPONSE", { tool_calls: [{ name: "ask_question", args: { questions } }] }));
  await svc.rescan();
  const terminal = { address: "test", state: "live", labels: { "pi.item": sid }, foreground: { pid: 42 }, status: { app: "antigravity", state: "blocked" } };
  svc.herdr.terminals.set("test", terminal);
  let owner = 42, screen = firstMenu;
  svc.agy!.ownerPid = () => owner;
  const sent: string[][] = [];
  svc.herdr.call = async (method, p: any) => {
    assert.equal(p.terminal, "test");
    if (method === "terminal.get") return terminal;
    if (method === "terminal.read") return { text: screen };
    assert.equal(method, "terminal.keys");
    sent.push(p.keys);
    if (p.keys[0] === "down") screen = firstMenu.replace("> 1.", "  1.").replace("  2.", "> 2.");
    else if (p.keys[0] === "space") screen = secondMenu.replace("> 1. [x]", "  1. [ ]").replace("  2. [ ]", "> 2. [x]");
    else if (screen.includes("1/2")) screen = secondMenu;
    else fs.appendFileSync(file, line(2, "GENERIC", { content: "A1: 蓝色\nA2: 梨" }));
    return {};
  };
  const get = async () => { const p = await svc.agyQuestion(sid); assert.ok("token" in p); return p; };
  const first = await get();
  assert.equal(first.index, 0);
  const answer = (token: string) => svc.agyQuestion(sid, { token, selected: [1], text: "" });
  screen = firstMenu.replace("蓝色", "绿色");
  await assert.rejects(answer(first.token), /变化/);
  screen = firstMenu;
  owner = 43;
  await assert.rejects(answer(first.token), /终端/);
  owner = 42;
  assert.deepEqual(sent, []);
  const advancing = answer(first.token);
  await assert.rejects(answer(first.token), /稍候/);
  assert.deepEqual(await advancing, { done: false });
  await assert.rejects(answer(first.token), /变化/);
  const second = await get();
  assert.deepEqual(second.checked, [0]);
  assert.deepEqual(await answer(second.token), { done: true });
  assert.deepEqual(sent, [["down"], ["enter"], ["space", "down", "space"], ["enter"]]);
  await assert.rejects(answer(second.token), /没有可/);
  const entry = svc.entryFull(sid, "s1");
  assert.ok(entry?.kind === "assistant" && entry.blocks[0].type === "toolCall" && entry.blocks[0].questions?.length === 2);
  assert.equal(sent.length, 4);
});

test("AGY questions: write-in can only paste into the verified empty native editor", async (t) => {
  const { svc, file } = fixture(t, user + line(1, "PLANNER_RESPONSE", { tool_calls: [{ name: "ask_question", args: { questions } }] }));
  await svc.rescan();
  const terminal = { address: "t", state: "live", labels: { "pi.item": sid }, foreground: { pid: 42 }, status: { app: "antigravity", state: "blocked" } };
  svc.herdr.terminals.set("t", terminal);
  svc.agy!.ownerPid = () => 42;
  let screen = secondMenu;
  const pasted: string[] = [];
  svc.herdr.call = async (method, p: any) => {
    if (method === "terminal.get") return terminal;
    if (method === "terminal.read") return { text: screen };
    if (method === "terminal.keys") {
      if (p.keys[0] === "enter") screen = screen.replace(/  ↑.*Skip/, "  Your answer:\n\n  enter Submit All · esc Back");
      else {
        assert.deepEqual(p.keys, ["down", "down"]);
        screen = secondMenu.replace("> 1.", "  1.").replace("  3.", "> 3.").replace("enter Submit All", "enter Write-in");
      }
      return {};
    }
    assert.equal(method, "terminal.send");
    assert.equal(p.force, true);
    assert.match(screen, /Your answer:/);
    pasted.push(p.text);
    fs.appendFileSync(file, line(2, "GENERIC", { content: "A1: 蓝色\nA2: 橙子, 苹果" }));
    return {};
  };
  const current = await svc.agyQuestion(sid);
  assert.ok("token" in current);
  const reply = { token: current.token, selected: [0], text: "苹果" };
  assert.deepEqual(await svc.agyQuestion(sid, reply), { done: true });
  assert.deepEqual(pasted, ["苹果"]);
  await assert.rejects(svc.agyQuestion(sid, reply), /没有可/);
});

test("AGY questions: a preceding parallel result advances to the next call only when complete", async (t) => {
  const { svc, file } = fixture(t, user + line(1, "PLANNER_RESPONSE", { tool_calls: [
    { name: "read_file" }, { name: "ask_question", args: { questions } },
  ] }));
  await svc.rescan();
  const pending = () => svc.agy!.pendingQuestion(sid)?.id;
  assert.equal(pending(), undefined);
  fs.appendFileSync(file, line(3, "GENERIC", { status: "RUNNING" }));
  assert.equal(pending(), undefined);
  fs.appendFileSync(file, line(3, "GENERIC", { content: "ok" }));
  assert.equal(pending(), "s1:1");
  fs.appendFileSync(file, line(4, "GENERIC", { status: "RUNNING" }));
  assert.equal(pending(), "s1:1");
  assert.ok(svc.agy!.recentResult(sid, "s1:1")?.pending);
  fs.appendFileSync(file, line(4, "GENERIC", { content: "A1: test" }));
  assert.equal(pending(), undefined);
  assert.equal(svc.agy!.recentResult(sid, "s1:1")?.text, "A1: test");
});

test("AGY suffix index: pair across appends, hidden replacements, gaps and out-of-order writes", async (t) => {
  const call = (index: number, ...names: string[]) => line(index, "PLANNER_RESPONSE", { tool_calls: names.map((name) => ({ name })) });
  const { svc, file } = fixture(t, user + call(2, "read", "edit") + line(4, "GENERIC", { content: "first" }));
  await svc.rescan();
  const pairs = () => svc.page(sid, null, 20)!.entries.flatMap((e) => e.kind === "toolResult" ? [[e.id, e.toolCallId, e.toolName]] : []);
  assert.deepEqual(pairs(), [["s4", "s2:0", "read"]]);
  fs.appendFileSync(file, line(9, "GENERIC", { content: "second" }));
  assert.equal(svc.agy!.recentResult(sid, "s2:1")?.text, "second");
  assert.deepEqual(pairs(), [["s4", "s2:0", "read"], ["s9", "s2:1", "edit"]]);
  fs.appendFileSync(file, line(4, "SYSTEM_MESSAGE") + call(2, "search"));
  assert.deepEqual(pairs(), [["s9", "s2:0", "search"]]);
  assert.equal(svc.entryFull(sid, "s4"), null);
  assert.equal(svc.entryFull(sid, "s09"), null);
  assert.deepEqual(svc.page(sid, "s4", 3)?.entries, []);
  fs.appendFileSync(file, line(8, "CHECKPOINT") + line(5, "GENERIC") + call(2, "old") + call(2, "new"));
  assert.deepEqual(pairs(), [["s5", "s2:0", "new"], ["s9", "s9", "工具输出"]]);
  assert.deepEqual(svc.page(sid, "s8", 2)?.entries.map((e) => e.id), ["s2", "s5"]);
  fs.appendFileSync(file, line(8, "SYSTEM_MESSAGE") + line(5, "SYSTEM_MESSAGE"));
  assert.deepEqual(pairs(), [["s9", "s2:0", "new"]]);
});

test("AGY fork overlays cannot contaminate tool pairing in a sibling or the source", async (t) => {
  const call = (name: string) => line(1, "PLANNER_RESPONSE", { tool_calls: [{ name }] });
  const { svc, insert } = fixture(t, user + call("parent") + line(2, "GENERIC", { content: "result" }));
  const a = uuid.replace(/a+$/, "bbbbbb"), b = uuid.replace(/a+$/, "cccccc");
  fs.writeFileSync(insert(a, project.path), call("child"));
  fs.writeFileSync(insert(b, project.path), line(3, "PLANNER_RESPONSE", { content: "later" }));
  for (const id of [a, b]) svc.agy!.recordFork(`antigravity:${id}`, sid, 3);
  await svc.rescan();
  for (const id of [uuid, a, b, a, uuid]) {
    const result = svc.entryFull(`antigravity:${id}`, "s2");
    assert.ok(result?.kind === "toolResult");
    assert.equal(result.toolName, id === a ? "child" : "parent");
  }
});

test("AGY: rewind can change the stored trajectory without truncating the transcript", async (t) => {
  const { svc, agyDir } = fixture(t, user + line(1, "PLANNER_RESPONSE", { content: "原回复" }) +
    line(2, "USER_INPUT", { source: "USER_EXPLICIT", content: "回退目标" }) + line(3, "PLANNER_RESPONSE", { content: "旧尾部" }));
  fs.mkdirSync(path.join(agyDir, "conversations"));
  const db = new DatabaseSync(path.join(agyDir, "conversations", `${uuid}.db`));
  t.after(() => db.close());
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY); INSERT INTO steps VALUES (0),(1),(2),(3)");
  await svc.rescan();
  svc.setFocus([sid], []);
  const seq = svc.hub.seq;
  assert.equal(svc.page(sid, null, 15)?.leafId, "s3");
  assert.equal((await svc.search.find("旧尾部", svc.tree().projects)).hits.length, 1);
  db.exec("DELETE FROM steps WHERE idx >= 2");
  // A real rewind comes long after AGY's last write. Within one clock tick SQLite keeps size and mtime.
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(path.join(agyDir, "conversations", `${uuid}.db`), later, later);
  svc.checkTail(sid);
  assert.equal(svc.page(sid, null, 15)?.leafId, "s1");
  await svc.rescan();
  assert.equal(svc.entryFull(sid, "s2"), null);
  assert.equal((await svc.search.find("旧尾部", svc.tree().projects)).hits.length, 0);
  assert.ok(svc.hub.replay(seq, null).entries.some((e) => e.event === "session.reload"));
  svc.setFocus([], [sid]);
});

test("AGY: a nested fork inherits bounded ancestor history even before it writes its own transcript", async (t) => {
  const { svc, insert } = fixture(t, user + line(1, "PLANNER_RESPONSE", { content: "first" }) + line(2, "PLANNER_RESPONSE", { content: "excluded" }));
  const a = uuid.replace(/a+$/, "bbbbbb"), b = uuid.replace(/a+$/, "cccccc");
  const one = `antigravity:${a}`, two = `antigravity:${b}`;
  const first = insert(a, project.path);
  insert(b, project.path);
  svc.agy!.recordFork(one, sid, 2);
  svc.agy!.recordFork(two, one, 3);
  await svc.rescan();
  assert.equal(svc.agy!.byId.get(two)?.parent, one);
  assert.equal(svc.page(two, null, 5)?.leafId, "s1");
  fs.writeFileSync(first, line(2, "USER_INPUT", { source: "USER_EXPLICIT", content: "new" }));
  await svc.rescan();
  assert.deepEqual(svc.turns(two)?.map((r) => r.text), ["请检查", "new"]);
});

test("AGY: reject missing or reordered prompts inside the logged suffix before operating a desktop fork", async (t) => {
  const { svc, agyDir } = fixture(t, user);
  fs.mkdirSync(path.join(agyDir, "conversations"));
  const db = new DatabaseSync(path.join(agyDir, "conversations", `${uuid}.db`));
  t.after(() => db.close());
  const turns = [4, 7].map((i) => ({ id: `s${i}`, text: "again", ts: "" }));
  assert.equal(svc.agy!.rewindOffset(sid, turns), null);
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER); INSERT INTO steps VALUES (0,14),(2,14),(4,14),(5,15),(7,14)");
  assert.equal(svc.agy!.rewindOffset(sid, turns), 2);
  assert.equal(svc.agy!.rewindOffset(sid, turns.slice().reverse()), null);
  db.exec("INSERT INTO steps VALUES (6,14)");
  assert.equal(svc.agy!.rewindOffset(sid, turns), null);
});

test("AGY: rewind and fork from the phone pick a prompt only after the rows on screen match", async (t) => {
  const ask = (i: number, text: string) => line(i, "USER_INPUT", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  const long = "第二个问题：请把整个移动端的分支与回退流程重新梳理一遍，并给出可以直接执行的步骤。".repeat(4) + "\n\n还有一行";
  // The desktop fork inherited the first two steps, but its transcript starts at step 2.
  const { svc, root, agyDir, insert } = fixture(t, ask(2, "第一个问题") + line(3, "PLANNER_RESPONSE", { content: "答一" }) +
    ask(4, long) + line(5, "PLANNER_RESPONSE", { content: "答二" }) + ask(6, "第三个") + line(7, "PLANNER_RESPONSE", { content: "答三" }));
  const convs = path.join(agyDir, "conversations");
  const presence = path.join(agyDir, "presence");
  fs.mkdirSync(convs);
  fs.mkdirSync(presence);
  const dbs: DatabaseSync[] = [];
  t.after(() => { for (const d of dbs) d.close(); });
  const open = (id: string, n: number) => {
    const d = new DatabaseSync(path.join(convs, `${id}.db`));
    dbs.push(d);
    d.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER)");
    for (let i = 0; i < n; i++) d.exec(`INSERT INTO steps VALUES (${i},${14 + i % 2})`);
    return d;
  };
  // In-place rewind operates on the parent. Fork must use a second CLI with a separate lock.
  const child = uuid.replace(/a+$/, "cccccc");
  const agy = { id: uuid, db: open(uuid, 8), menu: -1, editor: "", extra: false, scroll: false, garbled: false };
  const locks = path.join(root, "locks");
  const hold = (id: string) => {
    const lock = path.join(presence, `${id}.lock`);
    fs.writeFileSync(lock, "");
    const st = fs.statSync(lock);
    const dev = [(st.dev >> 8) & 4095, (st.dev & 255) | ((st.dev >> 12) & ~255)].map((x) => x.toString(16).padStart(2, "0")).join(":");
    const pid = id === uuid ? 4242 : 5252;
    fs.appendFileSync(locks, `${pid}: FLOCK  ADVISORY  WRITE ${pid} ${dev}:${st.ino} 0 EOF\n`);
  };
  hold(uuid);
  svc.agy!.locksFile = locks;
  const prompts = ["父会话的问题", "第一个问题", long, "第三个"];
  const rule = "─".repeat(80);
  const rows = () => [...(agy.extra ? ["系统补充的提问"] : []), ...prompts.slice(0, agy.db.prepare("SELECT count(*) AS n FROM steps").get()!.n as number / 2), "(current)"];
  const screen = () => {
    const box = [rule, `> ${agy.editor}`.trimEnd(), rule, "? for shortcuts    Gemini 4 Carbon · high"];
    if (agy.menu < 0) return ["> 第一个问题", "", ...box].join("\n");
    const first = agy.scroll ? 1 : 0;
    return [...box.slice(0, 3), "Rewind Conversation", "", ...rows().slice(first).flatMap((r, i) => [`${i + first === agy.menu ? ">" : " "} ${r.slice(0, 60)}${r.length > 60 ? "..." : ""}`, "    (just now)", ""]),
      ...(agy.scroll ? [`  [2-${rows().length} of ${rows().length} items]`] : []), ...(agy.garbled ? ["> ?"] : []),
      "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel"].join("\n");
  };
  const terminal = { address: "t7", state: "live", cwd: project.path, created_ms: 1, labels: { "pi.item": sid }, foreground: { pid: 4242 }, status: { app: "antigravity", state: "done" } };
  const sent: string[] = [];
  const closed: string[] = [];
  let typed = "", forking = false, badArg = false, changed = false;
  const second = { ...terminal, address: "t8", created_ms: 2, labels: {} as Record<string, string>,
    foreground: { pid: 5252, cwd: project.path, argv: ["agy", "--conversation", uuid] }, status: { app: "agy", state: "idle" } };
  const notice = "⚠ Conversation already open\n  ⎿  When you opened this conversation it was already open in another CLI instance on this machine. Sending messages from both may cause conflicts. Use /fork to continue here separately.\n";
  svc.herdr.call = async (method: string, p: any) => {
    if (method === "terminal.run") {
      assert.ok(forking && p.no_parent && p.keep && p.labels["herdr-mobile.fork"]);
      assert.equal(p.labels["pi.item"], undefined);
      assert.equal(p.argv[2], `exec agy --conversation ${uuid}`);
      assert.equal(p.cwd, project.path);
      second.labels = p.labels;
      second.state = "live";
      second.foreground.argv[2] = badArg ? child : uuid;
      svc.herdr.terminals.set(second.address, second);
      assert.equal(svc.agy!.resolve(second), null);
      assert.equal(svc.liveInfos().sessions.get(sid)?.address, terminal.address);
      return second;
    }
    if (method === "terminal.get") return p.terminal === "t7" ? terminal : second;
    assert.equal(p.terminal, forking ? "t8" : "t7", "no fork input may reach the original terminal");
    if (method === "terminal.kill" || method === "terminal.rm") {
      closed.push(method);
      second.state = "finished";
      return method === "terminal.kill" ? second : { removed: "t8" };
    }
    if (method === "terminal.read") {
      const prefix = !forking ? "" : agy.id === uuid ? notice : `Forked conversation.\nTo go back, use: /resume ${uuid}\n`;
      return { text: prefix + screen().replace("> 第一个问题\n\n", "") };
    }
    if (method === "terminal.label") {
      assert.equal(p.labels["pi.item"], `antigravity:${child}`);
      assert.equal(p.labels["herdr.space"], "sp");
      Object.assign(second.labels, p.labels);
      return second;
    }
    assert.equal(method, "terminal.keys");
    for (const key of p.keys) {
      if (key.length === 1) {
        typed += key;
        continue;
      }
      sent.push(key === "enter" && typed ? typed : key);
      if (typed === "/rewind") agy.menu = rows().length - 1;
      if (typed === "/fork") {
        fs.copyFileSync(path.join(convs, `${uuid}.db`), path.join(convs, `${child}.db`));
        agy.db = open(child, 0);
        agy.id = child;
        insert(child, project.path);
        hold(child);
      }
      if (typed) {
        typed = "";
        continue;
      }
      if (key === "up") {
        agy.menu--;
        if (changed) agy.db.exec("UPDATE steps SET step_type = 15 WHERE idx = 2");
      }
      if (key === "esc") agy.menu = -1;
      if (key === "ctrl+u") agy.editor = agy.editor.endsWith("\n") ? agy.editor.slice(0, -1) : agy.editor.replace(/[^\n]+$/, "");
      if (key === "enter") {
        const picked = agy.menu - (agy.extra ? 1 : 0);
        agy.editor = prompts[picked];
        agy.db.exec(`DELETE FROM steps WHERE idx >= ${picked * 2}`);
        agy.menu = -1;
      }
    }
    return {};
  };
  svc.herdr.terminals.set("t7", terminal);
  await svc.rescan();
  const folder = await forkFolder(svc, sid);
  const leaf = () => svc.page(sid, null, 1)!.leafId!;
  const turns = svc.turns(sid)!;
  assert.deepEqual(turns.map((x) => [x.id, x.text.length]), [["s2", 5], ["s4", 160], ["s6", 3]]);

  // A draft in AGY's box or a list that differs from the log stops before Enter.
  agy.editor = "半句草稿";
  await assert.rejects(svc.branch(sid, "s7", leaf(), "rewind", true), /输入框/);
  agy.editor = "";
  agy.extra = true;
  await assert.rejects(svc.branch(sid, "s6", leaf(), "rewind", false), /对不上/);
  assert.deepEqual(sent, ["/rewind", "esc"]);
  assert.equal(svc.agy!.stepEnd(sid), 8);
  agy.extra = false;
  // A picker the phone cannot read is closed, never left open to swallow the next message.
  sent.length = 0;
  agy.garbled = true;
  await assert.rejects(svc.branch(sid, "s7", leaf(), "rewind", true), { code: "AGY_MISMATCH", message: /没有回退/ });
  assert.deepEqual(sent, ["/rewind", "esc"]);
  assert.equal(agy.menu, -1);
  agy.garbled = false;
  // The screen alone is not enough: a concurrent change to the step IDs must stop Enter.
  changed = true;
  sent.length = 0;
  await assert.rejects(svc.branch(sid, "s6", leaf(), "rewind", false), { code: "AGY_MISMATCH" });
  assert.deepEqual(sent, ["/rewind", "up", "esc"]);
  await assert.rejects(svc.branch(sid, "s6", leaf(), "fork", false), { code: "AGY_FORK", message: /分支位置/ });
  agy.db.exec("UPDATE steps SET step_type = 14 WHERE idx = 2");
  changed = false;
  // Undo with the inherited prompt visible, then fork with the picker scrolled past it.
  sent.length = 0;
  assert.deepEqual(await svc.branch(sid, "s7", leaf(), "rewind", true), { ok: true, draft: "第三个" });
  assert.deepEqual(sent, ["/rewind", "up", "enter", "ctrl+u"]);
  assert.equal(leaf(), "s5");
  await assert.rejects(svc.branch(sid, "s5", leaf(), "rewind", false), /最新/);
  agy.scroll = true;

  // Branch before the long prompt: the new conversation inherits the log up to it.
  sent.length = 0;
  forking = true;
  await assert.rejects(svc.branch(sid, "s2", leaf(), "fork", false), /空间/);
  svc.herdr.herdrApp.value = { spaces: [{ id: "sp", folder: project.path, tabs: [] }] };
  badArg = true;
  // A client that never forked would be a second writer on the parent: close it.
  await assert.rejects(svc.branch(sid, "s2", leaf(), "fork", false),
    (e: any) => e.code === "AGY_FORK" && e.terminal === undefined && /AGY 进程.*已关闭新开的终端/.test(e.message));
  assert.deepEqual(closed, ["terminal.kill", "terminal.rm"]);
  assert.deepEqual(sent, []);
  badArg = false;
  // One that already holds a conversation of its own stays for the user to check.
  const saved = fs.readFileSync(locks, "utf8");
  hold(uuid.replace(/a+$/, "dddddd"));
  await assert.rejects(svc.branch(sid, "s2", leaf(), "fork", false), { code: "AGY_FORK", terminal: "t8", message: /AGY 进程.*不要重复创建/ });
  fs.writeFileSync(locks, saved);
  assert.deepEqual(closed, ["terminal.kill", "terminal.rm"]);
  assert.deepEqual(sent, []);
  const before = svc.page(sid, null, 15);
  const fork = await svc.branch(sid, "s4", leaf(), "fork", false);
  assert.deepEqual(fork, { ok: true, draft: long, sessionId: `antigravity:${child}` });
  assert.deepEqual(sent, ["/fork", "/rewind", "up", "enter", "ctrl+u", "ctrl+u", "ctrl+u", "ctrl+u"]);
  assert.equal(svc.agy!.stepEnd(sid), 6);
  assert.deepEqual(svc.page(fork.sessionId!, null, 15)!.entries.map((e) => e.id), ["s2", "s3"]);
  assert.deepEqual(svc.page(sid, null, 15), before);
  assert.equal(svc.agy!.resolve(terminal), sid);
  assert.equal(svc.agy!.resolve(second), fork.sessionId);
  assert.equal(svc.agy!.ownerPid(sid), 4242);
  assert.equal(svc.agy!.ownerPid(fork.sessionId!), 5252);
  assert.equal(svc.liveInfos().sessions.get(sid)?.address, "t7");
  assert.equal(svc.liveInfos().sessions.get(fork.sessionId!)?.address, "t8");
  assert.equal(svc.page(fork.sessionId!, null, 1)?.parent, sid);
  assert.deepEqual(folder(), [fork.sessionId, sid]);
  await svc.rescan();
  assert.deepEqual(folder(), [fork.sessionId, sid]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "agy-forks.json"), "utf8"))[child].at, 4);
  assert.deepEqual(closed, ["terminal.kill", "terminal.rm"], "a confirmed fork keeps its terminal");
});

test("AGY: a stopped turn reads as aborted, without a duplicate API error step", async (t) => {
  const { svc, file } = fixture(t, user);
  const stopped = line(2, "ERROR_MESSAGE", { content: "API error (attempt 1): context canceled by user" });
  const response = line(1, "PLANNER_RESPONSE", { status: "ERROR", error: "context canceled by user", content: "" });
  const real = line(4, "ERROR_MESSAGE", { status: "ERROR", error: "timeout" });
  const again = line(3, "PLANNER_RESPONSE", { status: "ERROR", error: "context canceled by user", content: "部分回复" });
  fs.writeFileSync(file, user + response + stopped + again + real);
  await svc.rescan();
  const entries = svc.page(sid, null, 15)!.entries.filter((e) => e.kind === "assistant");
  assert.deepEqual(entries.map((e) => [e.id, e.stopReason, e.error]), [["s1", "aborted", null], ["s3", "aborted", null], ["s4", "error", "timeout"]]);
});
