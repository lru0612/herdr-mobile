// Event hub: every phone event gets a monotonically increasing seq (the SSE
// id) and sits in a ring buffer for catch-up after a reconnect. A new process
// has a new instanceId, so a client holding an older instance's seq resyncs.
// Session events go only to streams that focus on that session.

import crypto from "node:crypto";

const MAX_EVENTS = 5000;
const MAX_AGE_MS = 30 * 60_000;
const MAX_BYTES = 16 * 1024 * 1024;

export interface HubEntry {
  seq: number;
  at: number;
  event: string;
  sessionId: string | null;
  frame: string;
}

export type ReplayPlan = { mode: "fresh" | "replay" | "resync"; reason?: string; entries: HubEntry[] };

export class Hub {
  instanceId = crypto.randomUUID();
  seq = 0;
  entries: HubEntry[] = [];
  bytes = 0;
  listeners = new Set<(e: HubEntry) => void>();
  now: () => number;
  maxEvents: number;

  constructor(opts: { now?: () => number; maxEvents?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.maxEvents = opts.maxEvents ?? MAX_EVENTS;
  }

  subscribe(fn: (e: HubEntry) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  publish(event: string, data: unknown, sessionId: string | null = null): HubEntry {
    const seq = ++this.seq;
    const frame = `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const entry: HubEntry = { seq, at: this.now(), event, sessionId, frame };
    this.entries.push(entry);
    this.bytes += frame.length;
    this.evict();
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {}
    }
    return entry;
  }

  private evict(): void {
    const cutoff = this.now() - MAX_AGE_MS;
    let drop = 0;
    while (drop < this.entries.length) {
      const e = this.entries[drop];
      if (this.entries.length - drop <= this.maxEvents && this.bytes <= MAX_BYTES && e.at >= cutoff) break;
      this.bytes -= e.frame.length;
      drop++;
    }
    if (drop) this.entries.splice(0, drop);
  }

  get firstSeq(): number {
    return this.entries.length ? this.entries[0].seq : this.seq + 1;
  }

  /**
   * fresh: no position, start live. replay: everything after `after` is
   * buffered. resync: other instance, position ahead, or already evicted.
   */
  replay(after: number | null, instance: string | null): ReplayPlan {
    if (instance && instance !== this.instanceId) return { mode: "resync", reason: "instance", entries: [] };
    if (after === null) return { mode: "fresh", entries: [] };
    if (after > this.seq) return { mode: "resync", reason: "ahead", entries: [] };
    this.evict();
    if (after < this.firstSeq - 1) return { mode: "resync", reason: "expired", entries: [] };
    return { mode: "replay", entries: this.entries.slice(after - this.firstSeq + 1) };
  }
}
