import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentIcon, Icon } from "./icons";
import { agentGroups, chatId, panelPercent } from "./navigation";
import { acknowledge, useStore } from "./store";
import { ago, sessionHref, StatusDot, terminalHref, useLocal } from "./ui";
import type { Status } from "./types";

const labels: Record<Status, string> = { blocked: "待处理", error: "出错", working: "运行", done: "完成", idle: "空闲" };

const wideScreen = matchMedia("(min-width: 840px) and (max-width: 1023px)");

function ResizeHandle({ count }: { count: number }) {
  const [wide, setWide] = useState(wideScreen.matches);
  const [height, saveHeight] = useLocal("agents.height", 32);
  const [width, saveWidth] = useLocal("agents.width", 38);
  const min = wide ? 27 : 15;
  const max = wide ? 65 : 88;
  const clamp = (value: number) => Math.max(min, Math.min(max, value));
  const size = clamp(wide ? width : height);
  const save = wide ? saveWidth : saveHeight;
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; origin: number; pixels: number; available: number; panel: HTMLElement; value: number } | null>(null);

  useLayoutEffect(() => {
    const panel = handle.current!.closest("aside")!;
    panel.style.flexBasis = `${size}%`;
  }, [wide, size]);

  useLayoutEffect(() => {
    const change = () => {
      drag.current = null;
      setWide(wideScreen.matches);
    };
    change();
    wideScreen.addEventListener("change", change);
    return () => wideScreen.removeEventListener("change", change);
  }, []);

  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    const delta = (wide ? e.clientX : e.clientY) - d.origin;
    if (delta === 0 && d.value === size) return;
    d.value = panelPercent(d.pixels, delta, d.available, min, max);
    // Only resize the panel during a drag. Commit to React and storage on release.
    d.panel.style.flexBasis = `${d.value}%`;
  };
  const finish = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    if (e.type === "pointerup") move(e);
    drag.current = null;
    if (d.value !== size) save(d.value);
  };
  return (
    <div ref={handle} className="head-main" role="separator" tabIndex={0}
      aria-label={wide ? "调整 Agents 宽度" : "调整 Agents 高度"} aria-orientation={wide ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(size)} aria-valuemin={min} aria-valuemax={max}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0 || drag.current) return;
        const panel = e.currentTarget.closest("aside")!;
        const axis = wide ? "width" : "height";
        const pixels = panel.getBoundingClientRect()[axis];
        const available = panel.parentElement!.getBoundingClientRect()[axis];
        if (!available) return;
        drag.current = { id: e.pointerId, origin: wide ? e.clientX : e.clientY, pixels, available, panel, value: size };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onKeyDown={(e) => {
        if (e.key === (wide ? "ArrowLeft" : "ArrowUp")) save(clamp(size + 2));
        else if (e.key === (wide ? "ArrowRight" : "ArrowDown")) save(clamp(size - 2));
        else if (e.key === "Home") save(min);
        else if (e.key === "End") save(max);
        else return;
        e.preventDefault();
      }}>
      <Icon name="activity" size={17} /> Agents <span className="number">{count}</span>
    </div>
  );
}

export function Agents({ selected }: { selected: string }) {
  const tree = useStore((s) => s.tree);
  const live = useStore((s) => s.live);
  const [recent, setRecent] = useLocal("agents.recent", false);
  const [filter, setFilter] = useState<Status | null>(null);
  const index = useMemo(() => tree && agentGroups(tree, live), [tree, live]);
  if (!index?.recent.length) return null;
  const { groups } = index;
  const active = groups.find((group) => group.status === filter);
  const rows = active?.rows ?? (recent ? index.recent : groups.flatMap((group) => group.rows));

  return (
    <aside aria-label="Agents" className="agents">
      <div className="section-head">
        <ResizeHandle count={index.recent.length} />
        <button className="icon-btn" aria-pressed={recent} aria-label="按最近会话排序" title={recent ? "按状态排序" : "按最近会话排序"}
          onClick={() => { setRecent(!recent); setFilter(null); }}><Icon name="clock" /></button>
      </div>
      <div className="filters" role="group" aria-label="按状态筛选">
        <button aria-pressed={!active} onClick={() => setFilter(null)}>全部</button>
        {groups.map(({ status, rows }) => (
          <button key={status} aria-pressed={status === active?.status} onClick={() => setFilter(active?.status === status ? null : status)}>
            {status === "done" ? <Icon name="check" size={13} className="done-tick" /> : <StatusDot status={status} />}{labels[status]} <span>{rows.length}</span>
          </button>
        ))}
      </div>
      <div className="agent-list scroll" key={active?.status ?? String(recent)}>
        {rows.map(({ item, title, project, time, status }) => {
          const sid = chatId(item);
          const href = sid ? sessionHref(sid) : terminalHref(item.address);
          return (
            <div key={item.address} className="agent-row">
              <a className="row agent" href={href} aria-current={selected === href || selected === terminalHref(item.address) ? "true" : undefined}>
                <AgentIcon kind={item.harness || item.app || "pi"} />
                <span className="title">{project && <><strong>{project}</strong><span className="sep-dot"> · </span></>}{title}</span>
                <span className="meta">{ago(time, true)}</span>
                {status !== "done" && <StatusDot status={status} />}
              </a>
              {status === "done" && <button className="agent-ack" aria-label={`标为空闲：${title}`} title="标为空闲" onClick={() => {
                acknowledge(item);
                if (filter === "done" && rows.length === 1) setFilter(null);
              }}><Icon name="check" size={16} className="done-tick" /></button>}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
