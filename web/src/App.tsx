import { Activity, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError, events } from "./api";
import { PairView, SettingsView } from "./Pair";
import { ProjectsView } from "./Projects";
import { SpacesView } from "./Spaces";
import { Agents } from "./Agents";
import { agentGroups, chatId, standaloneHeight } from "./navigation";
import { AgentIcon, Icon } from "./icons";
import { dismissToast, loadTree, startStore, useStore } from "./store";
import { ago, Brand, sessionHref, StatusDot, terminalHref, useDesktop, useLocal } from "./ui";
import SessionView from "./Session";

const TerminalView = lazy(() => import("./Terminal"));
const tabs = [
  { name: "projects", href: "#/", icon: "tree", label: "项目" },
  { name: "spaces", href: "#/spaces", icon: "spaces", label: "空间" },
  { name: "shell", href: "#/terminal", icon: "terminal", label: "终端" },
  { name: "settings", href: "#/settings", icon: "settings", label: "设置" },
] as const;

type Tab = typeof tabs[number]["name"];
type Me = { device: { name: string }; pushKey: string };

function parseRoute() {
  const hash = location.hash;
  const match = /^#\/(s|t)\/(.+)$/.exec(hash);
  if (match) {
    try {
      return { name: match[1] === "s" ? "session" : "terminal", value: decodeURIComponent(match[2]) } as const;
    } catch { /* malformed link: fall back to projects */ }
  }
  const tab = tabs.find((t) => t.href === hash)?.name ?? "projects";
  if (tab === "shell") return { name: "terminal", value: null } as const;
  return { name: "home", value: tab } as const;
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <button key={t.id} className="toast" onClick={() => {
          dismissToast(t.id);
          location.hash = t.url.slice(t.url.indexOf("#") + 1);
        }}>
          <b>{t.title}</b> {t.body}
        </button>
      ))}
    </div>
  );
}

function Home({ tab, me, selected, switchTab }: { tab: Tab; me: Me; selected: string; switchTab?: (tab: Tab) => void }) {
  const treeError = useStore((s) => s.treeError);
  const [showAgents, setShowAgents] = useLocal("agents", true);
  const [search, setSearch] = useState<string | null>(null);
  const searching = search !== null;
  useEffect(() => {
    if (tab === "settings") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch("");
      }
      if (e.key === "Escape") setSearch(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab]);
  return (
    <div className="page home">
      <header className="bar home-bar">
        {searching && tab !== "settings" ? (
          <>
            <label className="search-box">
              <Icon name="search" />
              <input type="search" autoFocus aria-label="搜索" placeholder={tab === "spaces" ? "空间、标签页或终端" : "项目、文件夹、会话名或正文"}
                value={search} onChange={(e) => setSearch(e.target.value)} />
            </label>
            <button className="cancel-search" onClick={() => setSearch(null)}>取消</button>
          </>
        ) : (
          <>
            <Brand playful />
            {tab !== "settings" && <>
              <button className="icon-btn" aria-label="搜索" onClick={() => setSearch("")}><Icon name="search" size={20} /></button>
              <button className="icon-btn" aria-label="Agents 面板" aria-pressed={showAgents} onClick={() => setShowAgents(!showAgents)}><Icon name="panel" size={20} /></button>
            </>}
          </>
        )}
      </header>
      {treeError && <div className="error-box small">{treeError} <button className="link" onClick={loadTree}>重试</button></div>}
      <div className="workspace">
        <Activity mode={tab === "projects" ? "visible" : "hidden"}>
          <ProjectsView query={search} selected={selected} />
        </Activity>
        <Activity mode={tab === "spaces" ? "visible" : "hidden"}>
          <SpacesView query={search} selected={selected} />
        </Activity>
        {tab === "settings" && <main className="scroll"><SettingsView me={me} /></main>}
        {tab !== "settings" && showAgents && !searching && <Agents selected={selected} />}
      </div>
      <nav className="tabs" aria-label="主导航">
        <div className="tab-track" data-tab={tab}>
          {tabs.map((t) => (
            <a key={t.name} href={t.href} aria-current={tab === t.name ? "page" : undefined} onClick={e => {
              setSearch(null);
              if (switchTab && (t.name === "projects" || t.name === "spaces") && !e.metaKey && !e.ctrlKey) {
                e.preventDefault();
                switchTab(t.name);
              }
            }}>
              <Icon name={t.icon} />{t.label}
            </a>
          ))}
        </div>
      </nav>
    </div>
  );
}

function RecentSessions() {
  const tree = useStore(s => s.tree);
  const live = useStore(s => s.live);
  const recent = tree && agentGroups(tree, live).recent.slice(0, 6);
  return <main className="page desktop-start scroll">
    <div>
      <h1>继续对话</h1>
      <p className="dim">从左侧选择会话，或按 <kbd>⌘ / Ctrl K</kbd> 搜索项目和消息。</p>
      {recent?.map(({ item, title, project, time }) => {
        const id = chatId(item);
        return <a className="row" key={item.address} href={id ? sessionHref(id) : terminalHref(item.address)}>
          <StatusDot status={item.status} running /><span className="title">{title}</span>
          <span className="meta">{project}</span><span className="meta">{ago(time)}</span><AgentIcon kind={item.harness || item.app || "pi"} />
        </a>;
      })}
    </div>
  </main>;
}

function SideResizer({ width, save }: { width: number; save: (w: number) => void }) {
  const drag = useRef<{ id: number; x: number; start: number; desk: HTMLElement; value: number } | null>(null);
  const limits = () => {
    const desk = document.querySelector<HTMLElement>(".desk") ?? document.documentElement;
    return { min: 220, max: Math.max(260, Math.min(560, (desk.clientWidth || innerWidth) - 560)) };
  };
  const apply = (v: number) => document.querySelector<HTMLElement>(".desk")?.style.setProperty("--side", `${v}px`);
  return <div className="side-resizer" role="separator" aria-label="调整侧栏宽度" aria-orientation="vertical" tabIndex={0}
    aria-valuenow={Math.round(width)} aria-valuemin={220} aria-valuemax={limits().max}
    title="拖动调整侧栏宽度，双击恢复默认"
    onDoubleClick={() => { apply(0); save(0); }}
    onPointerDown={(e) => {
      if (!e.isPrimary || e.button !== 0 || drag.current) return;
      const desk = e.currentTarget.parentElement as HTMLElement;
      const start = desk.querySelector<HTMLElement>(":scope > .home")!.getBoundingClientRect().width;
      drag.current = { id: e.pointerId, x: e.clientX, start, desk, value: start };
      e.currentTarget.setPointerCapture(e.pointerId);
      desk.classList.add("resizing");
      document.body.classList.add("resizing");
    }}
    onPointerMove={(e) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.id) return;
      const { min, max } = limits();
      d.value = Math.round(Math.max(min, Math.min(max, d.start + e.clientX - d.x)));
      d.desk.style.setProperty("--side", `${d.value}px`);
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onKeyDown={(e) => {
      const { min, max } = limits();
      const now = document.querySelector<HTMLElement>(".desk > .home")?.getBoundingClientRect().width ?? width;
      const next = e.key === "ArrowLeft" ? now - 16 : e.key === "ArrowRight" ? now + 16 : e.key === "Home" ? min : e.key === "End" ? max : null;
      if (next === null) return;
      e.preventDefault();
      const v = Math.round(Math.max(min, Math.min(max, next)));
      apply(v); save(v);
    }}>
  </div>;
  function finish(e: React.PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    drag.current = null;
    d.desk.classList.remove("resizing");
    document.body.classList.remove("resizing");
    if (Math.abs(d.value - d.start) >= 1) save(d.value);
  }
}

function Workspace({ me }: { me: Me }) {
  const desktop = useDesktop();
  const [hidden, hide] = useLocal("sidebarHidden", false);
  const [side, setSide] = useLocal("side.width", 0);
  const [route, setRoute] = useState(parseRoute);
  const [tab, setTab] = useState<Tab>(route.name === "home" ? route.value : "projects");
  const [selected, setSelected] = useState(route.name === "home" ? "" : location.hash);
  useEffect(() => {
    const navigate = () => {
      const next = parseRoute();
      setRoute(next);
      if (next.name === "home") setTab(next.value);
      else {
        setTab(previous => previous === "settings" ? "projects" : previous);
        setSelected(location.hash);
      }
    };
    window.addEventListener("hashchange", navigate);
    startStore();
    return () => window.removeEventListener("hashchange", navigate);
  }, []);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone;
    // In an installed iOS app 100dvh can exclude the status bar even with viewport-fit=cover.
    const fit = () => {
      const height = standalone && standaloneHeight(screen, innerWidth, innerHeight);
      if (height) root.style.setProperty("--screen-height", `${height}px`);
      else root.style.removeProperty("--screen-height");
      // Safari can pan the layout viewport instead of resizing it for the keyboard.
      if (viewport.scale === 1 && innerHeight - viewport.height > 90) {
        root.style.setProperty("--keyboard-height", `${viewport.height}px`);
        root.style.setProperty("--keyboard-top", `${viewport.offsetTop}px`);
        root.style.setProperty("--bottom", "6px");
      } else {
        root.style.removeProperty("--keyboard-height");
        root.style.removeProperty("--keyboard-top");
        root.style.removeProperty("--bottom");
      }
    };
    fit();
    window.addEventListener("resize", fit);
    window.addEventListener("pageshow", fit);
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      window.removeEventListener("resize", fit);
      window.removeEventListener("pageshow", fit);
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
      for (const key of ["--screen-height", "--keyboard-height", "--keyboard-top", "--bottom"]) root.style.removeProperty(key);
    };
  }, []);
  // Subscribe as soon as the route changes, in parallel with the Markdown chunk.
  const focus = route.name === "session" ? route.value : null;
  useEffect(() => { events.setFocus(focus); }, [focus]);

  const detail = route.name !== "home";
  const showHome = !detail || (desktop && (!hidden || route.name === "terminal"));
  return (
    <div className="desk" style={desktop && side > 0 ? { "--side": `${side}px` } as React.CSSProperties : undefined}>
      <Activity mode={showHome ? "visible" : "hidden"}>
        <Home tab={tab} me={me} selected={selected} switchTab={desktop && detail ? setTab : undefined} />
      </Activity>
      {desktop && showHome && tab !== "settings" && <SideResizer width={side || 300} save={setSide} />}
      {desktop && !detail && tab !== "settings" && <RecentSessions />}
      {route.name === "session" && <SessionView key={route.value} sid={route.value} desktop={desktop} sidebar={showHome} toggleSidebar={() => hide(!hidden)} />}
      <Suspense fallback={<div className="loading"><span className="spin" /> 加载中…</div>}>
        {route.name === "terminal" && <TerminalView key={route.value} address={route.value} />}
      </Suspense>
      <Toasts />
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<"loading" | "pair" | "error">("loading");
  const [err, setErr] = useState("");
  const boot = async () => {
    try {
      setMe(await api<Me>("/api/me"));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setState("pair");
      else {
        setErr(String((e as Error).message));
        setState("error");
      }
    }
  };
  useEffect(() => {
    void boot();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
      const onMessage = (e: MessageEvent) => {
        if (e.data?.type === "open" && typeof e.data.url === "string") location.href = e.data.url;
      };
      navigator.serviceWorker.addEventListener("message", onMessage);
      return () => navigator.serviceWorker.removeEventListener("message", onMessage);
    }
  }, []);

  if (me) return <Workspace me={me} />;
  if (state === "pair") return <PairView onPaired={boot} />;
  if (state === "error") return <div className="pad"><div className="error-box">{err}</div><button className="btn" onClick={boot}>重试</button></div>;
  return <div className="loading"><Brand /></div>;
}
