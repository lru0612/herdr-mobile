import fs from "node:fs";
import path from "node:path";
import { HttpError } from "./http.ts";

export type Photo = { type: "image"; mimeType: "image/png" | "image/jpeg"; data: string };

// Only raster formats produced by the phone canvas. Do not trust a file name or a data URL.
export function photoBytes(image: unknown, limit = 8 * 1024 * 1024): Buffer | null {
  if (!image || typeof image !== "object" || !("data" in image) || !("mimeType" in image)) return null;
  const { data, mimeType } = image;
  if (typeof data !== "string" || data.length > Math.ceil(limit / 3) * 4) return null;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length < 32 || bytes.length > limit || bytes.toString("base64") !== data) return null;
  if (mimeType === "image/png" && bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
      bytes.toString("latin1", 12, 16) === "IHDR" && bytes.toString("latin1", bytes.length - 8, bytes.length - 4) === "IEND") return bytes;
  if (mimeType === "image/jpeg" && bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return bytes;
  return null;
}

// The client supplies only a source offset. Resolve the actual inline link from the saved reply.
export async function markdownImage(cwd: string, text: string, offset: number) {
  const match = /^!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s()<>]+))(?:\s+"[^"\n]*")?\s*\)/.exec(text.slice(offset, offset + 4096));
  if (!match) return null;
  try {
    const name = decodeURIComponent((match[1] || match[2]).split(/[?#]/, 1)[0]);
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(name)) return null;
    const file = await projectFile(cwd, name);
    return file && readRaster(file);
  } catch { return null; }
}

export async function projectFile(cwd: string, name: string) {
  if (!path.isAbsolute(cwd) || /[:\\\x00-\x1f]/.test(name) || name.startsWith("//") || name.split("/").includes("..")) return null;
  const rel = path.relative(cwd, path.resolve(cwd, name));
  if (!rel || rel.split("/").some(part => part.startsWith("."))) return null;
  const root = await fs.promises.realpath(cwd).catch(() => null);
  return root && root !== "/" ? path.join(root, rel) : null;
}

// Callers must first limit the name to the specific project or conversation.
export async function readProjectBytes(file: string, limit: number) {
  try {
    if (await fs.promises.realpath(file) !== file) return null;
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > limit) return null;
      // Check the opened file too: a parent directory may have changed during the open.
      if (await fs.promises.realpath(`/proc/self/fd/${handle.fd}`) !== file) return null;
      const bytes = Buffer.alloc(stat.size);
      if ((await handle.read(bytes)).bytesRead !== bytes.length) return null;
      return bytes;
    } finally { await handle.close(); }
  } catch { return null; }
}

export async function readRaster(file: string) {
  const bytes = await readProjectBytes(file, 8 * 1024 * 1024);
  if (!bytes || bytes.length < 16) return null;
  const magic = bytes.toString("latin1", 0, 12);
  if (magic.startsWith("\x89PNG\r\n\x1a\n")) return { bytes, mimeType: "image/png" };
  if (magic.startsWith("\xff\xd8\xff")) return { bytes, mimeType: "image/jpeg" };
  if (magic.startsWith("RIFF") && magic.endsWith("WEBP")) return { bytes, mimeType: "image/webp" };
  if (/^GIF8[79]a/.test(magic)) return { bytes, mimeType: "image/gif" };
  return null;
}

export function parsePhotos(input: unknown): Photo[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 3) throw new HttpError(400, "BAD_IMAGES", "一次最多发送 3 张图片");
  return input.map((image) => {
    if (!photoBytes(image, 420 * 1024)) throw new HttpError(400, "BAD_IMAGE", "图片格式或大小不正确，请重新选择");
    return { type: "image", mimeType: image.mimeType, data: image.data };
  });
}
