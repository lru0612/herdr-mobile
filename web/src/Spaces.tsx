import { AgentIcon, Chevron, Icon } from "./icons";
import { chatId, matches } from "./navigation";
import { useStore } from "./store";
import { StatusDot, sessionHref, terminalHref, useLocal } from "./ui";

export function SpacesView({ query, selected }: { query: string | null; selected: string }) {
  const tree = useStore((s) => s.tree);
  const byAddress = useStore((s) => s.byAddress);
  const [open, setOpen] = useLocal<Record<string, boolean>>("spaces", {});
  if (!tree) return <main className="loading"><span className="spin" /> 读取空间…</main>;
  const term = query?.trim();
  const groups = tree.spaces.map((sp) => {
    const tabs = sp.tabs.map((tab) => {
      const panes = tab.panes.map((p) => {
        const info = byAddress.get(p.terminal);
        const title = (tab.panes.length === 1 && tab.name) || info?.title || p.title || p.terminal;
        const sid = chatId(info);
        const href = sid ? sessionHref(sid) : terminalHref(p.terminal);
        if (term && !matches(term, sp.name, tab.name, title, p.terminal, info?.app ?? "")) return null;
        return (
          <a key={p.id} className="row pane" href={href} aria-current={selected === href ? "true" : undefined}>
            <StatusDot status={info?.status} running={Boolean(info?.app)} />
            <span className="title" title={title}>{title}</span>
            <span className="meta">{p.terminal}</span>
            {info?.app ? <AgentIcon kind={info.app} /> : <Icon name="terminal" size={16} />}
          </a>
        );
      }).filter(Boolean);
      if (!panes.length && term) return null;
      return <div key={tab.id}>
        {tab.panes.length !== 1 && <div className="row label">{tab.name || "标签页"}</div>}
        {panes}
      </div>;
    }).filter(Boolean);
    if (!tabs.length && term) return null;
    const isOpen = Boolean(term) || (open[sp.id] ?? true);
    return (
      <section key={sp.id} className="project">
        <button className="row project-head" aria-expanded={isOpen} disabled={Boolean(term)} onClick={() => setOpen({ ...open, [sp.id]: !isOpen })}>
          <Chevron open={isOpen} /><Icon name="spaces" size={16} />
          <span className="title">{sp.name}</span><span className="meta">{tabs.length}</span>
        </button>
        {isOpen && tabs}
      </section>
    );
  }).filter(Boolean);
  return (
    <main className="scroll list spaces">
      <h2 className="section-head">空间 <span className="number">{groups.length}</span></h2>
      {groups.length ? groups : <p className="empty">{term ? "没有匹配的窗格" : "桌面 Herdr 还没有空间"}</p>}
    </main>
  );
}
