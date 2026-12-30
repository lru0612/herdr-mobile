import { memo, useRef, useState } from "react";
import { Icon } from "./icons";

export type Photo = { mimeType: string; data: string };
export const MAX_PHOTOS = 3;
// Leave room for base64, the caption and JSON within nginx's 2 MiB request limit.
const MAX_BYTES = 420 * 1024;

function encode(canvas: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => {
    if (blob) resolve(blob);
    else reject(new Error("图片处理失败，请换一张图片"));
  }, type, quality));
}

// Decode with Safari's native photo support (orientation and HEIC included where available).
// Redrawing also leaves EXIF and location metadata out of the payload.
export async function preparePhoto(file: File): Promise<Photo> {
  if (file.size > 32 * 1024 * 1024) throw new Error("单张原图不能超过 32 MB");
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") throw new Error("请选择照片或截图");
  const source = new Image();
  const url = URL.createObjectURL(file);
  const canvas = document.createElement("canvas");
  try {
    source.src = url;
    await source.decode().catch(() => { throw new Error("无法读取这张图片，请换用 JPEG 或 PNG"); });
    const { naturalWidth: w, naturalHeight: h } = source;
    if (!w || !h) throw new Error("无法读取图片尺寸");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法处理图片，请关闭其他页面后重试");
    for (const side of [2048, 1600, 1280, 960, 720]) {
      const scale = Math.min(1, side / Math.max(w, h));
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      let blob = side === 2048 && file.type === "image/png" ? await encode(canvas, "image/png") : null;
      if (!blob || blob.size > MAX_BYTES) blob = await encode(canvas, "image/jpeg", side >= 1600 ? 0.88 : 0.8);
      if (blob.size > MAX_BYTES) continue;
      const reader = new FileReader();
      return await new Promise<Photo>((resolve, reject) => {
        reader.onload = () => resolve({ mimeType: blob.type, data: String(reader.result).split(",")[1] });
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
      });
    }
    throw new Error("压缩后图片仍然过大，请裁剪后重试");
  } finally {
    canvas.width = canvas.height = 0;
    source.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

export const Picture = memo(function Picture({ src, number, alt, fallback }: { src: string; number?: number; alt?: string; fallback?: (button: HTMLElement) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const label = alt || (number ? `图片 ${number}` : "图片");
  return <>
    <button className="picture" aria-label={failed && !fallback ? `重新加载${label}` : `查看${label}`} onClick={(e) => {
      if (failed) return fallback ? fallback(e.currentTarget) : setFailed(false);
      setOpen(true);
      dialog.current!.showModal();
    }}>
      {failed ? (fallback ? `${label} · 点击预览` : "图片不可用，重试") : <img src={src} alt={label} loading="lazy" decoding="async" onError={() => setFailed(true)} />}
    </button>
    <dialog ref={dialog} className="photo-view" aria-label={label} onClick={() => dialog.current?.close()} onClose={() => setOpen(false)}>
      {open && <img src={src} alt={label} />}
      <button className="icon-btn" aria-label="关闭图片"><Icon name="close" size={24} /></button>
    </dialog>
  </>;
});
