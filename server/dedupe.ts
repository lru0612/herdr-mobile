// Send idempotency (after reference/pi-mobile-bridge dedupe.js). A phone that
// retries after a network failure reuses its clientMessageId; records hold ids
// and small results only, survive restarts and expire after 24 hours.

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./auth.ts";
import { log } from "./log.ts";

const TTL_MS = 24 * 3_600_000;
const MAX_RECORDS = 2000;

export interface SentRecord {
  at: number;
  state: "pending" | "done";
  sessionId?: string;
  result?: unknown;
}

export class Dedupe {
  file: string;
  now: () => number;
  records = new Map<string, SentRecord>();

  constructor(dir: string, now: () => number = Date.now) {
    this.file = path.join(dir, "sent.json");
    this.now = now;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const [k, v] of Object.entries(raw?.records ?? {})) if (v && Number.isFinite((v as SentRecord).at)) this.records.set(k, v as SentRecord);
      this.prune();
    } catch {}
  }

  private prune(): void {
    const cutoff = this.now() - TTL_MS;
    for (const [k, r] of this.records) if (r.at < cutoff) this.records.delete(k);
    while (this.records.size > MAX_RECORDS) this.records.delete(this.records.keys().next().value!);
  }

  private save(): void {
    this.prune();
    try {
      writeFileAtomic(this.file, JSON.stringify({ version: 1, records: Object.fromEntries(this.records) }));
    } catch (e) {
      log("sent.json write failed:", String((e as Error).message));
    }
  }

  get(key: string): SentRecord | null {
    const r = this.records.get(key);
    if (!r || r.at < this.now() - TTL_MS) return null;
    return r;
  }

  begin(key: string, sessionId: string): void {
    this.records.set(key, { at: this.now(), state: "pending", sessionId });
    this.save();
  }

  finish(key: string, result: unknown): void {
    const prev = this.records.get(key);
    this.records.set(key, { ...prev, at: this.now(), state: "done", result });
    this.save();
  }

  /** It definitely did not go in: the same id may be tried again. */
  forget(key: string): void {
    if (this.records.delete(key)) this.save();
  }
}
