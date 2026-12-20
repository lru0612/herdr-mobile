import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { applyOp, withOp, normalize, MAX_DEPTH } from "../org-core/org.js";

register("./fixtures/herdr-loader.mjs", import.meta.url);
const desktop: any = await import("../desktop/pi-projects/org.js");
const stub: any = await import("./fixtures/herdr-stub.mjs");

const K = "m:/p";
const fresh = () => normalize({});

test("folders: create, nest up to 8, rename, delete keeps contents", () => {
  const o = fresh();
  assert.equal(applyOp(o, { type: "createFolder", key: K, id: "f0", parentId: null, name: "  a\u0001 " }), null);
  assert.equal(o.projects[K].folders[0].name, "a");
  let parent = "f0";
  for (let i = 1; i < MAX_DEPTH; i++) {
    assert.equal(applyOp(o, { type: "createFolder", key: K, id: `f${i}`, parentId: parent, name: `d${i}` }), null);
    parent = `f${i}`;
  }
  assert.match(applyOp(o, { type: "createFolder", key: K, id: "deep", parentId: parent, name: "x" })!, /最多 8 层/);
  assert.match(applyOp(o, { type: "createFolder", key: K, id: "x", parentId: "nope", name: "x" })!, /不存在/);
  assert.match(applyOp(o, { type: "createFolder", key: K, id: "y", name: "  " })!, /不能为空/);
  assert.equal(applyOp(o, { type: "renameFolder", key: K, id: "f1", name: "b" }), null);
  assert.equal(applyOp(o, { type: "moveSession", key: K, sid: "s1", folderId: "f2" }), null);
  assert.equal(applyOp(o, { type: "deleteFolder", key: K, id: "f2" }), null);
  assert.equal(o.projects[K].placements.s1, "f1"); // moved up one level
  assert.equal(o.projects[K].folders.find((f) => f.id === "f3")!.parentId, "f1");
});

test("move with anchor and order; stale moves are refused without changes", () => {
  const o = fresh();
  applyOp(o, { type: "createFolder", key: K, id: "f", name: "F" });
  assert.equal(applyOp(o, { type: "moveSession", key: K, sid: "c", folderId: null, order: ["a", "b", "c"], anchorId: "a", after: true }), null);
  assert.deepEqual(o.projects[K].order, ["a", "c", "b"]);
  const { org, error } = withOp(o, { type: "moveSession", key: K, sid: "a", folderId: "gone" });
  assert.match(error!, /不存在/);
  assert.equal(org, o);
  assert.match(applyOp(o, { type: "moveSession", key: K, sid: "a", folderId: "f", anchorId: "b" })!, /已移动/);
});

test("pins, archive, fork adoption once", () => {
  const o = fresh();
  applyOp(o, { type: "setPinned", id: "s1", key: K, name: "S1", pinned: true });
  assert.deepEqual(o.pins, [{ id: "s1", key: K, name: "S1" }]);
  applyOp(o, { type: "setArchived", sid: "s1", archived: true });
  assert.deepEqual(o.pins, []); // archiving unpins
  assert.deepEqual(o.archived, ["s1"]);
  applyOp(o, { type: "createFolder", key: K, id: "f", name: "F" });
  applyOp(o, { type: "moveSession", key: K, sid: "parent", folderId: "f", order: ["x", "parent", "y"] });
  assert.equal(applyOp(o, { type: "adoptFork", key: K, sid: "fork", parentId: "parent" }), null);
  assert.equal(o.projects[K].placements.fork, "f");
  const order = o.projects[K].order;
  assert.equal(order.indexOf("fork"), order.indexOf("parent") + 1);
  // the user moves it away; a second adoption does nothing
  applyOp(o, { type: "moveSession", key: K, sid: "fork", folderId: null });
  assert.equal(applyOp(o, { type: "adoptFork", key: K, sid: "fork", parentId: "parent" }), null);
  assert.equal(o.projects[K].placements.fork, undefined);
});

test("mobile forks sit immediately above the source without displacing its neighbours", () => {
  const o = fresh();
  const parentId = "antigravity:parent";
  const adopt = (sid: string) => applyOp(o, { type: "adoptFork", key: K, sid, parentId, after: false, baseline: ["pi", parentId, "last"] });
  assert.equal(adopt("antigravity:a"), null);
  assert.equal(adopt("antigravity:b"), null);
  assert.deepEqual(o.projects[K].order, ["pi", "antigravity:a", "antigravity:b", parentId, "last"]);
  assert.equal(o.projects[K].placements["antigravity:b"], undefined);
  assert.equal(adopt("antigravity:a"), null);
  assert.deepEqual(o.projects[K].order, ["pi", "antigravity:a", "antigravity:b", parentId, "last"]);
});

test("unknown fields survive", () => {
  const o = normalize({ projects: { [K]: { folders: [], placements: {}, order: [], manual: true } }, extraTop: 1 });
  applyOp(o, { type: "toggleExpanded", key: K });
  assert.equal((o.projects[K] as any).manual, true);
  assert.equal((o as any).extraTop, 1);
});

test("desktop org.js emits ops that rebuild the same state through applyOp", () => {
  stub.__reset();
  const ops: any[] = [];
  desktop.setOpSync((op: any) => ops.push(op));
  assert.equal(desktop.createFolder(K, null, "A"), null);
  const a = desktop.load().projects[K].folders[0].id;
  desktop.createFolder(K, a, "B");
  const b = desktop.load().projects[K].folders.find((f: any) => f.name === "B").id;
  desktop.moveSession(K, "s1", b, { order: ["s0", "s1", "s2"], anchorId: "s2", after: true });
  desktop.moveSession(K, "s2", b);
  desktop.renameFolder(K, a, "A2");
  desktop.toggleFolder(K, b);
  desktop.setPinned({ id: "s2", key: K, name: "two" }, true);
  desktop.setArchived("s0", true, K);
  desktop.toggleExpanded(K);
  desktop.toggleArchivedCollapsed(K);
  desktop.togglePinsCollapsed();
  desktop.rekeySession(K, "s1", "s1b");
  desktop.deleteFolder(K, a);
  desktop.forgetSession(K, "s2");
  const server = fresh();
  for (const op of ops) assert.equal(applyOp(server, JSON.parse(JSON.stringify(op))), null, JSON.stringify(op));
  const d = desktop.load();
  assert.deepEqual(server.projects, d.projects);
  assert.deepEqual(server.pins, d.pins);
  assert.deepEqual(server.archived, d.archived);
  assert.deepEqual(server.expanded, d.expanded);
  assert.deepEqual(server.archivedCollapsed, d.archivedCollapsed);
  assert.equal(server.pinsCollapsed, d.pinsCollapsed);

  // replaceMachinePart: the remote's part replaces this machine's, others stay
  desktop.setOpSync(null);
  desktop.createFolder("other:/q", null, "keep");
  desktop.replaceMachinePart("m", { projects: { [K]: { folders: [], placements: {}, order: ["z"] } }, pins: [], archived: ["z"], expanded: [], archivedCollapsed: [] }, ["s0"]);
  const after = desktop.load();
  assert.deepEqual(after.projects[K].order, ["z"]);
  assert.ok(after.projects["other:/q"]);
  assert.deepEqual(after.archived, ["z"]); // s0 belonged to m and is no longer archived there
});
