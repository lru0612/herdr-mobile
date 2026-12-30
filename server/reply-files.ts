// Locate local references in committed assistant prose. Only offsets cross the API, never client-supplied paths.
import path from "node:path";
import { HttpError } from "./http.ts";
import { readImageFile, readPreviewBytes, replyPath } from "./images.ts";

const textTypes = new Set("md markdown mdx html htm txt log csv tsv json jsonl yaml yml toml xml ini css scss less js jsx ts tsx mjs cjs vue svelte py sh bash zsh sql rs go java kt rb php swift c cc cpp h hpp lua r diff patch".split(" "));
const raster = /^(png|jpe?g|webp|gif)$/;
const sensitive = /(?:^|[._-])(?:auth|credentials?|secrets?|passwords?|tokens?|private[-_]?key|id_rsa|id_ed25519)(?:[._-]|$)/i;

// Consume a whole URL or path, including excluded prefixes. Never turn the tail of an outside path into a relative one.
const reference = /!?\[[^\]\n]{0,512}\]\([ \t]*(?:<([^>\n]{1,2048})>|([^\s<>]{1,2048}?))(?:[ \t]+"[^"\n]{0,256}")?[ \t]*\)|`([^`\r\n]{1,2048})`|(?:https?:)?\/\/[^\s<>`]+|(?:^|(?<=[\s（(【\["'，：、*]))((?:file:\/\/\/|\/|\.\/)?[\p{L}\p{N}_@%+.~/-]+(?:[:#]L?\d+(?:-L?\d+)?)?)/giu;

function* references(text: string, clicked?: number) {
  let count = 0;
  for (const m of text.matchAll(reference)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? m[4]?.replace(/\.$/, "");
    const inline = m[0].startsWith("!");
    if (!raw || (inline && clicked !== m.index) || raw.length > 2048 || !raw.includes(".")) continue;
    if (m[4] && /[/\\@:?%]/.test(text[m.index + m[0].length] ?? "")) continue;
    let file: string;
    try { file = decodeURIComponent(raw.split(/[?#]/, 1)[0]); } catch { continue; }
    if (file.startsWith("file:///")) file = file.slice(7);
    file = file.replace(/:\d+(?:-\d+)?$/, "");
    if (file.length > 2048 || (m[4] && /\s/.test(file)) || (m[3] && /^(?:git|cat|ls|node|python3?|bash|cd|vim|less|open)\s/.test(file))) continue;
    const ext = path.extname(file).slice(1).toLowerCase();
    if (!raster.test(ext) && (inline || !textTypes.has(ext))) {
      if (clicked === m.index) throw new HttpError(415, "UNSUPPORTED_TYPE", `不支持预览此文件格式：${path.extname(file)}`);
      continue;
    }
    if (file.startsWith("//") || /[:\\\x00-\x1f]/.test(file) || file.split("/").some(part => (part.startsWith(".") && part !== "." && part !== "..") || sensitive.test(part))) continue;
    if (++count > 128) break;
    yield { start: m.index, end: m.index + (m[4] ? raw.length : m[0].length), file, ext };
  }
}

export function fileSpans(text: string) {
  return Array.from(references(text), ({ start, end }) => ({ start, end }));
}

export async function replyFile(cwd: string, text: string, offset: number) {
  for (const ref of references(text, offset)) {
    if (ref.start > offset) break;
    if (ref.start !== offset) continue;
    const file = replyPath(cwd, ref.file);
    if (!file) throw new HttpError(403, "PRIVATE_PATH", "此路径不允许预览");
    const name = path.basename(file);
    if (raster.test(ref.ext)) {
      const image = await readImageFile(file);
      return { name, kind: "image", content: `data:${image.mimeType};base64,${image.bytes.toString("base64")}` };
    }
    const bytes = await readPreviewBytes(file, 1);
    if (bytes.includes(0)) throw new HttpError(415, "BINARY_FILE", `这是二进制文件：${name}`);
    const kind = /^(md|markdown|mdx)$/.test(ref.ext) ? "markdown" : /^html?$/.test(ref.ext) ? "html" : "text";
    try { return { name, kind, content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
    catch { throw new HttpError(415, "INVALID_UTF8", `文件不是 UTF-8 编码：${name}`); }
  }
  return null;
}
