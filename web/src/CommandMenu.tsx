import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { api } from "./api";
import { isAgySession } from "./navigation";

type Command = { name: string; description: string };
const model = { name: "model", description: "切换模型" };
const builtins = [
  { name: "compact", description: "压缩上下文，可附保留重点" }, model,
  { name: "thinking", description: "查看或设置思考档位" },
  { name: "session", description: "查看模型与上下文用量" },
  { name: "name", description: "查看或修改会话名称" },
  { name: "reload", description: "重载 pi 扩展和配置" },
];

// Keep focus and the phone keyboard in the editor. Picking a command never sends it.
export function useCommandMenu(sid: string | null, text: string, setText: (value: string) => void) {
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const [visible, setVisible] = useState(false);
  const [index, setIndex] = useState(0);
  const [extra, setExtra] = useState<Command[]>([]);
  const [hint, setHint] = useState("");
  const active = !!sid && visible && /^\/[\w:-]*$/.test(text);
  const agy = !!sid && isAgySession(sid);
  useEffect(() => {
    if (!active || agy) return;
    const ac = new AbortController();
    setExtra([]);
    setHint("");
    api<{ supported: boolean; commands: Command[] }>(`/api/sessions/${encodeURIComponent(sid!)}/commands`, { signal: ac.signal }).then(data => {
      if (ac.signal.aborted) return;
      if (!data.supported) setHint("旧版连接：请先在空闲的 pi 中执行 /reload");
      else setExtra(data.commands);
    }, () => { if (!ac.signal.aborted) setHint("未能加载扩展命令"); });
    return () => ac.abort();
  }, [active, sid, agy]);
  const items = active ? (agy ? [model] : [...builtins, ...extra]).filter(c => c.name.toLowerCase().startsWith(text.slice(1).toLowerCase())) : [];
  const current = Math.min(index, items.length - 1);
  const open = current >= 0;
  useEffect(() => {
    if (open) document.getElementById(`${id}-${current}`)?.scrollIntoView({ block: "nearest" });
  }, [id, current, open]);
  function pick(command: Command) {
    setText(`/${command.name} `);
    setVisible(false);
    input.current?.focus({ preventScroll: true });
  }
  function keydown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.key === "Escape") setVisible(false);
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") setIndex((current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
    else if (e.key === "Tab" || e.key === "Enter") pick(items[current]);
    else return;
    e.preventDefault();
  }
  return {
    input,
    editor: {
      ref: input, onFocus: () => setVisible(true), onBlur: () => setVisible(false),
      onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => { setText(e.target.value); setIndex(0); setVisible(true); },
      "aria-autocomplete": "list" as const, "aria-controls": open ? id : undefined,
      "aria-activedescendant": open ? `${id}-${current}` : undefined,
    },
    keydown,
    menu: open && <div className="command-menu" onMouseDown={e => e.preventDefault()}>
      {!agy && hint && <div className="dim">{hint}</div>}
      <div role="listbox" aria-label="可用命令" id={id}>
        {items.map((c, i) => <button key={c.name} id={`${id}-${i}`} role="option" aria-selected={current === i} tabIndex={-1}
          onClick={() => pick(c)}><code>/{c.name}</code><span>{c.description}</span></button>)}
      </div>
    </div>,
  };
}
