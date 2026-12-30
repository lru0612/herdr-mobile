import { useEffect, useRef, useState, type ReactNode } from "react";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api } from "./api";
import { useStore } from "./store";
import { STATUS_TEXT, StatusDot, go, sessionHref } from "./ui";
import { useCommandMenu } from "./CommandMenu";
import { chatId } from "./navigation";
import { Icon } from "./icons";

const KEYS: Array<[ReactNode, string, string?]> = [
  ["Esc", "esc"],
  ["Tab", "tab"],
  [<Icon name="backspace" size={20} />, "backspace", "退格：删除光标左侧字符"],
  ["Del", "delete", "Del：删除光标右侧字符"],
  ["↑", "up"],
  ["↓", "down"],
  ["←", "left"],
  ["→", "right"],
  ["Enter", "enter"],
  ["^C", "ctrl+c"],
];

function b64(data: string): Uint8Array {
  const s = atob(data);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export default function TerminalView({ address: target }: { address: string | null }) {
  const shell = target === null;
  const [address, setAddress] = useState(target ?? "");
  const box = useRef<HTMLDivElement>(null);
  const [sending, setSending] = useState(false);
  const info = useStore((s) => s.byAddress.get(address) ?? null);
  const sid = chatId(info);
  const [size, setSize] = useState<{ cols: number; rows: number } | null>(null);
  const [state, setState] = useState<"connecting" | "live" | "ended" | "error">("connecting");
  const [text, setText] = useState("");
  const slash = useCommandMenu(sid, text, setText);
  const [err, setErr] = useState<string | null>(null);

  async function openShell() {
    setState("connecting");
    setErr(null);
    setAddress("");
    setSize(null);
    try {
      const result = await api<{ address: string }>("/api/terminals/shell", { body: {} });
      setAddress(result.address);
    } catch (e) {
      setErr((e as Error).message);
      setState("error");
    }
  }

  useEffect(() => { if (shell) void openShell(); }, [shell]);
  useEffect(() => {
    if (!address) return;
    const term = new Terminal({
      disableStdin: true, convertEol: false, scrollback: 2000, fontSize: 11,
      fontFamily: '"JetBrains Mono", ui-monospace, Menlo, monospace', minimumContrastRatio: 4.5,
      theme: { background: "#24231d", foreground: "#f3ecd6", cursor: "#b98a4e", selectionBackground: "#658bc877" },
    });
    term.open(box.current!);
    const es = new EventSource(`api/terminals/${encodeURIComponent(address)}/stream`);
    const fit = (cols: number, rows: number) => {
      const width = (box.current?.clientWidth ?? 360) - 8;
      // fit the remote width on screen; below 7px scroll sideways instead
      const fontSize = Math.max(7, Math.min(14, Math.floor((width / cols / 0.6) * 10) / 10));
      term.options.fontSize = fontSize;
      term.resize(cols, rows);
    };
    const wrap = box.current!.parentElement!;
    // A new shell starts at the top, unlike the agent TUIs with a bottom prompt.
    const followCursor = () => {
      if (!box.current) return;
      const row = (box.current.clientHeight - 8) / term.rows;
      const y = 4 + term.buffer.active.cursorY * row;
      if (y < wrap.scrollTop || y + row > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = y + row - wrap.clientHeight;
    };
    const observer = new ResizeObserver(() => {
      fit(term.cols, term.rows);
      if (shell) followCursor();
    });
    observer.observe(wrap);
    es.addEventListener("info", (e) => {
      const d = JSON.parse((e as MessageEvent).data);
      setSize({ cols: d.cols, rows: d.rows });
      term.reset();
      fit(d.cols, d.rows);
      setState("live");
      if (!shell) requestAnimationFrame(() => { wrap.scrollTop = wrap.scrollHeight; });
    });
    es.addEventListener("data", (e) => term.write(b64(JSON.parse((e as MessageEvent).data)), shell ? followCursor : undefined));
    es.addEventListener("end", (e) => {
      setState("ended");
      const reason = JSON.parse((e as MessageEvent).data)?.reason ?? null;
      setErr(shell && reason === `[${address} finished: exited]` ? null : reason);
      es.close();
    });
    es.onerror = () => setState((s) => (s === "ended" ? s : "connecting"));
    return () => {
      observer.disconnect();
      es.close();
      term.dispose();
    };
  }, [address, shell]);

  async function keys(k: string[]) {
    setErr(null);
    try {
      await api(`/api/terminals/${encodeURIComponent(address)}/keys`, { body: { keys: k } });
    } catch (e: any) {
      setErr(String(e.message ?? e));
    }
  }
  async function send() {
    if (!text || sending) return;
    setSending(true);
    setErr(null);
    try {
      await api(`/api/terminals/${encodeURIComponent(address)}/send`, { body: { text } });
      setText((current) => current === text ? "" : current);
    } catch (e: any) {
      setErr(String(e.message ?? e));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="page term-page">
      <header className="bar">
        <button className="icon-btn" aria-label="返回" onClick={() => (history.length > 1 ? history.back() : go(shell ? "#/" : "#/spaces"))}>
          <Icon name="chevron" className="back" size={21} />
        </button>
        <div className="bar-title">
          <div className="t">{shell ? "服务器终端" : info?.title || address}</div>
          <div className="s">
            <StatusDot status={info?.status} running={Boolean(info)} /> {info?.status ? STATUS_TEXT[info.status] : (info?.app ?? (shell ? "Shell" : "终端"))}{address && ` · ${address}`}
            {size && <span className="dim"> · {size.cols}×{size.rows}</span>}
            {state !== "live" && <span className="dim"> · {state === "ended" ? "已结束" : state === "error" ? "连接失败" : "连接中…"}</span>}
          </div>
        </div>
        {shell && (state === "ended" || state === "error") && <button className="btn" onClick={openShell}>重新打开</button>}
        {sid && (
          <a className="icon-btn" href={sessionHref(sid)} title="聊天视图">
            <Icon name="chat" size={20} />
          </a>
        )}
      </header>
      <div className="term-wrap">
        <div ref={box} className={info?.pi ? "term term-pi" : "term"} />
      </div>
      {err && <div className="error-box small">{err}</div>}
      <div className="keys">
        {KEYS.map(([label, k, description]) => (
          <button key={k} className="btn key" aria-label={description} title={description} disabled={state !== "live"} onClick={() => keys([k])}>
            {label}
          </button>
        ))}
      </div>
      <div className="compose-row">
        {slash.menu}
        <textarea {...slash.editor} onKeyDown={slash.keydown} rows={1} value={text} aria-label="终端输入" placeholder={shell ? "输入命令，发送时自动回车" : "输入文字，发送时自动回车"} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        <button className="btn primary" disabled={!text || sending || state !== "live"} onClick={send}>
          {sending ? "发送中" : "发送"}
        </button>
      </div>
    </div>
  );
}
