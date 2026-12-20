import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const home = os.homedir();
export const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
export const STATE_DIR = process.env.HERDR_MOBILE_STATE_DIR || path.join(AGENT_DIR, "herdr-mobile");
export const SESSIONS_DIR = path.join(AGENT_DIR, "sessions");
export const BRIDGE_SOCK = process.env.HERDR_MOBILE_SOCK || path.join(STATE_DIR, "bridge.sock");
const localHc = path.join(home, ".local", "bin", "hc");
export const HC_BIN = process.env.HERDR_MOBILE_HC || (existsSync(localHc) ? localHc : "hc");
export const HOST = process.env.HERDR_MOBILE_HOST || "127.0.0.1";
export const PORT = Number(process.env.HERDR_MOBILE_PORT || 8787);
/** Host names the forwarding link presents (comma separated), besides loopback. */
export const PUBLIC_HOSTS = (process.env.HERDR_MOBILE_PUBLIC_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
/** Optional peer address allowlist for a trusted proxy. */
export const ALLOWED_IPS = (process.env.HERDR_MOBILE_ALLOWED_IPS || "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);
