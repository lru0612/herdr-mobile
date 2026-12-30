// Mobile follow-ups stay here until one bridge command claims them. Pi's TUI
// cannot turn an individual native follow-up into a steer once submitted.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./auth.ts";
import type { BridgeConn, BridgeServer } from "./bridges.ts";
import { HttpError } from "./http.ts";
import type { Hub } from "./hub.ts";
import type { LiveState } from "./live-state.ts";
import { parsePhotos, type Photo } from "./images.ts";
import { log } from "./log.ts";

type Item = {
  sessionId: string; id: string; owner: string; text: string; images: Photo[];
  state: "queued" | "sending" | "paused" | "uncertain";
};

export class MobileQueue {
  private items: Item[] = [];
  private file: string;
  private unreadable = false;
  private hub: Hub;
  private bridges: BridgeServer;
  private live: LiveState;

  constructor(dir: string, hub: Hub, bridges: BridgeServer, live: LiveState) {
    this.file = path.join(dir, "mobile-queue.json");
    this.hub = hub;
    this.bridges = bridges;
    this.live = live;
    try {
      // Never replay a send across a process restart, even if the ACK was lost.
      const saved: Item[] = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.items = saved.map((m) => {
        if (typeof m.sessionId !== "string" || typeof m.id !== "string" || typeof m.text !== "string" || !Array.isArray(m.images)) {
          throw new Error("invalid queue");
        }
        return { ...m, images: parsePhotos(m.images), state: m.state === "queued" || m.state === "paused" ? "paused" : "uncertain" };
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.unreadable = true;
        log("mobile queue unavailable; preserving original file");
      }
    }
  }

  view(sessionId: string) {
    return this.items.filter((m) => m.sessionId === sessionId).map(({ id, text, images, state }) => ({
      id, text: text.length > 500 ? text.slice(0, 500) + "…" : text, images: images.length, state,
    }));
  }

  private commit(sid: string, next: Item[], required = false) {
    if (this.unreadable) throw new HttpError(503, "QUEUE_STORAGE", "无法读取队列，消息未发送");
    const data = JSON.stringify(next);
    if (required && (next.length > 32 || Buffer.byteLength(data) > 8 * 1024 * 1024)) {
      throw new HttpError(409, "QUEUE_FULL", "待发送的消息太多，请稍后再试");
    }
    try {
      writeFileAtomic(this.file, data);
    } catch {
      if (required) throw new HttpError(503, "QUEUE_STORAGE", "无法保存队列，消息未发送");
      // A persisted 'sending' item becomes uncertain on restart, never queued again.
      log("mobile queue update could not be saved");
    }
    this.items = next;
    this.hub.publish("queue", { sessionId: sid, items: this.view(sid) }, sid);
  }

  find(sid: string, id: string) {
    return this.items.find((m) => m.sessionId === sid && m.id === id);
  }

  add(sessionId: string, id: string, owner: string, text: string, images: Photo[]) {
    this.commit(sessionId, [...this.items, { sessionId, id, owner, text, images, state: "queued" }], true);
  }

  discard(sid: string, id: string) {
    const item = this.find(sid, id);
    if (!item || item.state === "sending") throw new HttpError(409, "NOT_QUEUED", "消息已提交，不能移除");
    this.commit(sid, this.items.filter((m) => m !== item), true);
  }

  async deliver(sid: string, id: string, steer: boolean) {
    const item = this.find(sid, id);
    if (!item || (item.state !== "queued" && item.state !== "paused")) {
      throw new HttpError(409, "NOT_QUEUED", "消息已提交或已移除，请查看会话");
    }
    if (/^\/compact(?:\s|$)/.test(item.text.trim())) throw new HttpError(409, "COMMAND_ONLY", "不能从队列压缩，请移除后在 pi 空闲时单独发送 /compact");
    if (item.text.trim() === "/reload") throw new HttpError(409, "RELOAD_ONLY", "不能从队列重载，请移除后在 pi 空闲时单独发送 /reload");
    const conn = this.bridges.bySession(sid);
    if (!conn || (item.state === "queued" && item.owner !== conn.id)) {
      throw new HttpError(409, "NO_BRIDGE", "原会话已断开，请确认连接后再试");
    }
    if (item.images.length && !conn.hello?.imageMessages) throw new HttpError(409, "IMAGE_BRIDGE_REQUIRED", "当前会话无法接收图片");
    // Claim synchronously before awaiting the bridge. A tap racing agent_settled cannot win twice.
    const sending: Item = { ...item, owner: conn.id, state: "sending" };
    this.commit(sid, this.items.map((m) => m === item ? sending : m), true);
    const finish = (state?: Item["state"]) => {
      if (!this.items.includes(sending)) return;
      this.commit(sid, state ? this.items.map((m) => m === sending ? { ...sending, state } : m) : this.items.filter((m) => m !== sending));
    };
    try {
      const ack = await this.bridges.command(conn, "send", {
        text: item.text, images: item.images, deliverAs: steer ? "steer" : "followUp",
      }, 15_000);
      // A steer is shown by its own pill; keeping the queue row too would say it twice.
      if (ack.delivered === "steer") this.live.addSteer(sid, item.id, item.text, item.images.length);
      finish();
    } catch (e) {
      const timeout = /timed out/.test((e as Error).message);
      finish(timeout ? "uncertain" : "paused");
      throw new HttpError(timeout ? 504 : 409, timeout ? "UNCERTAIN" : "QUEUE_REFUSED",
        timeout ? "发送结果不确定，请先查看会话，系统不会重发" : `发送失败：${(e as Error).message}`);
    }
  }

  pause(conn: BridgeConn) {
    const sid = conn.hello?.sessionId;
    const owns = (m: Item) => m.owner === conn.id && m.sessionId === sid;
    if (!sid || !this.items.some(owns)) return;
    this.commit(sid, this.items.map((m) => !owns(m) ? m :
      { ...m, state: m.state === "queued" || m.state === "paused" ? "paused" : "uncertain" }));
  }

  event(conn: BridgeConn, msg: any) {
    const sid = conn.hello?.sessionId;
    if (!sid || !this.items.length) return;
    const owns = (m: Item) => m.owner === conn.id && m.sessionId === sid;
    if (msg.type !== "agent_settled") return;
    if (msg.aborted) return this.pause(conn);
    const remaining = this.items;
    if (remaining.some((m) => owns(m) && m.state === "sending")) return;
    const head = remaining.find((m) => owns(m) && m.state === "queued");
    if (!head) return;
    void this.deliver(sid, head.id, false).catch(() => this.pause(conn));
  }
}
