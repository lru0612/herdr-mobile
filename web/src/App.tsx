import { Activity, lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import { api, ApiError, events } from "./api";
import { PairView, SettingsView } from "./Pair";
import { ProjectsView } from "./Projects";
import { SpacesView } from "./Spaces";
import { Agents } from "./Agents";
import { standaloneHeight } from "./navigation";
import { Icon } from "./icons";
import { dismissToast, loadTree, startStore, useStore } from "./store";
import { Brand, useLocal } from "./ui";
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

function Home({ tab, me, selected }: { tab: Tab; me: Me; selected: string }) {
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
            <a key={t.name} href={t.href} aria-current={tab === t.name ? "page" : undefined} onClick={() => setSearch(null)}>
              <Icon name={t.icon} />{t.label}
            </a>
          ))}
        </div>
      </nav>
    </div>
  );
}

function Workspace({ me }: { me: Me }) {
  const [route, setRoute] = useState(parseRoute);
  const [tab, setTab] = useState<Tab>(route.name === "home" ? route.value : "projects");
  const [selected, setSelected] = useState(route.name === "home" ? "" : location.hash);
  useEffect(() => {
    const navigate = () => {
      const next = parseRoute();
      setRoute(next);
      if (next.name === "home") setTab(next.value);
      else setSelected(location.hash);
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

  return (
    <>
      <Activity mode={route.name === "home" ? "visible" : "hidden"}>
        <Home tab={tab} me={me} selected={selected} />
      </Activity>
      {route.name === "session" && <SessionView key={route.value} sid={route.value} />}
      <Suspense fallback={<div className="loading"><span className="spin" /> 加载中…</div>}>
        {route.name === "terminal" && <TerminalView key={route.value} address={route.value} />}
      </Suspense>
      <Toasts />
    </>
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
