// Read the same core and project source as the server. Never print names, paths or raw RPC replies.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HC_BIN, STATE_DIR } from "../server/config.ts";
import { ORG_DOC } from "../server/org-store.ts";

let step = "hc connect (check HERDR_MOBILE_HC)";
function check() {
  const folder = process.argv[2];
  const calls = [["hello", { generation: 1 }], ["doc.get", { name: "herdr-app" }], ["doc.get", { name: ORG_DOC }]];
  const input = calls.map(([method, params], i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method, params }) + "\n").join("");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HC_")));
  const raw = execFileSync(HC_BIN, ["connect"], { input, env, encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024, stdio: "pipe" });
  step = "hc protocol (expected generation 1)";
  const replies = new Map(raw.trim().split("\n").map((line) => {
    const { id, result } = JSON.parse(line);
    return [id, result];
  }));
  const hello = replies.get(1);
  const required = ["terminal.run", "terminal.list", "terminal.get", "terminal.read", "terminal.attach", "terminal.send",
    "terminal.keys", "terminal.interrupt", "terminal.label", "doc.get", "doc.set", "events.subscribe"];
  if (hello?.generation !== 1 || !required.every((m) => hello.methods?.includes(m))) throw new Error();
  console.log(`herdr-core ${hello.version} · generation 1 · required methods OK`);
  step = "doc.get (check the core and HERDR_MOBILE_ORG_DOC)";
  const layout = replies.get(2), doc = replies.get(3);
  if (!layout || !doc) throw new Error();
  step = "project data (check the core documents or org.json)";
  const spaces = layout.value?.spaces ?? [];
  const file = path.join(STATE_DIR, "org.json");
  const fallback = !doc.value && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  const projects = (doc.value ?? fallback)?.projects ?? [];
  if (!Array.isArray(spaces) || !Array.isArray(projects)) throw new Error();
  const source = doc.value ? "core document" : fallback ? "org.json" : "none";
  console.log(`spaces=${spaces.length} projects=${projects.length} source=${source}`);
  if (!folder) return;
  step = "project directory";
  const real = fs.realpathSync(folder);
  if (!fs.statSync(real).isDirectory()) throw new Error();
  const project = projects.some((p) => typeof p.key === "string" && p.path === real);
  const space = spaces.some((s) => s.folder === real);
  console.log(`project=${project} space=${space}`);
  if (!project || !space) process.exitCode = 2;
}

try { check(); } catch {
  console.error(`Check failed: ${step}. See docs/herdr-setup.md.`);
  process.exitCode = 1;
}
