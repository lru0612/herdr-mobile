// Web Push: VAPID keys in vapid.json, subscriptions in push.json (per device).
// Payloads carry a title, a short body and the URL to open; never transcript text
// beyond the session title.

import fs from "node:fs";
import path from "node:path";
// @ts-ignore web-push 4 ships no types
import * as webpush from "web-push";
import { writeFileAtomic } from "./auth.ts";
import { log } from "./log.ts";

interface Sub {
  deviceId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
}

export class Push {
  dir: string;
  publicKey = "";
  subs: Sub[] = [];
  lastError: string | null = null;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const vapidFile = path.join(dir, "vapid.json");
    let vapid: { publicKey: string; privateKey: string } | null = null;
    try {
      vapid = JSON.parse(fs.readFileSync(vapidFile, "utf8"));
    } catch {}
    if (!vapid?.publicKey || !vapid?.privateKey) {
      vapid = (webpush as any).generateVAPIDKeys();
      writeFileAtomic(vapidFile, JSON.stringify(vapid));
    }
    this.publicKey = vapid!.publicKey;
    (webpush as any).setVapidDetails(process.env.HERDR_MOBILE_VAPID_SUBJECT || "mailto:herdr-mobile@localhost", vapid!.publicKey, vapid!.privateKey);
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, "push.json"), "utf8"));
      this.subs = (raw?.subs ?? []).filter((s: any) => typeof s?.endpoint === "string" && s.keys?.p256dh && s.keys?.auth);
    } catch {}
  }

  private save(): void {
    writeFileAtomic(path.join(this.dir, "push.json"), JSON.stringify({ version: 1, subs: this.subs }));
  }

  subscribe(deviceId: string, sub: any): void {
    if (typeof sub?.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint) || typeof sub.keys?.p256dh !== "string" || typeof sub.keys?.auth !== "string") {
      throw Object.assign(new Error("invalid subscription"), { status: 400 });
    }
    this.subs = this.subs.filter((s) => s.endpoint !== sub.endpoint);
    this.subs.push({ deviceId, endpoint: sub.endpoint.slice(0, 2000), keys: { p256dh: sub.keys.p256dh.slice(0, 200), auth: sub.keys.auth.slice(0, 100) }, createdAt: Date.now() });
    this.save();
  }

  unsubscribe(deviceId: string, endpoint?: string): void {
    this.subs = this.subs.filter((s) => !(s.deviceId === deviceId && (!endpoint || s.endpoint === endpoint)));
    this.save();
  }

  dropDevice(deviceId: string): void {
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => s.deviceId !== deviceId);
    if (this.subs.length !== before) this.save();
  }

  async send(payload: { title: string; body: string; url: string; tag?: string }, onlyDevice?: string): Promise<number> {
    let sent = 0;
    const gone: string[] = [];
    await Promise.all(
      this.subs
        .filter((s) => !onlyDevice || s.deviceId === onlyDevice)
        .map(async (s) => {
          try {
            await (webpush as any).sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { TTL: 3600, urgency: "high", topic: payload.tag?.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || undefined });
            sent++;
          } catch (e: any) {
            if (e?.statusCode === 404 || e?.statusCode === 410) gone.push(s.endpoint);
            else {
              this.lastError = `${e?.statusCode ?? ""} ${String(e?.message ?? e)}`.trim().slice(0, 300);
              log("push failed:", this.lastError);
            }
          }
        }),
    );
    if (gone.length) {
      this.subs = this.subs.filter((s) => !gone.includes(s.endpoint));
      this.save();
    }
    return sent;
  }
}
