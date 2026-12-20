import { memo, useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Entry } from "./types";

export type Turn = { id: string; ts: string; text: string };

const TurnItem = memo(function TurnItem({ turn, number, active, list, onPick }: {
  turn: Turn; number: number; active: boolean; list: boolean; onPick: (id: string) => void;
}) {
  return (
    <button className="turn-item" aria-current={active || undefined} tabIndex={list ? 0 : -1} onClick={() => onPick(turn.id)}>
      <span className="turn-no">{String(number).padStart(2, "0")}</span>
      <span className="turn-text">{turn.text || "（图片）"}</span>
    </button>
  );
});

/** Reuse the prompt nodes across scroll frames, but read live offsets as content resizes. */
export function useCurrentTurn(chat: RefObject<HTMLDivElement | null>, entries: Entry[]) {
  const [current, setCurrent] = useState<string | null>(null);
  useLayoutEffect(() => {
    const el = chat.current!;
    const prompts = el.querySelectorAll<HTMLElement>(".msg.user[data-entry]");
    let frame = 0;
    const read = () => {
      frame = 0;
      const top = el.scrollTop + Math.min(120, el.clientHeight / 5);
      const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 10;
      let lo = 0, hi = prompts.length;
      if (bottom && prompts.length && prompts[0].offsetTop <= top) lo = hi;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (prompts[mid].offsetTop <= top) lo = mid + 1;
        else hi = mid;
      }
      setCurrent(prompts[lo - 1]?.dataset.entry ?? null);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(read); };
    schedule();
    el.addEventListener("scroll", schedule);
    return () => { cancelAnimationFrame(frame); el.removeEventListener("scroll", schedule); };
  }, [chat, entries]);
  return [current, setCurrent] as const;
}

/** One dash per prompt along the left edge. Drag to scrub through the conversation, tap for the list. */
export const TurnRail = memo(function TurnRail({ turns, current, onPreview, onJump }: {
  turns: Turn[]; current: string | null; onPreview: (id: string) => void; onJump: (id: string, smooth: boolean) => void;
}) {
  const strip = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"closed" | "scrub" | "list">("closed");
  const [hover, setHover] = useState(0);
  const hot = useRef(0);
  const gesture = useRef<{ y: number; moved: boolean } | null>(null);
  const keyboard = useRef(false);
  const n = turns.length;
  const now = turns.findIndex((t) => t.id === current);
  const point = (i: number) => {
    hot.current = i;
    setHover(i);
  };
  const at = (y: number) => {
    const r = strip.current!.getBoundingClientRect();
    return Math.min(n - 1, Math.max(0, Math.round(((y - r.top) / r.height) * (n - 1))));
  };
  const open = () => {
    point(now < 0 ? n - 1 : now);
    setMode("list");
  };
  const jump = useRef(onJump);
  jump.current = onJump;
  const pick = useCallback((id: string) => {
    setMode("closed");
    jump.current(id, true);
  }, []);

  // Keep the row under the finger in the middle of the list.
  useLayoutEffect(() => {
    const box = panel.current;
    const row = box?.children[hover] as HTMLElement | undefined;
    if (box && row) box.scrollTop = row.offsetTop - (box.clientHeight - row.offsetHeight) / 2;
    // Move focus only for keyboard use; a finger needs no focus ring.
    if (mode === "list" && keyboard.current) row?.focus({ preventScroll: true });
  }, [hover, mode]);

  if (n < 2) return null;
  return (
    <>
      <button ref={strip} className={`turn-rail ${mode}`} style={{ ["--n" as string]: n }}
        aria-label={`对话概览，共 ${n} 轮提问`} aria-haspopup="dialog" aria-expanded={mode === "list"}
        onPointerDown={(e) => {
          if (!e.isPrimary) return;
          e.preventDefault();
          strip.current!.setPointerCapture(e.pointerId);
          gesture.current = { y: e.clientY, moved: false };
          point(at(e.clientY));
          setMode("scrub");
        }}
        onPointerMove={(e) => {
          const g = gesture.current;
          if (!g) return;
          g.moved ||= Math.abs(e.clientY - g.y) > 6;
          const i = at(e.clientY);
          if (i === hot.current || !g.moved) return;
          point(i);
          onPreview(turns[i].id);
        }}
        onPointerUp={() => {
          const g = gesture.current;
          gesture.current = null;
          if (!g) return;
          // A tap opens the list on the click that follows, so the click cannot close it again.
          if (g.moved) pick(turns[hot.current].id);
          else setMode("closed");
        }}
        onPointerCancel={() => {
          gesture.current = null;
          setMode("closed");
        }}
        onClick={(e) => {
          keyboard.current = e.detail === 0;
          open();
        }}>
        {turns.map((t, i) => (
          <i key={t.id} style={{ top: `${(i / (n - 1)) * 100}%` }} className={mode !== "closed" && i === hover ? "hot" : i === now ? "on" : undefined} />
        ))}
      </button>
      {mode !== "closed" && <>
        {mode === "list" && <div className="menu-scrim" onClick={() => setMode("closed")} />}
        <div ref={panel} className={`turn-panel ${mode}`} role={mode === "list" ? "dialog" : undefined} aria-label="提问列表"
          onKeyDown={(e) => {
            if (e.key === "Escape") setMode("closed");
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              point(Math.min(n - 1, Math.max(0, hover + (e.key === "ArrowDown" ? 1 : -1))));
            }
          }}>
          {turns.map((t, i) => <TurnItem key={t.id} turn={t} number={i + 1} active={i === hover} list={mode === "list"} onPick={pick} />)}
        </div>
      </>}
    </>
  );
});
