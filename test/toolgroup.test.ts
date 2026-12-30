import test from "node:test";
import assert from "node:assert/strict";
import { activityLabel, changedFiles, clusterCalls, collapsedSteps, duration, groupSteps, groupTurns, lineChanges, summarize, toolKind, toolSummary } from "../web/src/toolgroup.ts";
import type { Block, Entry } from "../web/src/types.ts";

const user = (id: string): Entry => ({ kind: "user", id, ts: "", text: "hi", images: 0 });
const text = (text: string): Block => ({ type: "text", text });
const call = (id: string): Block => ({ type: "toolCall", id, name: "read", args: "{}", argsTruncated: false });
const answer = (id: string, ...blocks: Block[]): Extract<Entry, { kind: "assistant" }> => ({
  kind: "assistant", id, ts: "", model: null, stopReason: blocks.some((b) => b.type === "toolCall") ? "toolUse" : "stop", error: null, blocks,
});
const result = (id: string): Extract<Entry, { kind: "toolResult" }> => ({
  kind: "toolResult", id: `r-${id}`, ts: "", toolCallId: id, toolName: "read", text: "ok", images: 0, isError: false, truncated: false, bytes: 2,
});
const question = user("q");
const first = answer("first", text("先看看"), call("1"));
const report = answer("last", text("最终汇报"));

test("a report folds narration, parallel calls, thinking and interim steps without losing details", () => {
  const thought: Block = { type: "thinking", text: "检查" };
  const second = answer("second", thought, call("2"), call("3"));
  const interim = answer("interim", text("中间说明"));
  const final = answer("last", thought, text("一"), text("二"));
  const entries = [question, first, result("1"), interim, second, result("3"), { ...result("2"), isError: true }, final];
  const { rows, results } = groupTurns(entries, false);
  assert.deepEqual(rows.map((e) => e.kind), ["user", "process", "assistant"]);
  const process = rows[1];
  assert.ok(process.kind === "process");
  assert.ok(process.complete);
  assert.deepEqual(process.names, ["read", "read", "read"]);
  assert.equal(process.failed, 1);
  assert.deepEqual(process.steps, [first, interim, second, { ...final, blocks: [thought] }]);
  assert.equal(results.get("2")?.id, "r-2");
  assert.deepEqual(rows[2], answer("last", text("一"), text("二")));
  assert.equal(final.blocks.length, 3);
});

test("a live tail stays visible through the final stream; only that turn changes when it ends", () => {
  const completed = [question, first, result("1"), report];
  const next = [user("q2"), answer("b", call("2"), call("3")), result("2"), result("3"), answer("summary", text("done"))];
  const prior = groupTurns(completed, false).rows;
  assert.deepEqual(prior.map((e) => e.kind), ["user", "process", "assistant"]);
  const live = groupTurns([...completed, ...next], true).rows;
  assert.deepEqual(live.slice(0, prior.length), prior);
  const trail = live.at(-1);
  assert.ok(trail?.kind === "process" && !trail.complete);
  assert.deepEqual(trail.steps, [next[1], next[4]]);
  assert.deepEqual(groupTurns([...completed, ...next], false).rows.map((e) => e.kind), ["user", "process", "assistant", "user", "process", "assistant"]);
});

test("standalone calls and results, failed turns, and answers without tools remain readable", () => {
  const two = answer("two", call("1"), call("2"));
  for (const entries of [[first, result("1")], [result("1")], [two, result("1"), { ...result("2"), pending: true }], [two, result("1"), result("2")]]) {
    const row = groupTurns(entries, false).rows[0];
    assert.ok(row.kind === "process" && !row.complete);
    assert.deepEqual(row.steps, [entries[0]]);
  }
  for (const stopReason of ["aborted", "length", "error"]) {
    const end = { ...report, stopReason, error: stopReason === "error" ? "timeout" : null };
    const rows = groupTurns([question, two, result("1"), result("2"), end], false).rows;
    assert.ok(rows[1].kind === "process" && !rows[1].complete);
    assert.equal(rows[1].phase, stopReason === "error" ? "执行失败" : stopReason === "aborted" ? "已停止" : "未完成");
    assert.deepEqual(rows[1].steps, [two]);
    assert.deepEqual(rows[2], end);
  }
  const plain = [question, answer("start", text("start")), report];
  assert.deepEqual(groupTurns(plain, false).rows, plain);
});

test("only a finished report adds the outer fold; text separates independent tool segments inside", () => {
  const extra = answer("extra", call("2"));
  const mixed = answer("mixed", text("然后测试"), call("3"), call("4"), text("收尾"), call("5"));
  const entries = [question, first, result("1"), extra, result("2"), mixed, result("3"), { ...result("4"), isError: true }, result("5")];
  for (const live of [true, false]) {
    const row = groupTurns(entries, live).rows[1];
    assert.ok(row.kind === "process" && !row.complete);
    assert.deepEqual(row.steps, [first, extra, mixed]);
  }
  const { rows, results } = groupTurns([...entries, report], false);
  const process = rows[1];
  assert.ok(process.kind === "process");
  assert.equal(process.names.length, 5);
  assert.equal(process.failed, 1);
  const steps = groupSteps(process.steps, results);
  assert.deepEqual(steps.map((s) => s.kind), ["assistant", "tools", "assistant", "tools", "assistant", "assistant"]);
  const runs = steps.filter((s) => s.kind === "tools");
  assert.deepEqual(runs.map((run) => [run.names.length, run.failed]), [[2, 0], [2, 1]]);
  assert.deepEqual(runs.flatMap((r) => r.steps.map((s) => s.kind === "assistant" && s.blocks[0])), [call("1"), call("2"), call("3"), call("4")]);
  const last = steps.at(-1);
  assert.ok(last?.kind === "assistant");
  assert.deepEqual(last.blocks, [call("5")]);
});

test("subgroups keep thoughts and do not count them as tool calls", () => {
  const thought: Block = { type: "thinking", text: "检查" };
  const second = answer("second", thought, call("2"));
  const steps = groupSteps([answer("a", call("1")), second, answer("end", thought)], new Map());
  const run = steps[0];
  assert.ok(run.kind === "tools");
  assert.deepEqual(run.names, ["read", "read"]);
  assert.deepEqual(run.steps.map((e) => e.kind === "assistant" && e.blocks[0]), [call("1"), thought, call("2")]);
  assert.deepEqual(steps[1], answer("end", thought));
});

test("prepending a page pairs orphan outputs and keeps the disclosure keyed to the same report", () => {
  const tail = [result("1"), answer("b", call("2")), result("2"), report];
  const page = groupTurns(tail, false);
  const history = groupTurns([question, first, ...tail], false);
  const before = page.rows[0];
  const after = history.rows[1];
  assert.ok(before.kind === "process" && after.kind === "process");
  assert.equal(before.id, after.id);
  assert.deepEqual(before.names, ["read", "read"]);
  assert.deepEqual(after.names, before.names);
  assert.deepEqual(before.steps.map((e) => e.id), ["r-1", "b"]);
  assert.deepEqual(after.steps.map((e) => e.id), ["first", "b"]);
  const oldRun = groupSteps(before.steps, page.results)[0];
  const newRun = groupSteps(after.steps, history.results)[1];
  assert.ok(oldRun.kind === "tools" && newRun.kind === "tools");
  assert.equal(oldRun.id, newRun.id);
  assert.deepEqual(newRun.names, ["read", "read"]);
});

test("the live timeline keeps tool rows mounted as the batch grows and skips redacted blocks", () => {
  const mixed = answer("mixed", { type: "thinking", text: "hidden", redacted: true }, call("1"));
  const before = groupSteps([mixed], new Map(), false);
  const after = groupSteps([mixed, answer("two", call("2")), answer("note", text("next"))], new Map(), false);
  assert.equal(before.length, 1);
  assert.equal(before[0].id, after[0].id);
  assert.deepEqual(after.map((e) => e.kind), ["tools", "assistant"]);
  assert.ok(after[0].kind === "tools" && after[0].steps.length === 2);
});

test("AGY questions stay outside collapsed tool chains, including in a completed turn", () => {
  const ask: Block = { type: "toolCall", name: "ask_question", id: "ask", args: "{}", argsTruncated: false,
    questions: [{ question: "Which?", options: ["a", "b"] }] };
  const calls = answer("calls", call("1"), call("2"), call("3"), call("4"), ask, call("5"));
  for (const complete of [true, false]) {
    const steps = groupSteps([calls], new Map(), complete);
    assert.equal(steps[0].kind, "tools");
    assert.ok(steps[1].kind === "assistant" && steps[1].blocks[0] === ask);
    assert.equal(steps.length, 3);
  }
  assert.equal(toolKind("ask_question").label, "提问");
});

test("long live chains collapse independently of the report, retaining a running or pending tool", () => {
  const short = answer("a", call("1"), call("2"), call("3"));
  const results = new Map([["1", { ...result("1"), isError: true }], ["2", result("2")], ["3", result("3")]]);
  const first = groupSteps([short], results, false)[0];
  assert.ok(first.kind === "tools");
  assert.equal(collapsedSteps(first, false, results, new Map()), null);
  const last = answer("b", call("4"));
  const run = groupSteps([short, last], results, false)[0];
  assert.ok(run.kind === "tools");
  assert.equal(run.failed, 1);
  assert.equal(run.id, first.id);
  const live = new Map([["4", { toolCallId: "4", name: "read", args: "{}", output: "", startedAt: 1, truncated: false }]]);
  assert.deepEqual(collapsedSteps(run, false, results, live), [last]);
  results.set("4", { ...result("4"), pending: true });
  assert.deepEqual(collapsedSteps(run, false, results, new Map()), [last]);
  results.set("4", result("4"));
  assert.deepEqual(collapsedSteps(run, false, results, new Map()), []);
  assert.deepEqual(collapsedSteps(first, true, results, live), []);
});

test("tool labels and compact summaries handle AGY and pi without showing file contents", () => {
  assert.equal(toolKind("bash").icon, toolKind("run_command").icon);
  assert.equal(toolKind("schedule").icon, "clock");
  assert.equal(toolKind("custom-tool").label, "custom-tool");
  assert.deepEqual(toolSummary("run_command", '{"CommandLine":"npm test","toolSummary":"跑回归测试"}'), { text: "跑回归测试" });
  assert.deepEqual(toolSummary("bash", '{"command":"git status -sb"}'), { text: "git status -sb", code: true });
  assert.deepEqual(toolSummary("read", '{"path":"/a/b.ts","offset":30,"limit":3}'), { text: "b.ts", range: ":30–32", code: true });
  assert.deepEqual(toolSummary("read_file", '{"Path":"/a/b.ts","StartLine":"1","EndLine":"180"}'), { text: "b.ts", range: ":1–180", code: true });
  assert.deepEqual(toolSummary("write_file", '{"Content":"text","Path":"/file.md"}'), { text: "file.md", range: "", code: true });
  assert.equal(toolSummary("write", '{"content":"truncated').text, "");
  assert.equal(toolSummary("read", '{"path":[] }').text, "");
});

test("use the prompt-to-report span and only confirmed structured plans", () => {
  const timed = { ...question, ts: "2026-01-01T00:00:00Z" };
  const final = { ...report, ts: "2026-01-01T00:16:06Z" };
  const plan = answer("plan", { type: "toolCall", id: "plan1", argsTruncated: false, name: "update_steps",
    args: JSON.stringify({ steps: [{ status: "done" }, { status: "in_progress" }] }) });
  const row = groupTurns([timed, plan, result("plan1"), final], false).rows[1];
  assert.ok(row.kind === "process" && row.complete);
  assert.deepEqual(row.plan, { done: 1, total: 2 });
  const labeled = answer("p", { type: "toolCall", id: "p", name: "update_plan", argsTruncated: false,
    args: JSON.stringify({ plan: [{ step: "Build", status: "completed" }, { step: "Review", status: "pending" }] }) });
  const steps = groupTurns([labeled, result("p"), final], false).rows[0];
  assert.ok(steps.kind === "process");
  assert.deepEqual(steps.plan?.items, [{ text: "Build", done: true }, { text: "Review", done: false }]);
  assert.equal(row.duration, "16 分 6 秒");
  const partial = groupTurns([plan, { ...result("plan1"), isError: true }, final], false).rows[0];
  assert.ok(partial.kind === "process" && !partial.plan && !partial.duration);
  assert.equal(duration(-1), "");
  assert.equal(duration(320), "<1 秒");
});

test("activity labels prioritize frequent work, keep order and count tools only", () => {
  assert.equal(activityLabel(["read", "read_file", "bash"]), "读取文件、执行命令");
  assert.equal(activityLabel(["grep", "read", "edit", "bash", "bash"]), "搜索、读取文件、执行命令等");
  const live = groupTurns([first, result("1")], true).rows[0];
  assert.ok(live.kind === "process" && live.phase === "正在工作");
});

test("line changes count the whole lines between a shared head and tail", () => {
  assert.deepEqual(lineChanges("a\nb\nc", "a\nB\nc"), { added: 1, removed: 1 });
  assert.deepEqual(lineChanges("", "x\ny"), { added: 2, removed: 0 });
  assert.deepEqual(lineChanges("only", ""), { added: 0, removed: 1 });
  assert.deepEqual(lineChanges("same", "same"), { added: 0, removed: 0 });
  assert.deepEqual(lineChanges("a\nb\nc\n", "a\nb\nc\nd\n"), { added: 1, removed: 0 });
  const big = Array.from({ length: 20000 }, (_, i) => `old ${i}`).join("\n");
  const next = Array.from({ length: 20000 }, (_, i) => `new ${i}`).join("\n");
  assert.deepEqual(lineChanges(big, next), { added: 20000, removed: 20000 });
});

test("changed files read pi, AGY and patch arguments without showing content", () => {
  assert.deepEqual(changedFiles(JSON.stringify({ path: "/a/b.ts", oldText: "x\ny", newText: "x" }), "edit"),
    [{ path: "/a/b.ts", name: "b.ts", added: 0, removed: 1 }]);
  assert.deepEqual(changedFiles(JSON.stringify({ Path: "/p/r.md", Target: "a\nb", Replacement: "a\nb\nc" }), "edit_file"),
    [{ path: "/p/r.md", name: "r.md", added: 1, removed: 0 }]);
  assert.deepEqual(changedFiles(JSON.stringify({ Path: "/p/n.md", Content: "1\n2" }), "write_file"),
    [{ path: "/p/n.md", name: "n.md", added: 2, removed: 0 }]);
  assert.deepEqual(changedFiles(JSON.stringify({ path: "/p/e.ts", edits: [{ oldText: "a", newText: "b" }, { oldText: "c\nd", newText: "c" }] }), "edit"),
    [{ path: "/p/e.ts", name: "e.ts", added: 1, removed: 2 }]);
  const patch = JSON.stringify({ input: "*** Begin Patch\n*** Update File: /p/a.ts\n-x\n+y\n*** Add File: /p/b.ts\n+z\n*** End Patch" });
  assert.deepEqual(changedFiles(patch, "apply_patch").map((c) => [c.name, c.added, c.removed]), [["a.ts", 1, 1], ["b.ts", 1, 0]]);
  assert.deepEqual(changedFiles('{"path":"/p/x.ts","oldTex', "edit"), []);
  assert.deepEqual(changedFiles(JSON.stringify({ path: "/p/x.ts", content: "z" }), "read"), []);
});

test("the digest groups calls by kind and lists distinct files", () => {
  const edit = answer("edit", { type: "toolCall", id: "e1", name: "edit", argsTruncated: false, args: JSON.stringify({ path: "/p/a.ts", oldText: "one", newText: "two" }) });
  const read = answer("read", call("r1"), { type: "toolCall", id: "r2", name: "read", argsTruncated: false, args: JSON.stringify({ path: "/p/a.ts" }) });
  const results = new Map([["e1", { ...result("e1"), toolName: "edit" }], ["r1", result("r1")], ["r2", { ...result("r2"), toolName: "read" }]]);
  const digest = summarize([edit, read, answer("cmd", { type: "toolCall", id: "c1", name: "run_command", argsTruncated: false, args: "{}" })], results);
  assert.deepEqual(digest.parts.map((p) => [p.group, p.count]), [["编辑", 1], ["命令", 1], ["读取", 2]]);
  assert.deepEqual(digest.parts[2].lines, ["a.ts"]);
  assert.deepEqual(digest.changes.map((c) => [c.name, c.added, c.removed]), [["a.ts", 1, 1]]);
  // An unpaired call still counts; only a returned edit can be measured.
  assert.equal(summarize([edit], new Map()).changes.length, 0);
});

test("adjacent same-kind calls fold into one line and keep order across kinds", () => {
  const steps = [answer("1", call("1")), answer("2", call("2")), answer("3", call("3")),
    answer("4", { type: "toolCall", id: "4", name: "run_command", argsTruncated: false, args: JSON.stringify({ CommandLine: "npm test" }) })];
  const results = new Map([["1", result("1")], ["2", result("2")], ["3", { ...result("3"), isError: true }], ["4", { ...result("4"), toolName: "run_command" }]]);
  const out = clusterCalls(steps, results, new Map());
  assert.equal(out.length, 2);
  const cluster = out[0];
  assert.ok(cluster.kind === "cluster");
  assert.equal(cluster.count, 3);
  assert.equal(cluster.failed, 1);
  assert.equal(cluster.steps.length, 3);
  assert.deepEqual(out[1], steps[3]);
  // A single call stays a plain row, so no pointless disclosure appears.
  assert.deepEqual(clusterCalls([steps[3]], results, new Map()), [steps[3]]);
  // Thinking starts a new group even between identical calls.
  const thought = answer("t", { type: "thinking", text: "x" }, call("5"));
  const split = clusterCalls([steps[0], thought], new Map([["1", result("1")], ["5", result("5")]]), new Map());
  assert.deepEqual(split.map((e) => e.kind), ["assistant", "assistant"]);
  // A running call inside a cluster marks the batch as running.
  const live = new Map([["1", { toolCallId: "1", name: "read", args: "{}", output: "", startedAt: 1, truncated: false }]]);
  const liveOut = clusterCalls([steps[0], steps[1]], new Map([["1", result("1")]]), live);
  assert.ok(liveOut[0].kind === "cluster" && liveOut[0].running);
});
