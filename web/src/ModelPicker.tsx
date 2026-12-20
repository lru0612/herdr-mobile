import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./icons";
import { modelChoices } from "./navigation";
import { SheetDialog } from "./Sheet";
import type { Model } from "./types";

type Catalog = { current: Model | null; models: Model[] };

export function ModelPicker({ sid, current, onClose, onSelected }: {
  sid: string; current: Model | null; onClose: () => void; onSelected: (model: Model) => void;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState<Model | null>(null);
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const base = `/api/sessions/${encodeURIComponent(sid)}`;

  async function load() {
    setError("");
    try {
      setCatalog(await api<Catalog>(`${base}/models`));
    } catch (e) {
      setError(`无法读取模型列表：${(e as Error).message}`);
    }
  }
  useEffect(() => { void load(); }, [base]);
  useLayoutEffect(() => { list.current!.scrollTop = 0; }, [query]);

  async function select(model: Model) {
    if (saving) return;
    setSaving(model);
    setError("");
    try {
      await api(`${base}/model`, { body: { provider: model.provider, modelId: model.id } });
      onSelected(model);
      onClose();
    } catch (e) {
      setSaving(null);
      setError(`切换失败：${(e as Error).message}`);
    }
  }

  const { choices, selected } = modelChoices(catalog?.models ?? [], current ?? catalog?.current ?? null, query);
  return (
    <SheetDialog title="切换模型" className="model-sheet" onClose={() => { if (!saving) onClose(); }}>
      <div className={`model-panel${catalog && catalog.models.length <= 4 ? " compact" : ""}`}>
        <div className="model-heading">
          <h2>切换模型</h2>
          <span role="status">{saving ? "正在切换…" : catalog && `${choices.length} 个模型`}</span>
          <button className="icon-btn" aria-label="关闭模型选择" disabled={!!saving} onClick={onClose}><Icon name="close" /></button>
        </div>
        <div className="search-box">
          <Icon name="search" />
          <input type="search" ref={search} aria-label="搜索模型" placeholder="搜索名称、ID 或服务商" autoCapitalize="none"
            autoComplete="off" spellCheck={false} value={query} disabled={!!saving} onChange={(e) => setQuery(e.target.value)} />
          {query && <button className="icon-btn" aria-label="清空搜索" disabled={!!saving} onClick={() => {
            setQuery("");
            search.current?.focus();
          }}><Icon name="close" size={16} /></button>}
        </div>
        {error && <div className="error-box small" role="alert">{error} {!catalog && <button className="link" onClick={load}>重试</button>}</div>}
        <div className="model-list scroll" ref={list}>
          {!catalog && !error && <div className="empty" role="status"><span className="spin" /> 正在读取模型…</div>}
          {catalog && !choices.length && <div className="empty">{catalog.models.length ? "没有匹配的模型，试试更短的关键词" : "这个会话没有可用模型"}</div>}
          {choices.map((m) => (
            <button key={`${m.provider}/${m.id}`} className="model-option" aria-current={m === selected} disabled={m === selected || !!saving} onClick={() => select(m)}>
              <span className="model-info">
                <strong>{m.name || m.id}</strong>
                <span>{m.provider}{m.name && m.name !== m.id && ` / ${m.id}`}</span>
              </span>
              {m.imageInput && <span className="model-vision" aria-label="支持图片"><Icon name="photo" size={14} />图片</span>}
              {m === saving ? <span className="spin" /> : m === selected ? <span className="model-current"><Icon name="check" size={15} />当前</span> : <Icon name="chevron" size={14} />}
            </button>
          ))}
        </div>
      </div>
    </SheetDialog>
  );
}
