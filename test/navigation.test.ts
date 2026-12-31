import assert from "node:assert/strict";
import test from "node:test";
import { agentGroups, applyModelSelection, chatId, folderIndex, matches, modelChoices, panelPercent, phoneStatus, sessionMove, standaloneHeight, turnKey } from "../web/src/navigation.ts";
import { normalize, orderedSessions, withOp } from "../org-core/org.js";
import type { LiveInfo, Tree, TreeProject, TreeSession } from "../web/src/types.ts";

const session = (id: string, folderId: string | null, mtime: number): TreeSession => ({
  id, title: `Session ${id}`, folderId, mtime, kind: "pi", live: null, archived: false, pinned: false, created: null, parent: null,
});
const project: TreeProject = {
  key: "m:/demo", name: "Demo", path: "/demo", expanded: true, pinned: false, spaceId: null,
  folders: [
    { id: "a", parentId: null, name: "Parent", collapsed: true },
    { id: "b", parentId: "a", name: "Child", collapsed: true },
  ],
  sessions: [session("one", "b", 30), session("two", "a", 10), session("three", "b", 40),
    { ...session("four", "b", 90), archived: true }, session("five", "missing", 80)],
};

test("folder counts include descendants, exclude archived rows and preserve desktop order", () => {
  const { byFolder, archived, counts } = folderIndex(project);
  assert.equal(counts.get("a"), 3);
  assert.equal(counts.get("b"), 2);
  assert.deepEqual(byFolder.get("b")?.map((s) => s.id), ["one", "three"]);
  assert.equal(byFolder.get(null)?.[0].id, "five");
  assert.deepEqual(archived.map((s) => s.id), ["four"]);
});

test("session drops use the correct side and folder and retain rows beyond the visible page", () => {
  const agy = { ...session("antigravity:demo", null, 10), kind: "antigravity" };
  const rows = Array.from({ length: 12 }, (_, i) => session(`s${i}`, "a", i));
  const p = { ...project, sessions: [agy, ...rows, session("terminal:t7:123", null, 8)] };
  const org = normalize({ projects: { [p.key]: { folders: p.folders, placements: Object.fromEntries(rows.map((s) => [s.id, "a"])) } } });
  for (const after of [false, true]) {
    const op = sessionMove(p, agy.id, { anchorId: "s1", after });
    assert.ok(op);
    assert.equal(op.order.length, 13);
    const next = withOp(org, op);
    assert.equal(next.error, null);
    const group = next.org.projects[p.key];
    assert.equal(group.placements[agy.id], "a");
    const order = orderedSessions(group, p.sessions).map((s) => s.id);
    assert.equal(order[after ? 2 : 1], agy.id);
    assert.deepEqual(order.slice(3, 13), rows.slice(2).map((s) => s.id));
  }
  assert.equal(sessionMove(p, agy.id, { folderId: "a" })?.anchorId, "s0");
  assert.equal(sessionMove(p, "s0", { folderId: "b" })?.folderId, "b");
  assert.equal(sessionMove(p, "s0", { folderId: null })?.anchorId, agy.id);
  assert.equal(sessionMove(p, "s0", { anchorId: "s1", after: false }), null);
  assert.equal(sessionMove(p, "s1", { anchorId: "s1", after: true }), null);
  assert.equal(sessionMove(p, "s1", { anchorId: "outside", after: false }), null);
  assert.equal(sessionMove(p, "s1", { folderId: "missing" }), null);
  assert.equal(sessionMove(p, "terminal:t7:123", { folderId: "a" }), null);
  assert.equal(sessionMove(project, "one", { anchorId: "four", after: true }), null);
});

test("search combines words across project, folder and title", () => {
  assert.ok(matches("child  配对 DEMO", "Demo", "Child", "手机配对"));
  assert.ok(!matches("demo missing", "Demo", undefined, "手机配对"));
});

test("confirmed model selections handle missing and refreshed snapshots without overwriting a newer choice", () => {
  const a = { provider: "first", id: "a" }, b = { provider: "first", id: "b", imageInput: true };
  const run = { running: true, prompt: null, model: { ...a }, thinkingLevel: "high" };
  assert.deepEqual(applyModelSelection(null, a, b).model, b);
  assert.deepEqual(applyModelSelection(run, a, b), { ...run, model: b });
  const newer = { ...run, model: { ...a, provider: "other" } };
  assert.equal(applyModelSelection(newer, a, b), newer);
});

test("model search combines name, provider and ID, pinning only the exact current choice", () => {
  const a = { provider: "first", name: "轻量版", id: "lite-v2" };
  const b = { ...a, provider: "second" };
  const c = { provider: "first", id: "large" };
  const models = [a, b, c];
  assert.deepEqual(modelChoices(models, { ...b }, " "), { choices: [b, a, c], selected: b });
  assert.deepEqual(modelChoices(models, b, " 轻量  FIRST V2 "), { choices: [a], selected: undefined });
  assert.deepEqual(modelChoices(models, null, "FIRST/large").choices, [c]);
  assert.deepEqual(modelChoices(models, b, "litev.2 second").choices, [b]);
  assert.equal(modelChoices([{ ...c, name: "Demo 5.2" }], null, "demo5-2").choices.length, 1);
  assert.deepEqual(modelChoices(models, b, "none").choices, []);
  assert.deepEqual(models, [a, b, c]);
});

test("standalone iPhone fills the status bar gap without stretching split or keyboard layouts", () => {
  const phone = { width: 440, height: 956 };
  assert.equal(standaloneHeight(phone, 440, 894), 956);
  assert.equal(standaloneHeight(phone, 440, 956), 956);
  assert.equal(standaloneHeight(phone, 956, 440), 440);
  assert.equal(standaloneHeight(phone, 440, 510), null);
  assert.equal(standaloneHeight(phone, 320, 894), null);
});

test("Agents tracks the exact drag distance, including small moves and reversals", () => {
  for (const movement of [-83, -4, 0, 3.5, 31, 90]) {
    const percent = panelPercent(240, movement, 750, 15, 88);
    assert.ok(Math.abs(percent / 100 * 750 - (240 - movement)) < 0.001);
  }
  assert.equal(panelPercent(240, 300, 750, 15, 88), 15);
  assert.equal(panelPercent(240, -500, 750, 15, 88), 88);
  assert.equal(panelPercent(380, -63, 1000, 27, 65), 44.3);
});

test("a check acknowledges one phone turn, not the next answer or another session", () => {
  const item: LiveInfo = { address: "t1", sessionId: "a", created: 100, turn: 7, status: "done", app: "pi", pi: true,
    bridge: true, harness: null, space: null, tab: null, pane: null, title: "demo" };
  const marks = new Map<string, "done" | "idle">();
  assert.equal(phoneStatus({ ...item, status: "idle" }, marks), "idle");
  assert.equal(phoneStatus(item, marks), "done");
  assert.equal(phoneStatus({ ...item, status: "idle" }, marks), "done");
  marks.set(turnKey(item), "idle");
  assert.equal(phoneStatus({ ...item, title: "renamed" }, marks), "idle");
  assert.equal(phoneStatus({ ...item, turn: 8 }, marks), "done", "missed the entire run while asleep");
  assert.equal(phoneStatus({ ...item, sessionId: "b" }, marks), "done");
  assert.equal(phoneStatus({ ...item, created: 200 }, marks), "done");
  for (const status of ["working", "blocked", "error"] as const) {
    marks.set(turnKey(item), "idle");
    assert.equal(phoneStatus({ ...item, status }, marks), status);
    assert.equal(phoneStatus(item, marks), "done");
  }
  assert.equal(phoneStatus({ ...item, status: "working" }, marks), "working", "sending without checking starts the next run");
  assert.equal(phoneStatus({ ...item, status: "idle" }, marks), "idle", "a stop alone is not a completed answer");
});

test("the done group uses completion time, not file activity or terminal creation", () => {
  const done = (id: string, completedAt: number): LiveInfo => ({
    address: id, sessionId: id, created: 1, turn: 2, status: "done", app: "pi", pi: true, completedAt,
    bridge: true, harness: null, space: null, tab: null, pane: null, title: id,
  });
  const live = [done("three", 100), done("one", 300), { ...done("loose", 200), pi: false, app: "antigravity", sessionId: null }];
  const tree: Tree = { rev: 1, projects: [project], pins: [], spaces: [], archivedCollapsed: [], pinsCollapsed: false, orgEditable: false, live };
  const { groups, recent } = agentGroups(tree, live);
  assert.deepEqual(groups[0].rows.map(r => [r.item.address, r.time]), [["one", 300], ["loose", 200], ["three", 100]]);
  assert.deepEqual(recent.map(r => [r.item.address, r.time]), [["three", 40], ["one", 30], ["loose", 1]]);
  const item = live[0], key = turnKey(item);
  const marks = new Map<string, "idle" | "done" | number>([[key, "done"]]);
  assert.equal(phoneStatus(item, marks), "done");
  assert.equal(marks.get(key), 100, "upgrade old marks");
  assert.equal(phoneStatus({ ...item, completedAt: 400 }, marks), "done");
  assert.equal(phoneStatus({ ...item, status: "idle", completedAt: undefined }, marks), "done");
  assert.equal(marks.get(key), 100, "desktop activity must not move an unchecked reply");
  phoneStatus({ ...item, status: "working" }, marks);
  assert.equal(marks.has(key), false);
});

test("Agents prioritizes blocked work, keeps loose agents and never lists ordinary shells", () => {
  const item = (sessionId: string, status: LiveInfo["status"]): LiveInfo => ({
    address: sessionId, sessionId, status, app: "pi", pi: true, harness: null, space: null, tab: null, pane: null,
    title: "terminal", created: 1, bridge: false,
  });
  const shell = { ...item("shell", null), pi: false, app: null, sessionId: null };
  const live = [item("one", "done"), shell, item("two", "blocked"), item("three", "done"), { ...shell, address: "loose", app: "antigravity" }];
  const tree: Tree = { rev: 1, projects: [project], pins: [], spaces: [], archivedCollapsed: [], pinsCollapsed: false, orgEditable: false, live };
  assert.equal(chatId(live[0]), "one");
  assert.equal(chatId(live[4]), null);
  assert.equal(chatId({ ...live[4], sessionId: "antigravity:example" }), "antigravity:example");
  assert.equal(chatId({ ...shell, sessionId: "other" }), null);
  const { groups: grouped, recent } = agentGroups(tree, live);
  assert.deepEqual(grouped.map((g) => g.status), ["blocked", "done", "idle"]);
  assert.equal(grouped[0].rows[0].project, "Demo");
  assert.deepEqual(grouped[1].rows.map((r) => r.title), ["Session three", "Session one"]);
  assert.deepEqual(recent.map((r) => r.item.address), ["three", "one", "two", "loose"]);
});
