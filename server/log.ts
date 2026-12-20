import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 5 * 1024 * 1024;
let file: string | null = null;

export function setLogFile(p: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  file = p;
}

// Never pass message bodies, pairing codes or secrets here.
export function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`;
  process.stderr.write(line);
  if (!file) return;
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch {
    // logging must not take the service down
  }
}
