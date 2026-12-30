import test from "node:test";
import assert from "node:assert/strict";
import { HerdrState } from "../server/herdr.ts";

test("terminal events update the cached record", () => {
  const h = new HerdrState("/bin/false");
  const changes: Array<string | null> = [];
  h.on("terminals", (a) => changes.push(a));
  h.onEvent("event", { type: "created", terminal: "t1", data: { address: "t1", state: "live", argv: ["bash"], status: null } });
  h.onEvent("event", { type: "status", terminal: "t1", data: { status: { app: "pi", state: "working" }, status_ms: 1 } });
  h.onEvent("event", { type: "turn", terminal: "t1", data: { state: "done", turn: 3 } });
  h.onEvent("event", { type: "foreground", terminal: "t1", data: { argv: ["pi", "--session", "abc"], name: "pi", pid: 5 } });
  const t = h.terminals.get("t1")!;
  assert.equal(t.state, "live"); // turn's "state" is a status word, not the terminal state
  assert.equal(t.turn, 3);
  assert.equal(t.status_ms, 1);
  assert.deepEqual(t.status, { app: "pi", state: "working" });
  assert.deepEqual(t.argv, ["bash"]); // foreground does not clobber launch argv
  assert.deepEqual(t.foreground?.argv, ["pi", "--session", "abc"]);
  h.onEvent("event", { type: "removed", terminal: "t1", data: {} });
  assert.equal(h.terminals.has("t1"), false);
  assert.deepEqual(changes, ["t1", "t1", "t1", "t1", "t1"]);
});
