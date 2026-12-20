import { createContext, memo, useContext, useRef, useState } from "react";
import { Picture } from "./Photos";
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

const ImageBase = createContext<string | undefined>(undefined);

const COMPONENTS: Components = {
  img: function ReplyImage({ node, alt, src }) {
    const base = useContext(ImageBase);
    const offset = node?.position?.start.offset;
    if (typeof src === "string" && /^https?:\/\//i.test(src)) return <a href={src} target="_blank" rel="noreferrer">{alt || "打开外部图片"}</a>;
    if (!base || offset == null) return <span className="dim">{alt || "图片"}</span>;
    const url = `${base}/${offset}`;
    return <Picture key={url} src={url} alt={alt} />;
  },
  a: ({ node: _n, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
  table: ({ node: _node, ...props }) => <div className="table-scroll"><table {...props} /></div>,
  pre: CodeBlock,
};

const Body = memo(function Body({ text, writing }: { text: string; writing?: boolean }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={writing ? undefined : REHYPE} components={COMPONENTS}>
      {text}
    </ReactMarkdown>
  );
});

// Avoid re-highlighting an unfinished code fence on every streaming update.
export default memo(function Markdown({ text, streaming = false, imageBase }: { text: string; streaming?: boolean; imageBase?: string }) {
  const parts = streaming ? splitBlocks(text) : [text];
  return <ImageBase.Provider value={imageBase}><div className="md">{parts.map((part, i) => (
    <Body key={i} text={part} writing={streaming && i === parts.length - 1} />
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
