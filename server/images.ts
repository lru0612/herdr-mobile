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

// Only saved reply references may select a file. Automatic loads stay inside the project.
export function replyPath(cwd: string, name: string, automatic = false) {
  if (!path.isAbsolute(cwd) || !name || /[:\\\x00-\x1f]/.test(name) || name.startsWith("//")) return null;
  const file = path.resolve(cwd, name);
  if (automatic && (cwd === "/" || !file.startsWith(path.resolve(cwd) + "/"))) return null;
  if (/^\/(?:dev|sys|proc|etc|run)\//.test(file) || file.split("/").some(part => part.startsWith("."))) return null;
  return file;
}

export async function readPreviewBytes(file: string, limitMiB: number) {
  const name = path.basename(file);
  const link = new HttpError(403, "SYMLINK", `路径经过软链接，无法预览：${name}`);
  try {
    if (await fs.promises.realpath(file) !== file) throw link;
    if (!(await fs.promises.lstat(file)).isFile()) throw new HttpError(400, "NOT_A_FILE", `不是普通文件：${name}`);
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      // Recheck after open in case a parent directory changed.
      if (!stat.isFile() || await fs.promises.realpath(`/proc/self/fd/${handle.fd}`) !== file) throw link;
      if (stat.size > limitMiB * 1024 * 1024) {
        throw new HttpError(413, "PREVIEW_TOO_LARGE", `${name} 有 ${stat.size.toLocaleString("en-US")} 字节，超过 ${limitMiB} MiB 的预览上限`);
      }
      const bytes = Buffer.alloc(stat.size);
      if ((await handle.read(bytes)).bytesRead !== bytes.length) throw new HttpError(409, "FILE_CHANGED", "文件在读取时发生变化，请重试");
      return bytes;
    } finally { await handle.close(); }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw link;
    if (code === "ENOENT" || code === "ENOTDIR") throw new HttpError(404, "FILE_NOT_FOUND", `文件不存在：${name}`);
    if (code === "EACCES" || code === "EPERM") throw new HttpError(403, "FILE_DENIED", `没有读取权限：${name}`);
    throw new HttpError(500, "FILE_UNREADABLE", `读取失败：${name}（${code ?? "I/O"}）`);
  }
}

export async function readImageFile(file: string) {
  const bytes = await readPreviewBytes(file, 8);
  const magic = bytes.length >= 16 ? bytes.toString("latin1", 0, 12) : "";
  if (magic.startsWith("\x89PNG\r\n\x1a\n")) return { bytes, mimeType: "image/png" };
  if (magic.startsWith("\xff\xd8\xff")) return { bytes, mimeType: "image/jpeg" };
  if (magic.startsWith("RIFF") && magic.endsWith("WEBP")) return { bytes, mimeType: "image/webp" };
  if (/^GIF8[79]a/.test(magic)) return { bytes, mimeType: "image/gif" };
  throw new HttpError(415, "INVALID_IMAGE", `无法识别图片格式：${path.basename(file)}`);
}

export function readRaster(file: string) {
  return readImageFile(file).catch(() => null);
}

export async function markdownImage(cwd: string, text: string, offset: number) {
  const match = /^!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s()<>]+))(?:\s+"[^"\n]*")?\s*\)/.exec(text.slice(offset, offset + 4096));
  if (!match) return null;
  try {
    const name = decodeURIComponent((match[1] || match[2]).split(/[?#]/, 1)[0]);
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(name)) return null;
    const file = replyPath(cwd, name, true);
    return file && readRaster(file);
  } catch { return null; }
}

export function parsePhotos(input: unknown): Photo[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 3) throw new HttpError(400, "BAD_IMAGES", "一次最多发送 3 张图片");
  return input.map((image) => {
    if (!photoBytes(image, 420 * 1024)) throw new HttpError(400, "BAD_IMAGE", "图片格式或大小不正确，请重新选择");
    return { type: "image", mimeType: image.mimeType, data: image.data };
  });
}
