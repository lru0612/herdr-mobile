import { Activity, createContext, memo, useContext, useDeferredValue, useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { loadTree, toast, trackLaunch, useStore } from "./store";
import { ActionSheet, useLongPress, type SheetState } from "./Sheet";
import { AgentIcon, Chevron, FolderIcon, Icon } from "./icons";
import { ago, go, sessionHref, StatusDot, terminalHref, useLocal } from "./ui";
import { folderIndex, isAgySession, matches, sessionIndex } from "./navigation";
import { useSessionDrag } from "./useSessionDrag";
import type { Folder, Tree, TreeProject, TreeSession } from "./types";

interface Menus {
  session(p: TreeProject, s: TreeSession): void;
  folder(p: TreeProject, f: Folder): void;
  project(p: TreeProject): void;
  create(p: TreeProject, folderId?: string): void;
  selected: string;
  creating: boolean;
}
const MenuCtx = createContext<Menus | null>(null);

type ContentHit = { id: string; role: "user" | "assistant"; before: string; match: string; after: string };
type ContentResults = { hits: ContentHit[]; more: boolean; partial: boolean };

function SessionRow({ s, p, depth = 0, showProject = false, hit }: { s: TreeSession; p: TreeProject; depth?: number; showProject?: boolean; hit?: ContentHit }) {
  const menus = useContext(MenuCtx)!;
  const live = useStore((state) => s.live && !s.live.sessionId ? state.byAddress.get(s.live.address) : state.bySession.get(s.id));
  const href = s.live && !s.live.sessionId ? terminalHref(s.live.address) : sessionHref(s.id);
  const options = () => menus.session(p, { ...s, live: live ?? null });
  const press = useLongPress(options);
  const movable = !showProject && !s.archived && !s.id.startsWith("terminal:");
  return (
    <div className={`row session${showProject ? " summary" : ""}${s.archived ? " archived" : ""}`} data-session={movable ? s.id : undefined} style={{ paddingLeft: Math.min(depth, 5) * 14 }} data-selected={menus.selected === href}>
      <button className="grip" aria-label={`更多操作：${s.title}`} onClick={options} />
      <a href={href} className="session-link" aria-current={menus.selected === href ? "true" : undefined} {...press}>
        <StatusDot status={live?.status} running={Boolean(live)} />
        {s.parent && <Icon name="branch" size={13} className="fork" />}
        <span className="title" title={s.title}>{s.title}
          {hit && <span className="hit-preview">
            <span className="hit-source">{hit.role === "user" ? "提问" : "回复"}</span>
            {hit.before}<mark>{hit.match}</mark>{hit.after}
          </span>}
        </span>
        {s.archived && showProject && <Icon name="archive" size={13} />}
        <span className="meta">{showProject ? p.name : ago(s.mtime)}</span>
        <AgentIcon kind={s.kind} />
      </a>
    </div>
  );
}

function Paged({ list = [], p, depth }: { list?: TreeSession[]; p: TreeProject; depth: number }) {
  const [all, setAll] = useState(false);
  return <>
    {(all ? list : list.slice(0, 10)).map((s) => <SessionRow key={s.id} s={s} depth={depth} p={p} />)}
    {list.length > 10 && <button className="row more" style={{ paddingLeft: 44 + Math.min(depth, 5) * 14 }} onClick={() => setAll(!all)}>
      {all ? "收起" : `显示全部 ${list.length} 个会话`}
    </button>}
  </>;
}

function FolderRow({ p, f, depth, open, count, onToggle }: { p: TreeProject; f: Folder; depth: number; open: boolean; count: number; onToggle: () => void }) {
  const menus = useContext(MenuCtx)!;
  const press = useLongPress(() => menus.folder(p, f));
  return (
    <button className="row folder" data-folder={f.id} aria-expanded={open} style={{ paddingLeft: 10 + Math.min(depth, 5) * 14 }} onClick={onToggle} {...press}>
      <Chevron open={open} /><FolderIcon open={open} nested />
      <span className="title">{f.name}</span><span className="meta">{count}</span>
    </button>
  );
}

const ProjectBody = memo(function ProjectBody({ p, archivedOpenDefault, editable }: { p: TreeProject; archivedOpenDefault: boolean; editable: boolean }) {
  const [folderOpen, setFolderOpen] = useLocal<Record<string, boolean>>(`folders.${p.key}`, {});
  const [archOpen, setArchOpen] = useLocal(`archive.${p.key}`, archivedOpenDefault);
  const { byFolder, counts, archived } = useMemo(() => folderIndex(p), [p]);
  const drag = useSessionDrag(p, async (op) => {
    if (await orgOp(op) && op.folderId) setFolderOpen({ ...folderOpen, [op.folderId]: true });
  });
  const walk = (parent: string | null, depth: number): React.ReactNode => p.folders.filter((f) => f.parentId === parent).map((f) => {
    const open = folderOpen[f.id] ?? !f.collapsed;
    return (
      <div key={f.id}>
        <FolderRow p={p} f={f} depth={depth} open={open} count={counts.get(f.id) ?? 0}
          onToggle={() => setFolderOpen({ ...folderOpen, [f.id]: !open })} />
        {open && <>
          {depth < 8 && walk(f.id, depth + 1)}
          <Paged list={byFolder.get(f.id)} p={p} depth={depth + 1} />
        </>}
      </div>
    );
  });
  return <div className="branches" data-editable={editable} {...(editable ? drag : {})}>
    {walk(null, 1)}
    {p.folders.length > 0 && byFolder.has(null) && <div className="row label" data-folder="">未分类</div>}
    <Paged list={byFolder.get(null)} p={p} depth={1} />
    {!p.sessions.length && <div className="row label">还没有会话</div>}
    {archived.length > 0 && <>
      <button className="row folder archive" onClick={() => setArchOpen(!archOpen)} aria-expanded={archOpen}>
        <Chevron open={archOpen} /><Icon name="archive" size={16} />
        <span className="title">归档</span><span className="meta">{archived.length}</span>
      </button>
      {archOpen && <Paged list={archived} p={p} depth={2} />}
    </>}
  </div>;
});

function ProjectHead({ p, open, onToggle }: { p: TreeProject; open: boolean; onToggle: () => void }) {
  const menus = useContext(MenuCtx)!;
  const press = useLongPress(() => menus.project(p));
  const bySession = useStore((s) => s.bySession);
  const byAddress = useStore((s) => s.byAddress);
  let working = 0, attention = 0, done = 0;
  for (const s of p.sessions) {
    const status = (bySession.get(s.id) ?? byAddress.get(s.live?.address ?? ""))?.status;
    if (status === "working") working++;
    if (status === "blocked" || status === "error") attention++;
    if (status === "done") done++;
  }
  return (
    <div className="row project-head">
      <button className="head-main" data-folder="" aria-expanded={open} onClick={onToggle} {...press}>
        <Chevron open={open} /><FolderIcon open={open} />
        <span className="title">{p.name}</span>
        {p.pinned && <Icon name="pin" size={14} />}
        {attention > 0 && <span className="tally blocked" aria-label={`${attention} 个需要处理`}>! {attention}</span>}
        {working > 0 && <span className="tally working" aria-label={`${working} 个运行中`}><StatusDot status="working" />{working}</span>}
        {!open && done > 0 && <span className="tally done" aria-label={`${done} 个已完成`}><StatusDot status="done" />{done}</span>}
      </button>
      <button className="icon-btn" aria-label={`在 ${p.name} 新建会话`} disabled={menus.creating} onClick={() => menus.create(p)}><Icon name="plus" /></button>
    </div>
  );
}

async function orgOp(op: object) {
  try {
    await api("/api/org/op", { body: { op } });
    await loadTree();
    return true;
  } catch (e) {
    toast({ title: "没有改成", body: (e as Error).message, url: "#/" });
    return false;
  }
}

function createFolder(p: TreeProject, parentId: string | null) {
  const name = prompt("文件夹名称");
  if (name?.trim()) void orgOp({ type: "createFolder", key: p.key, id: `f${crypto.randomUUID()}`, parentId, name });
}

function folderChoices(folders: Folder[]): Array<{ id: string | null; label: string }> {
  const out: Array<{ id: string | null; label: string }> = [{ id: null, label: "未分类" }];
  const walk = (parent: string | null, depth: number) => {
    for (const f of folders.filter((x) => (x.parentId ?? null) === parent)) {
      out.push({ id: f.id, label: `${"　".repeat(depth)}${f.name}` });
      if (depth < 8) walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function ProjectList({ tree, setSheet }: { tree: Tree; setSheet: (sheet: SheetState) => void }) {
  const [expanded, setExpanded] = useLocal<Record<string, boolean>>("expanded", {});
  const [machineOpen, setMachineOpen] = useLocal("machineOpen", true);
  const [pinsOpen, setPinsOpen] = useLocal<boolean | null>("pinsOpen", null);
  const connected = useStore((s) => s.connected);
  const menus = useContext(MenuCtx)!;
  const pinsShown = pinsOpen ?? !tree.pinsCollapsed;
  const isOpen = (p: TreeProject) => expanded[p.key] ?? p.expanded;
  const anyOpen = machineOpen && tree.projects.some(isOpen);
  const toggleAll = () => {
    setMachineOpen(true);
    setExpanded(Object.fromEntries(tree.projects.map((p) => [p.key, !anyOpen])));
  };
  const chooseProject = () => setSheet({ title: "在哪个项目新建会话？", items: tree.projects.map((p) => ({ label: p.name, onClick: () => menus.create(p) })) });
  return (
    <main className="scroll list">
      <div className="section-head">
        <h2>项目</h2>
        {!!tree.pins.length && <button className="pin-toggle" aria-expanded={pinsShown} onClick={() => setPinsOpen(!pinsShown)}>
          <Icon name="pin" size={13} />置顶 {tree.pins.length}<Chevron open={pinsShown} />
        </button>}
        <button className="icon-btn push-right" aria-label={anyOpen ? "折叠全部项目" : "展开全部项目"} onClick={toggleAll}><Icon name={anyOpen ? "collapse" : "expand"} size={17} /></button>
        <button className="icon-btn" aria-label="新建会话" onClick={chooseProject} disabled={menus.creating || !tree.projects.length}><Icon name="plus" size={19} /></button>
      </div>
      {pinsShown && tree.pins.length > 0 && <div className="pins">{tree.pins.map((pin) => {
        const p = tree.projects.find((x) => x.key === pin.key);
        if (!p) return null;
        const s = p.sessions.find((x) => x.id === pin.id) ?? { id: pin.id, title: pin.name || "未命名会话", kind: isAgySession(pin.id) ? "antigravity" : "pi", folderId: null, archived: false, pinned: true, mtime: 0, created: null, parent: null, live: null };
        return <SessionRow key={pin.id} s={s} p={p} showProject />;
      })}</div>}
      <button className="row machine" aria-expanded={machineOpen} onClick={() => setMachineOpen(!machineOpen)}>
        <Icon name="server" size={16} /><span className="title">{location.host}</span>
        {connected ? <span className="online" role="img" aria-label="已连接" /> : <span className="blocked">正在连接</span>}
        <Chevron open={machineOpen} />
      </button>
      {machineOpen && tree.projects.map((p) => (
        <div key={p.key} className="project">
          <ProjectHead p={p} open={isOpen(p)} onToggle={() => setExpanded({ ...expanded, [p.key]: !isOpen(p) })} />
          {isOpen(p) && <ProjectBody p={p} editable={tree.orgEditable} archivedOpenDefault={!tree.archivedCollapsed.includes(p.key)} />}
        </div>
      ))}
      {!tree.projects.length && <p className="empty">还没有同步项目，可以先查看空间。</p>}
    </main>
  );
}

function ContentMatches({ tree, term }: { tree: Tree; term: string }) {
  const [response, setResponse] = useState<ContentResults | null>(null);
  const [failed, setFailed] = useState(false);
  const lookup = useMemo(() => sessionIndex(tree.projects).byId, [tree.projects]);
  useEffect(() => {
    if (failed) return;
    const request = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<ContentResults>("/api/search", { body: { query: term }, signal: request.signal });
        if (!request.signal.aborted) setResponse(result);
      } catch {
        if (!request.signal.aborted) setFailed(true);
      }
    }, 250);
    return () => { clearTimeout(timer); request.abort(); };
  }, [term, tree, failed]);
  if (failed) return <p className="search-note" role="status">正文搜索暂时不可用 <button className="link" onClick={() => setFailed(false)}>重试</button></p>;
  if (!response) return <p className="search-note" role="status"><span className="spin" /> 正在搜索最近的提问和回复…</p>;
  return <>
    <h2 className="section-head" aria-live="polite">对话内容 <span className="number">{response.hits.length}{response.more && "+"}</span><span className="search-scope">近期提问与回复</span></h2>
    {response.hits.map((hit) => {
      const item = lookup.get(hit.id);
      return item && <SessionRow key={hit.id} s={item.session} p={item.project} hit={hit} showProject />;
    })}
    {!response.hits.length && <p className="search-note">最近的提问和回复中没有更多匹配</p>}
    {response.more && <p className="search-note">仅显示前 {response.hits.length} 条，请添加关键词缩小范围</p>}
    {response.partial && <p className="search-note">部分会话暂时无法读取</p>}
  </>;
}

function Results({ tree, query }: { tree: Tree; query: string }) {
  const term = useDeferredValue(query.trim());
  const results = useMemo(() => tree.projects.flatMap((p) => {
    const folders = new Map(p.folders.map((f) => [f.id, f.name]));
    return p.sessions.filter((s) => matches(term, p.name, folders.get(s.folderId ?? ""), s.title, s.live?.address, s.kind === "antigravity" ? "agy antigravity" : s.kind))
      .map((s) => ({ p, s }));
  }).sort((a, b) => b.s.mtime - a.s.mtime), [tree, term]);
  return (
    <main className="scroll list" key={term}>
      {(!term || results.length > 0) && <h2 className="section-head">{term ? <>名称匹配 <span className="number">{results.length}</span></> : "最近会话"}</h2>}
      {(term ? results : results.slice(0, 12)).map(({ p, s }) => <SessionRow key={p.key + s.id} p={p} s={s} showProject />)}
      {!term && !results.length && <p className="empty">没有匹配的会话</p>}
      {term && (term.replace(/\s/g, "").length < 2 ? <p className="search-note">输入至少 2 个字符，同时搜索提问和回复</p>
        : term.length > 100 || term.split(/\s+/).length > 8 ? <p className="search-note">正文搜索最多 100 个字符、8 个关键词</p>
        : <ContentMatches tree={tree} term={term} />)}
    </main>
  );
}

export function ProjectsView({ query, selected }: { query: string | null; selected: string }) {
  const tree = useStore((s) => s.tree);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [creating, setCreating] = useState(false);
  if (!tree) return <main className="loading"><span className="spin" /> 读取项目…</main>;
  const editable = tree.orgEditable;
  const note = editable ? undefined : "还没有可同步的项目，暂时无法整理。";
  const menus: Menus = {
    selected, creating,
    async create(p, folderId) {
      if (creating) return;
      setCreating(true);
      // getRandomValues also works on HTTP workspace previews without randomUUID.
      const id = crypto.randomUUID?.() ?? "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const n = crypto.getRandomValues(new Uint8Array(1))[0];
        return (c === "x" ? n & 15 : 8 | (n & 3)).toString(16);
      });
      trackLaunch(id, p.name);
      go(sessionHref(id));
      try {
        const r = await api<{ sessionId: string }>("/api/projects/new", { body: { projectKey: p.key, folderId: folderId ?? null, sessionId: id } });
        if (r.sessionId !== id && location.hash === sessionHref(id)) go(sessionHref(r.sessionId));
      } catch (e) {
        trackLaunch(id, p.name, (e as Error).message);
      } finally {
        setCreating(false);
      }
    },
    session(p, s) {
      const items: SheetState["items"] = [];
      if (isAgySession(s.id) || (s.kind === "pi" && !s.id.startsWith("terminal:"))) items.push({ label: "打开会话", onClick: () => go(sessionHref(s.id)) });
      if (s.live) items.push({ label: "打开终端", onClick: () => go(terminalHref(s.live!.address)) });
      if (editable) {
        // Folder membership is by session id, so AGY conversations move like pi ones.
        if (!s.id.startsWith("terminal:")) items.push({
          label: "移到文件夹…",
          onClick: () => setSheet({
            title: `移动「${s.title}」`,
            items: folderChoices(p.folders).map((c) => ({ label: c.label + (c.id === s.folderId ? "（当前）" : ""), disabled: c.id === s.folderId, onClick: () => void orgOp({ type: "moveSession", key: p.key, sid: s.id, folderId: c.id }) })),
          }),
        });
        if (s.kind === "pi") items.push({ label: s.pinned ? "取消置顶" : "置顶", onClick: () => void orgOp({ type: "setPinned", id: s.id, key: p.key, name: s.title, pinned: !s.pinned }) });
        items.push({ label: s.archived ? "取消归档" : "归档", onClick: () => void orgOp({ type: "setArchived", sid: s.id, archived: !s.archived }) });
      }
      setSheet({ title: s.title, note, items });
    },
    folder(p, f) {
      setSheet({ title: f.name, note, items: [
        { label: "在这里新建会话", disabled: !editable || creating, onClick: () => menus.create(p, f.id) },
        { label: "新建子文件夹", disabled: !editable, onClick: () => createFolder(p, f.id) },
        { label: "重命名", disabled: !editable, onClick: () => {
          const name = prompt("新名称", f.name);
          if (name?.trim() && name !== f.name) void orgOp({ type: "renameFolder", key: p.key, id: f.id, name });
        } },
        { label: "删除文件夹", danger: true, disabled: !editable, onClick: () => confirm(`删除文件夹「${f.name}」？里面的会话会移到上一层。`) && void orgOp({ type: "deleteFolder", key: p.key, id: f.id }) },
      ] });
    },
    project(p) {
      setSheet({ title: p.name, note, items: [
        { label: "新建会话", disabled: creating, onClick: () => menus.create(p) },
        { label: "新建文件夹", disabled: !editable, onClick: () => createFolder(p, null) },
      ] });
    },
  };
  return (
    <MenuCtx.Provider value={menus}>
      <Activity mode={query === null ? "visible" : "hidden"}><ProjectList tree={tree} setSheet={setSheet} /></Activity>
      {query !== null && <Results tree={tree} query={query} />}
      <ActionSheet sheet={sheet} onClose={() => setSheet(null)} />
    </MenuCtx.Provider>
  );
}
