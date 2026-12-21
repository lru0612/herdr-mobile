// AGY's catalog is tab-separated. Its interactive footer uses "Name · high"
// for the same model that the catalog and /model report as "Name (High)".
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { agyEditor } from "./agy.ts";
import { HttpError } from "./http.ts";

export type AgyModel = { provider: "AGY"; id: string; name: string };
const run = promisify(execFile);
const local = path.join(os.homedir(), ".local", "bin", "agy");

export function parseAgyModels(stdout: string) {
  const models = new Map<string, AgyModel>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,126})\t([^\x00-\x1f\x7f]{1,150})$/.exec(line);
    if (!match) continue;
    const [, id, name] = match;
    // Some providers repeat built-in IDs as bare aliases after the descriptive rows.
    if (!models.has(id) || models.get(id)?.name === id) models.set(id, { provider: "AGY", id, name: name.trim() || id });
  }
  return [...models.values()];
}

export async function listAgyModels() {
  const bin = process.env.HERDR_MOBILE_AGY_BIN || (existsSync(local) ? local : "agy");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HC_")));
  try {
    const { stdout } = await run(bin, ["models"], { cwd: os.homedir(), env, timeout: 10000, maxBuffer: 256 * 1024 });
    const models = parseAgyModels(stdout);
    if (models.length) return models;
  } catch { /* Never surface CLI configuration, stderr or credentials. */ }
  throw new HttpError(502, "AGY_CATALOG", "请确认手机服务所在账号能运行 agy models 并已登录");
}

const normalized = (s: string) => s.trim().toLowerCase().replace(/ · (low|medium|high|xhigh|max)$/, " ($1)");
const labels = (m: AgyModel) => [normalized(m.name), normalized(m.id)];
const rule = /^─{20,}$/;

// Require the normal empty prompt, not another slash menu that also leaves a '>' on screen.
export function modelPrompt(screen: string) {
  const editor = agyEditor(screen);
  const lines = screen.trimEnd().split("\n").map((l) => l.trimEnd());
  const footer = /^\? for shortcuts\s{2,}(?:(plan|accept-edits) · )?(.+)$/.exec(lines.at(-1) ?? "");
  if (!footer) return null;
  // The mode placeholder is visible only before typing. Real drafts also hide the shortcuts hint.
  const hint = footer[1] === "plan" ? "Plan mode: research & plan only (shift+tab to cycle)" :
    footer[1] === "accept-edits" ? "Accept-edits mode: file edits auto-approved (shift+tab to cycle)" : "";
  if (editor !== "" && editor !== hint) return null;
  let end = lines.length - 2;
  // Background tasks add their own status strip below the prompt.
  if (rule.test(lines[end]) && /^\s*● \[\d\d:\d\d:\d\d\] /.test(lines[end - 1])) end -= 2;
  if (!rule.test(lines[end]) || lines[end - 1] !== (editor ? `> ${editor}` : ">") || !rule.test(lines[end - 2])) return null;
  return { label: normalized(footer[2]), above: lines.slice(0, end - 2).filter(Boolean).slice(-2) };
}

/** A second client's offer to /fork a conversation another CLI holds, right above its empty prompt. */
export function forkOffer(screen: string) {
  const [warning, offer] = modelPrompt(screen)?.above.map((l) => l.trim()) ?? [];
  return warning === "⚠ Conversation already open" &&
    /^⎿\s+When you opened this conversation it was already open in another CLI instance on this machine\. Sending messages from both may cause conflicts\. Use \/fork to continue here separately\.$/.test(offer ?? "");
}

export function currentAgyModel(models: AgyModel[], label: string) {
  const found = models.filter((m) => labels(m).includes(label));
  return found.length === 1 ? found[0] : null;
}

// A partial ID can select a different effort or context window. Check both the draft and highlighted row.
export function modelCompletion(screen: string, model: AgyModel) {
  const cmd = `/model ${model.id}`;
  if (agyEditor(screen) !== cmd) return null;
  const lines = screen.trimEnd().split("\n").map((l) => l.trimEnd());
  const at = lines.lastIndexOf(`> ${cmd}`);
  if (at < 1 || !rule.test(lines[at - 1]) || !rule.test(lines[at + 1]) ||
      lines.at(-2)?.trim() !== "↑/↓ Navigate · enter Select · tab Complete") return null;
  const items = lines.slice(at + 2, -2).filter(Boolean);
  if (items.length > 8 || items.some((l) => !/^(?:> |  )/.test(l))) return null;
  const cursor = items.findIndex((l) => l.startsWith("> "));
  const matches = items.map((l) => {
    const row = l.slice(2).trim();
    return row === model.id || [model.name, model.id].some((name) =>
      row.startsWith(name + " ") && row.slice(name.length).trim() === model.id);
  });
  const target = matches.indexOf(true);
  if (cursor < 0 || target < 0 || items.filter((l) => l.startsWith("> ")).length !== 1) return null;
  const offset = matches[cursor] ? 0 : target - cursor;
  return { offset, items };
}

export function modelConfirmed(screen: string, model: AgyModel) {
  const prompt = modelPrompt(screen);
  if (!prompt || !labels(model).includes(prompt.label) || prompt.above[0] !== "> /model") return false;
  const ack = /^\s*⎿\s+Model (?:already )?set to (.+)$/.exec(prompt.above[1] ?? "");
  return !!ack && labels(model).includes(normalized(ack[1]));
}
