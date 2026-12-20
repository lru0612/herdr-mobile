// Device pairing and authentication (after reference/pi-mobile-bridge auth.js).
//
// - `node bin/pair.mjs` on the workspace writes pairing.json: sha256 of an
//   8-character code, single use, 5 minutes. The code itself is only printed.
// - Wrong codes count towards a global lockout.
// - A paired device gets `<deviceId>.<secret>`; devices.json keeps sha256(secret)
//   only. Requests present it as an HttpOnly cookie or `Authorization: Bearer`.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type http from "node:http";

export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 8;
export const CODE_TTL_MS = 5 * 60_000;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 10 * 60_000;
const LOCKOUT_MS = 10 * 60_000;
const MAX_DEVICES = 20;
export const COOKIE_NAME = "hm_device";
const COOKIE_MAX_AGE_S = 400 * 24 * 3600;

export const sha256 = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

function safeEqualHex(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || !/^[0-9a-f]*$/.test(a + b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export function writeFileAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

export function randomCode(): string {
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return out;
}

export const normalizeCode = (input: unknown) =>
  String(input ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 32);

/** Used by bin/pair.mjs: create a code and store only its hash. */
export function createPairing(stateDir: string, now = Date.now()): { code: string; expiresAt: number } {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const code = randomCode();
  const expiresAt = now + CODE_TTL_MS;
  writeFileAtomic(path.join(stateDir, "pairing.json"), JSON.stringify({ codeHash: sha256(code), expiresAt }));
  return { code, expiresAt };
}

export function parseCookies(header: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

function parseCredential(v: unknown): { deviceId: string; secret: string } | null {
  const m = /^([a-z0-9]{8,64})\.([A-Za-z0-9_-]{40,64})$/.exec(String(v ?? ""));
  return m ? { deviceId: m[1], secret: m[2] } : null;
}

export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  userAgent: string;
}

export class AuthError extends Error {
  status: number;
  code: string;
  retryAfterMs?: number;
  constructor(status: number, code: string, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export class Auth {
  dir: string;
  now: () => number;
  devices: Device[] = [];
  failures: number[] = [];
  lockedUntil = 0;

  constructor(dir: string, now: () => number = Date.now) {
    this.dir = dir;
    this.now = now;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, "devices.json"), "utf8"));
      this.devices = (Array.isArray(raw?.devices) ? raw.devices : []).filter(
        (d: any) => d && /^[a-z0-9]{8,64}$/.test(d.id) && /^[a-f0-9]{64}$/.test(d.tokenHash),
      );
    } catch {}
  }

  private save(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(path.join(this.dir, "devices.json"), JSON.stringify({ version: 1, devices: this.devices }, null, 1));
  }

  isLocked(): boolean {
    return this.lockedUntil > this.now();
  }

  private fail(): void {
    const now = this.now();
    this.failures = this.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
    this.failures.push(now);
    if (this.failures.length >= MAX_FAILURES) {
      this.lockedUntil = now + LOCKOUT_MS;
      this.failures = [];
      try {
        fs.unlinkSync(path.join(this.dir, "pairing.json")); // a guessed-at code is burned
      } catch {}
    }
  }

  pair(code: unknown, deviceName: unknown, userAgent: unknown): { device: Device; credential: string } {
    if (this.isLocked()) throw new AuthError(429, "PAIRING_LOCKED", "配对已暂时锁定，请稍后在服务器上重新生成配对码", this.lockedUntil - this.now());
    const file = path.join(this.dir, "pairing.json");
    let pairing: { codeHash?: string; expiresAt?: number } | null = null;
    try {
      pairing = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {}
    const normalized = normalizeCode(code);
    const live = pairing && typeof pairing.expiresAt === "number" && pairing.expiresAt > this.now();
    const valid = live && normalized.length === CODE_LENGTH && safeEqualHex(sha256(normalized), pairing!.codeHash);
    if (!valid) {
      this.fail();
      if (pairing && !live) {
        try {
          fs.unlinkSync(file);
        } catch {}
        throw new AuthError(401, "PAIRING_INVALID", "配对码已过期，请重新生成");
      }
      throw new AuthError(401, "PAIRING_INVALID", "配对码不正确或已失效");
    }
    try {
      fs.unlinkSync(file); // single use
    } catch {}
    if (this.devices.length >= MAX_DEVICES) throw new AuthError(409, "LIMIT_EXCEEDED", `最多配对 ${MAX_DEVICES} 台设备`);
    const id = crypto.randomBytes(12).toString("hex");
    const secret = crypto.randomBytes(32).toString("base64url");
    const name = String(deviceName ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) || "未命名设备";
    const device: Device = { id, name, tokenHash: sha256(secret), createdAt: this.now(), lastSeenAt: this.now(), userAgent: String(userAgent ?? "").slice(0, 200) };
    this.devices.push(device);
    this.save();
    return { device, credential: `${id}.${secret}` };
  }

  authenticate(req: http.IncomingMessage): Device | null {
    const authz = String(req.headers.authorization ?? "");
    const cred = /^Bearer\s+/i.test(authz) ? parseCredential(authz.replace(/^Bearer\s+/i, "").trim()) : parseCredential(parseCookies(req.headers.cookie)[COOKIE_NAME]);
    if (!cred) return null;
    const device = this.devices.find((d) => d.id === cred.deviceId);
    if (!device || !safeEqualHex(sha256(cred.secret), device.tokenHash)) return null;
    const now = this.now();
    if (now - device.lastSeenAt > 60_000) {
      device.lastSeenAt = now;
      try {
        this.save();
      } catch {}
    }
    return device;
  }

  remove(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    this.save();
    return true;
  }

  // No Path: the browser scopes the cookie to the directory of …/api/pair, i.e.
  // <prefix>/api. On a shared host it then reaches only
  // this service's API, whatever prefix the platform put in front of it.
  cookieFor(credential: string): string {
    return `${COOKIE_NAME}=${credential}; Max-Age=${COOKIE_MAX_AGE_S}; HttpOnly; Secure; SameSite=Strict`;
  }
  clearCookie(): string {
    return `${COOKIE_NAME}=; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
  }
}
