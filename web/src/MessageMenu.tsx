import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./icons";

export type MenuAction = {
  key: "rewind" | "fork";
  label: string;
  hint: string;
  confirm?: { title: string; text: string; ok: string };
};

/** A small bubble next to a message: choose an action, confirm it in place, watch it run. */
export function MessageMenu({ anchor, side, note, actions, busy, onRun, onClose }: {
  anchor: HTMLElement; side: "start" | "end"; note: string; actions: MenuAction[]; busy: string | null;
  onRun: (key: MenuAction["key"]) => void; onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [asking, setAsking] = useState<MenuAction | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; arrow: number; below: boolean } | null>(null);

  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const b = box.current!.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = window.visualViewport?.height ?? innerHeight;
      const left = Math.min(Math.max(10, side === "end" ? a.right - b.width : a.left - 4), width - b.width - 10);
      const below = a.bottom + b.height + 18 < height || a.top - b.height - 18 < 0;
      setPos({ left, below, top: below ? a.bottom + 8 : a.top - b.height - 8, arrow: Math.min(Math.max(a.left + a.width / 2 - left, 20), b.width - 20) });
    };
    place();
    addEventListener("resize", place);
    return () => removeEventListener("resize", place);
  }, [anchor, side, asking, busy]);

  useEffect(() => {
    box.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [asking, busy]);
  useEffect(() => () => anchor.focus({ preventScroll: true }), [anchor]);

  const close = () => { if (!busy) onClose(); };
  // Listen on the window: with every action disabled, focus stays on the message.
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [busy, onClose]);
  return (
    <>
      {/* Close on click, not pointerdown, so the tap does not land on the message below. */}
      <div className="menu-scrim" onClick={close} />
      <div ref={box} role="dialog" aria-label="消息操作" className={`msg-menu ${pos?.below === false ? "above" : "below"}`}
        style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? undefined : "hidden", ["--arrow" as string]: `${pos?.arrow ?? 20}px` }}>
        {busy ? <div className="msg-menu-busy" role="status"><span className="spin" />{busy}</div>
          : asking?.confirm ? <div className="msg-menu-ask">
            <b>{asking.confirm.title}</b>
            <p>{asking.confirm.text}</p>
            <div className="msg-menu-buttons">
              <button className="btn" onClick={() => setAsking(null)}>取消</button>
              <button className={`btn ${asking.key === "rewind" ? "danger" : "primary"}`} onClick={() => onRun(asking.key)}>{asking.confirm.ok}</button>
            </div>
          </div>
          : <>
            {note && <p className="msg-menu-note">{note}</p>}
            {actions.map((a) => (
              <button key={a.key} className="msg-menu-item" disabled={Boolean(note)} onClick={() => a.confirm ? setAsking(a) : onRun(a.key)}>
                <Icon name={a.key} size={19} />
                <span><b>{a.label}</b><small>{a.hint}</small></span>
              </button>
            ))}
          </>}
      </div>
    </>
  );
}
