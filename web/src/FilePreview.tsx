import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./icons";

export const OpenFile = createContext<(url: string, trigger: HTMLElement) => void>(() => {});

type FileData = { name: string; kind: "markdown" | "html" | "image" | "text"; content: string };

// Parse inertly. No links, redirects, external resources or active documents in the sandbox.
function staticPage(html: string) {
  const template = document.createElement("template");
  template.innerHTML = html;
  template.content.querySelectorAll("script, iframe, frame, object, embed, link, base, meta, form, svg, math, template").forEach(el => el.remove());
  template.content.querySelectorAll("[href]").forEach(el => el.removeAttribute("href"));
  template.content.querySelectorAll("img").forEach(img => {
    if (!/^data:image\/(png|jpeg|webp|gif);base64,/i.test(img.getAttribute("src") ?? "")) img.replaceWith(img.alt);
  });
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><style>body{overflow-wrap:anywhere}img{max-width:100%}</style>${template.innerHTML}`;
}

export function FilePreview({ url, desktop, render, close }: {
  url: string; desktop: boolean; render: typeof import("./Markdown").default; close: () => void;
}) {
  const [file, setFile] = useState<FileData>();
  const [error, setError] = useState("");
  const [source, setSource] = useState(false);
  const [full, setFull] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const Markdown = render;
  const html = useMemo(() => file?.kind === "html" ? staticPage(file.content) : "", [file]);
  const modal = !desktop || full;
  useLayoutEffect(() => {
    const node = dialog.current!;
    if (modal) node.showModal(); else node.show();
    return () => node.close();
  }, [modal]);
  useEffect(() => {
    const controller = new AbortController();
    api<FileData>(url, { signal: controller.signal }).then(setFile, e => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [url]);
  useEffect(() => {
    if (modal) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog:modal")) close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [modal, close]);
  return <dialog ref={dialog} className="file-preview" aria-label="文件预览" onCancel={e => { e.preventDefault(); close(); }}>
    <header>
      <Icon name="document" />
      <strong title={file?.name}>{file?.name || "文件预览"}</strong>
      {(file?.kind === "html" || file?.kind === "markdown") &&
        <button className="btn" aria-pressed={source} onClick={() => setSource(!source)}>{source ? "预览" : "源码"}</button>}
      {desktop && <button className="icon-btn" aria-label={full ? "退出全屏" : "全屏预览"} onClick={() => setFull(!full)}>
        <Icon name={full ? "collapse" : "expand"} /></button>}
      <button className="icon-btn" aria-label="关闭预览" onClick={close}><Icon name="close" /></button>
    </header>
    {error ? <div className="error-box" role="alert">{error}</div> : !file ? <div className="loading" role="status"><span className="spin" />读取文件…</div> :
      !source && file.kind === "html" ? <iframe title={file.name} sandbox="" referrerPolicy="no-referrer" srcDoc={html} /> :
      <div className="scroll file-body" key={String(source)}>
        {file.kind === "image" ? <img alt={file.name} src={file.content} /> : !source && file.kind === "markdown" ?
          <Markdown text={file.content} /> : <pre>{file.content}</pre>}
      </div>}
  </dialog>;
}
