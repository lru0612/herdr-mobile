import type { Entry, Page } from "./types";

// Keep only recent committed rows in memory; never restore run state or a draft from a snapshot.
export const PAGE_SIZE = 15;
type Tail = { entries: Entry[]; title: string | null; hasMore: boolean };
const recent = new Map<string, Tail & { at: number }>();

export function rememberTail(sid: string, page: Tail, now = Date.now()) {
  recent.delete(sid);
  if (!page.entries.length) return;
  recent.set(sid, {
    entries: page.entries.slice(-PAGE_SIZE), title: page.title,
    hasMore: page.hasMore || page.entries.length > PAGE_SIZE, at: now,
  });
  if (recent.size > 3) recent.delete(recent.keys().next().value!);
}

export function recentTail(sid: string, now = Date.now()): Tail | undefined {
  const saved = recent.get(sid);
  if (saved && now - saved.at < 120_000) return saved;
  recent.delete(sid);
}

export function forgetTail(sid: string) {
  recent.delete(sid);
}

// Only suppress recovered provider errors in the current request. Keep partial output and original page cursors.
export function visibleEntries(entries: Entry[]): Entry[] {
  const visible: Entry[] = [];
  let recovered = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "user" && (e.images || !/^(?:\/?retry|重试|重试一下|再试一次)[。！!]?$/i.test(e.text.trim()))) recovered = false;
    if (e.kind === "branchSummary" || e.kind === "bash") recovered = false;
    if (e.kind === "assistant") {
      if (e.stopReason === "aborted") recovered = false;
      else if (e.stopReason === "error" || e.error) {
        if (recovered) {
          if (e.blocks.some((b) => b.type === "toolCall" || b.text.trim())) visible.push({ ...e, error: null });
          continue;
        }
      } else if (e.stopReason === "stop" || e.stopReason === "toolUse" || (!e.stopReason && e.blocks.some((b) => b.type === "text" && b.text.trim()))) {
        recovered = true;
      }
    }
    visible.push(e);
  }
  return visible.reverse();
}

export function appendNew(old: Entry[], add: Entry[]): Entry[] {
  const seen = new Set(old.map((e) => e.id));
  const fresh = add.filter((e) => {
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
  return fresh.length ? [...old, ...fresh] : old;
}

// A page can be entirely tool output. Read back to a new prompt, or the exact one picked on the rail.
export async function olderBatch(before: string, until: string | undefined,
  fetchPage: (cursor: string, limit: number) => Promise<Pick<Page, "entries" | "hasMore">>) {
  const pages: Entry[][] = [];
  const visited = new Set<string>();
  let limit = until ? 200 : PAGE_SIZE;
  let hasMore = false;
  for (;;) {
    visited.add(before);
    const page = await fetchPage(before, limit);
    const next = page.entries[0]?.id;
    if (!next || visited.has(next)) { hasMore = false; break; }
    pages.push(page.entries);
    hasMore = page.hasMore;
    if (!hasMore || page.entries.some((e) => until ? e.id === until : e.kind === "user")) break;
    before = next;
    limit = Math.min(200, limit * 2);
  }
  return { entries: pages.reverse().flat(), hasMore };
}

// Preserve paged history only on overlap. Never stitch a new branch onto a cached tail.
export function mergeTail(old: Entry[], page: Entry[], reset: boolean, mutableSteps = false) {
  if (reset || !page.length) return page;
  const first = old.findIndex((e) => e.id === page[0].id);
  if (first < 0) return page;
  // AGY rewrites a step under the same ID when a tool finishes.
  if (!mutableSteps && old.length === first + page.length && page.every((e, i) => old[first + i].id === e.id)) return old;
  return old.slice(0, first).concat(page);
}
