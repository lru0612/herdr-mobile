import test from "node:test";
import assert from "node:assert/strict";
import { appendNew, forgetTail, mergeTail, olderBatch, PAGE_SIZE, recentTail, rememberTail, visibleEntries } from "../web/src/transcript.ts";
import type { Entry } from "../web/src/types.ts";

const row = (id: number): Entry => ({ kind: "user", id: String(id), ts: "", text: "demo", images: 0 });

test("a quick return can reuse only the last page, not live state or other sessions", () => {
  const entries = Array.from({ length: PAGE_SIZE + 4 }, (_, i) => row(i));
  const data = { entries, title: "preview", hasMore: false, run: { running: true } };
  rememberTail("first", data, 100);
  const cached = recentTail("first", 101)!;
  assert.deepEqual(cached.entries, entries.slice(4));
  assert.equal(cached.hasMore, true);
  assert.ok(!("run" in cached));
  assert.equal(recentTail("other", 101), undefined);
  for (const key of ["second", "third", "fourth"]) rememberTail(key, data, 200);
  assert.equal(recentTail("first", 201), undefined);
  assert.equal(recentTail("second", 121000), undefined);
  forgetTail("third");
  assert.equal(recentTail("third", 201), undefined);
  rememberTail("fourth", { ...data, entries: [] }, 202);
  assert.equal(recentTail("fourth", 203), undefined);
});

test("successful retry clears only recovered errors across page and SSE boundaries", () => {
  const failed: Entry = { kind: "assistant", id: "err", ts: "", error: "timeout", blocks: [], model: null, stopReason: "error" };
  const partial: Entry = { ...failed, id: "partial", blocks: [{ type: "text", text: "partial answer" }] };
  const success: Entry = { ...failed, id: "ok", error: null, stopReason: "stop", blocks: [{ type: "text", text: "done" }] };
  const old = [row(1), failed, partial];
  assert.deepEqual(visibleEntries(old), old);
  for (const reason of ["pending", "aborted", "length"]) {
    assert.equal(visibleEntries([...old, { ...success, stopReason: reason }]).length, 4);
  }
  assert.deepEqual(visibleEntries(appendNew(old, [success])), [row(1), { ...partial, error: null }, success]);
  assert.equal(partial.error, "timeout");
  assert.deepEqual(visibleEntries([failed, row(2), success]), [failed, row(2), success]);
  const retry = { ...row(3), kind: "user", text: "重试", images: 0 } as const;
  assert.deepEqual(visibleEntries([failed, retry, success]), [retry, success]);
  assert.deepEqual(visibleEntries([failed, retry]), [failed, retry]);
  assert.deepEqual(visibleEntries([failed, { ...success, stopReason: "toolUse" }]), [{ ...success, stopReason: "toolUse" }]);
});

test("automatic history crosses tool-only pages to the previous user, including photo-only prompts", async () => {
  const tool = (id: number): Entry => ({ kind: "toolResult", id: String(id), ts: "", toolCallId: String(id), toolName: "read", text: "", images: 0, isError: false, truncated: false, bytes: 0 });
  const photo = { ...row(3), text: "", images: 1 } as Entry;
  const requests: string[] = [];
  const batch = await olderBatch("7", undefined, async (cursor) => {
    requests.push(cursor);
    return { entries: cursor === "7" ? [tool(5), tool(6)] : cursor === "5" ? [tool(4)] : [photo], hasMore: true };
  });
  assert.deepEqual(requests, ["7", "5", "4"]);
  assert.deepEqual(batch, { entries: [photo, tool(4), tool(5), tool(6)], hasMore: true });
});

test("overview keeps its exact target; an exhausted, empty or repeating cursor stops pagination", async () => {
  const seen: number[] = [];
  const batch = await olderBatch("3", "1", async (cursor, limit) => {
    seen.push(limit);
    return { entries: [row(Number(cursor) - 1)], hasMore: true };
  });
  assert.deepEqual(seen, [200, 200]);
  assert.deepEqual(batch, { entries: [row(1), row(2)], hasMore: true });
  for (const entries of [[], [row(3)]]) {
    assert.deepEqual(await olderBatch("3", undefined, async () => ({ entries, hasMore: true })), { entries: [], hasMore: false });
  }
  const only: Entry = { kind: "compaction", id: "c", ts: "", summary: "", tokensBefore: 1 };
  assert.deepEqual(await olderBatch("3", undefined, async () => ({ entries: [only], hasMore: false })), { entries: [only], hasMore: false });
});

test("refresh keeps paged history only on overlap and drops invalidated or empty tails", () => {
  const history = [1, 2, 3].map(row);
  assert.equal(mergeTail(history, [2, 3].map(row), false), history);
  const rewritten = { ...row(3), text: "updated" };
  assert.deepEqual(mergeTail(history, [row(2), rewritten], false, true), [row(1), row(2), rewritten]);
  assert.deepEqual(mergeTail(history, [2, 3, 4].map(row), false), [1, 2, 3, 4].map(row));
  assert.deepEqual(mergeTail(history, [2, 5].map(row), true), [2, 5].map(row));
  assert.deepEqual(mergeTail(history, [6, 7].map(row), false), [6, 7].map(row));
  assert.deepEqual(mergeTail(history, [], false), []);
  assert.deepEqual(appendNew(history, [3, 4, 4].map(row)), [1, 2, 3, 4].map(row));
});
