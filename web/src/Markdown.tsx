import { createContext, memo, useContext, useRef, useState } from "react";
import { Picture } from "./Photos";
import { OpenFile } from "./FilePreview";
import type { Block } from "./types";
import type { Element, Root } from "hast";
import { Icon } from "./icons";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github.css";

// rehype-highlight builds its highlighter each time a processor is made, and
// react-markdown makes one per render: build it once (after atrium's ui.tsx).
const highlight = rehypeHighlight({ detect: false });
const REHYPE: NonNullable<Options["rehypePlugins"]> = [() => highlight];
const REMARK: NonNullable<Options["remarkPlugins"]> = [remarkGfm];
function CodeBlock({ node: _node, children }: React.ComponentProps<"pre"> & { node?: unknown }) {
  const block = useRef<HTMLPreElement>(null);
  const [state, setState] = useState<"copy" | "check" | "manual">("copy");
  async function copy() {
    try {
      await navigator.clipboard.writeText(block.current?.textContent ?? "");
      setState("check");
    } catch {
      setState("manual");
    }
    setTimeout(() => setState("copy"), 1800);
  }
  return (
    <div className="code-block">
      <button aria-label={state === "check" ? "已复制" : "复制代码"} onClick={copy}>
        {state === "manual" ? "请长按复制" : <Icon name={state} size={15} />}
      </button>
      <pre ref={block}>{children}</pre>
    </div>
  );
}

type Files = NonNullable<Extract<Block, { type: "text" }>["files"]>;

// Preserve Markdown formatting and source positions. Never create buttons in fenced code or inside links.
function fileLinks(spans: Files, text: string) {
  return () => (tree: Root) => {
    let next = 0;
    function visit(parent: Root | Element) {
      for (let i = 0; i < parent.children.length && next < spans.length; i++) {
        const node = parent.children[i];
        const start = node.position?.start.offset, end = node.position?.end.offset;
        if (start == null || end == null) continue;
        while (spans[next]?.start < start) next++;
        const span = spans[next];
        if (!span || span.start >= end) continue;
        if (node.type === "element") {
          if (node.tagName === "pre") continue;
          if (node.tagName === "code" || node.tagName === "a") {
            if (start === span.start && end === span.end) {
              node.properties = { "data-file": start };
              node.tagName = "button";
              next++;
            }
          } else visit(node);
        } else if (node.type === "text" && text.slice(start, end) === node.value) {
          let pos = start;
          const parts: Element["children"] = [];
          while (spans[next]?.end <= end) {
            const s = spans[next++];
            parts.push({ type: "text", value: text.slice(pos, s.start) }, { type: "element", tagName: "button",
              properties: { "data-file": s.start }, children: [{ type: "text", value: text.slice(s.start, s.end) }] });
            pos = s.end;
          }
          if (!parts.length) continue;
          parts.push({ type: "text", value: text.slice(pos, end) });
          parent.children.splice(i, 1, ...parts);
          i += parts.length - 1;
        }
      }
    }
    visit(tree);
  };
}

const ImageBase = createContext<string | undefined>(undefined);

const COMPONENTS: Components = {
  img: function ReplyImage({ node, alt, src }) {
    const base = useContext(ImageBase);
    const open = useContext(OpenFile);
    const offset = node?.position?.start.offset;
    if (typeof src === "string" && /^https?:\/\//i.test(src)) return <a href={src} target="_blank" rel="noreferrer">{alt || "打开外部图片"}</a>;
    if (!base || offset == null) return <span className="dim">{alt || "图片"}</span>;
    const url = `${base}/${offset}`;
    return <Picture key={url} src={url} alt={alt} fallback={button => open(url.replace("/markdown-images/", "/files/"), button)} />;
  },
  button: function FileLink({ node, children }) {
    const open = useContext(OpenFile);
    const base = useContext(ImageBase);
    const offset = node?.properties["data-file"];
    if (!base || typeof offset !== "number") return <span>{children}</span>;
    const url = `${base.replace("/markdown-images/", "/files/")}/${offset}`;
    return <button className="file-link" title="预览文件" onClick={e => open(url, e.currentTarget)}><Icon name="document" size={14} />{children}</button>;
  },
  a: ({ href, children }) => href && /^(?:https?:|mailto:)/i.test(href) ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
  table: ({ node: _node, ...props }) => <div className="table-scroll"><table {...props} /></div>,
  pre: CodeBlock,
};

const Body = memo(function Body({ text, writing, files }: { text: string; writing?: boolean; files?: Files }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={writing ? undefined : files ? [fileLinks(files, text), ...REHYPE] : REHYPE} components={COMPONENTS}>
      {text}
    </ReactMarkdown>
  );
});

// Avoid re-highlighting an unfinished code fence on every streaming update.
export default memo(function Markdown({ text, streaming = false, imageBase, files }: { text: string; streaming?: boolean; imageBase?: string; files?: Files }) {
  const parts = streaming ? splitBlocks(text) : [text];
  return <ImageBase.Provider value={imageBase}><div className="md">{parts.map((part, i) => (
    <Body key={i} text={part} files={!streaming ? files : undefined} writing={streaming && i === parts.length - 1} />
  ))}</div></ImageBase.Provider>;
});

/** `text` cut where a block ends for good: after a blank line, outside a code fence, before an unindented non-list line. */
export function splitBlocks(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let pos = 0;
  let blank = false;
  let fence: string | null = null;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 ? text.length : nl + 1;
    const line = text.slice(pos, end);
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length)) fence = null;
    } else {
      if (blank && pos > start && /^\S/.test(line) && !/^([-*+]|\d{1,9}[.)])(\s|$)/.test(line)) {
        parts.push(text.slice(start, pos));
        start = pos;
      }
      if (marker) fence = marker;
    }
    blank = !fence && !line.trim();
    pos = end;
  }
  parts.push(text.slice(start));
  return parts;
}
