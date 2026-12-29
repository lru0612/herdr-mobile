import { useEffect, useState, useSyncExternalStore } from "react";
import type { Status } from "./types";

export const STATUS_TEXT: Record<Status, string> = { idle: "空闲", working: "运行中", blocked: "需要处理", done: "已完成", error: "出错" };

function Lamb({ dark = false }: { dark?: boolean }) {
  return (
    <svg viewBox="0 0 24 20" width="31" height="26" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#3a4a46" d="M1 7h2V4h3V2h4V1h4v1h3v2h3v2h3v7h-4v3h-2v3h-2v-3H8v3H6v-3H4v-2H2v-3H0V8h1z" />
      <path fill={dark ? "#b9c8c2" : "#fffaf0"} d="M3 8h2V5h2V4h4V3h2v1h3v2h-1v6h2v2H5v-2H3z" />
      <path fill="#d7ae5c" d="M14 8h2v4h4v2h-6zM10 10h4v2h-4z" />
      <path fill="#b04a36" d="M11 9h1v1h-1z" />
      <path fill="#fffdf5" d="M19 7h2v2h-2z" />
    </svg>
  );
}

// 千里江山：一折青绿山水，只在彩蛋里露头。
function Hills() {
  return (
    <svg className="range" viewBox="0 0 56 15" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#9fc4d2" d="M0 13h2v-2h2v-1h2v1h2v-3h2v-2h2v-2h2v-1h2v1h2v2h2v2h2v-1h2v-2h2V5h2V4h2V3h2v1h2v2h2v2h2v3h2v1h2v1h2v2H0z" />
      <path fill="#3c7391" d="M10 11h2V9h2V7h2V5h2v2h2v2h2v2H10z" />
      <path fill="#4b8a72" d="M28 12h2V9h2V6h2V5h2v1h2v3h2v3H28z" />
      <path fill="#6f9a88" d="M22 13h2v-3h2v-2h2v2h2v3H22zM44 13h2v-2h2v-2h2v2h2v2H44z" />
      <path fill="#d7ae5c" d="M38 9h2v2h-2zM16 8h1v1h-1z" />
    </svg>
  );
}

export function Brand({ playful = false }: { playful?: boolean }) {
  const [taps, setTaps] = useState(0);
  useEffect(() => {
    if (!taps) return;
    const timer = window.setTimeout(() => setTaps(0), taps >= 3 ? 3200 : 2100);
    return () => clearTimeout(timer);
  }, [taps]);
  const mark = <><img src="./icon.svg" width="26" height="26" alt="" />Herdr</>;
  if (!playful) return <div className="brand">{mark}</div>;
  const flock = taps >= 3;
  return (
    <div className="brand-play">
      <button className="brand" type="button" aria-label="Herdr，召唤小羊" onClick={() => setTaps((n) => n + 1)}>{mark}</button>
      <span role="status" className="pasture">
        {flock && <Hills />}
        {taps > 0 && <span className="flock" key={taps}>
          <Lamb />{flock && <><Lamb dark /><Lamb /></>}
          <span className="bleat">{flock ? "咩咩咩！" : taps === 1 ? "咩？" : "咩！"}</span>
        </span>}
      </span>
    </div>
  );
}

export function StatusDot({ status, running }: { status: Status | null | undefined; running?: boolean }) {
  if (!status && !running) return <span className="dot dot-none" aria-hidden="true" />;
  const s = status ?? "idle";
  return <span className={`dot dot-${s}`} role="img" aria-label={STATUS_TEXT[s]} title={STATUS_TEXT[s]} />;
}

export function ago(ms: number, short = false): string {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return Math.floor(s / 60) + (short ? "m" : " 分钟");
  if (s < 86400) return Math.floor(s / 3600) + (short ? "h" : " 小时");
  if (s < 86400 * 30) return Math.floor(s / 86400) + (short ? "d" : " 天");
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function clock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === today.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** Small persisted UI state (expanded projects, folders, page sizes). */
export function useLocal<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(`hm.${key}`);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  return [
    value,
    (v: T) => {
      setValue(v);
      try {
        localStorage.setItem(`hm.${key}`, JSON.stringify(v));
      } catch {}
    },
  ];
}

const desktop = matchMedia("(min-width: 1024px)");
function onWidthChange(notify: () => void) {
  desktop.addEventListener("change", notify);
  return () => desktop.removeEventListener("change", notify);
}
export const useDesktop = () => useSyncExternalStore(onWidthChange, () => desktop.matches);

export function go(hash: string) {
  if (location.hash !== hash) location.hash = hash;
}

export const sessionHref = (id: string) => `#/s/${encodeURIComponent(id)}`;
export const terminalHref = (address: string) => `#/t/${encodeURIComponent(address)}`;
