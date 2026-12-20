// Terminal picture for the phone: `hc attach --observe <t>` as a child process
// writes the raw terminal byte stream (first a full repaint, then live output)
// and never types or resizes (M0 test c). One child per viewer.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { log } from "./log.ts";

const BATCH_MS = 30;

export interface TermSink {
  info(cols: number, rows: number): void;
  data(chunk: Buffer): void;
  end(reason: string): void;
}

export class TerminalStream {
  bin: string;
  address: string;
  sink: TermSink;
  child: ChildProcessWithoutNullStreams | null = null;
  pending: Buffer[] = [];
  timer: NodeJS.Timeout | null = null;
  closed = false;
  restarts = 0;

  constructor(bin: string, address: string, sink: TermSink) {
    this.bin = bin;
    this.address = address;
    this.sink = sink;
  }

  start(cols: number, rows: number): void {
    if (this.closed) return;
    this.stopChild();
    this.sink.info(cols, rows);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HC_")));
    const child = spawn(this.bin, ["attach", "--observe", this.address], { stdio: ["pipe", "pipe", "pipe"], env });
    this.child = child;
    child.stdin.on("error", () => {});
    child.stdout.on("data", (b: Buffer) => {
      this.pending.push(b);
      if (!this.timer) this.timer = setTimeout(() => this.flush(), BATCH_MS);
    });
    let err = "";
    child.stderr.on("data", (b: Buffer) => (err = (err + b.toString("utf8")).slice(-2000)));
    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.flush();
      this.child = null;
      if (!this.closed) {
        const reason = err.replace(/\[detached from [^\]]*\]/, "").trim() || `attach exited (${code})`;
        log(`terminal stream ${this.address} ended: ${reason.slice(0, 200)}`);
        this.closed = true;
        this.sink.end(reason.slice(0, 300));
      }
    });
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length) return;
    const all = Buffer.concat(this.pending);
    this.pending = [];
    this.sink.data(all);
  }

  private stopChild(): void {
    const c = this.child;
    this.child = null;
    if (c) c.kill();
    this.pending = [];
  }

  close(): void {
    this.closed = true;
    this.stopChild();
    if (this.timer) clearTimeout(this.timer);
  }
}
