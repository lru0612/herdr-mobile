import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./icons";
import { isAgySession, modelChoices } from "./navigation";
import { SheetDialog } from "./Sheet";
import type { Model } from "./types";

type Catalog = { current: Model | null; models: Model[]; token?: string };

export function ModelPicker({ sid, current, wait, onClose, onSelected, onCurrent }: {
  sid: string; current: Model | null; wait: string; onClose: () => void;
  onSelected: (model: Model, previous: Model | null) => void; onCurrent?: (model: Model | null) => void;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState<Model | null>(null);
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const base = `/api/sessions/${encodeURIComponent(sid)}`;
  const agy = isAgySession(sid);

  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setCatalog(null);
    setError("");
    if (wait) return;
    const controller = new AbortController();
    const { signal } = controller;
    api<Catalog>(`${base}/models`, { signal }).then(result => {
      if (signal.aborted) return;
      setCatalog(result);
      onCurrent?.(result.current);
    }, e => {
      if (!signal.aborted) setError(`无法读取模型列表：${e.message}`);
    });
    return () => controller.abort();
  }, [base, wait, retry, onCurrent]);
  useLayoutEffect(() => { list.current!.scrollTop = 0; }, [query]);

  async function select(model: Model) {
    if (saving || wait || !catalog) return;
    setSaving(model);
    setError("");
    try {
      const result = await api<{ ok: boolean; model?: Model }>(`${base}/model`, { body: { provider: model.provider, modelId: model.id, token: catalog.token } });
      if (!result.ok) throw new Error("服务未确认切换，请重新打开列表核对");
      onSelected(result.model ?? model, selectedModel ?? null);
      onClose();
    } catch (e) {
      setSaving(null);
      setError(`切换失败：${(e as Error).message}`);
    }
  }

  const selectedModel = agy ? catalog?.current : current ?? catalog?.current;
  const { choices, selected } = modelChoices(catalog?.models ?? [], selectedModel ?? null, query);
  return (
    <SheetDialog title="切换模型" className="model-sheet" onClose={() => { if (!saving) onClose(); }}>
      <div className={`model-panel${wait || (catalog && catalog.models.length <= 4) ? " compact" : ""}`}>
        <div className="model-heading">
          <h2>切换模型</h2>
          <span role="status">{saving ? "正在切换…" : catalog && `${choices.length} 个模型`}</span>
          <button className="icon-btn" aria-label="关闭模型选择" disabled={!!saving} onClick={onClose}><Icon name="close" /></button>
        </div>
        {agy && !wait && <p className="sheet-note">{catalog && !catalog.current && "未识别当前模型。"}切换后，AGY 会记住选择，可能影响新会话。</p>}
        <div className="search-box">
          <Icon name="search" />
          <input type="search" ref={search} aria-label="搜索模型" placeholder="搜索名称、ID 或服务商" autoCapitalize="none"
            autoComplete="off" spellCheck={false} value={query} disabled={!!saving} onChange={(e) => setQuery(e.target.value)} />
          {query && <button className="icon-btn" aria-label="清空搜索" disabled={!!saving} onClick={() => {
            setQuery("");
            search.current?.focus();
          }}><Icon name="close" size={16} /></button>}
        </div>
        {error && <div className="error-box small" role="alert">{error} {!wait && (!catalog || agy) && <button className="link" onClick={() => setRetry(n => n + 1)}>{catalog ? "刷新列表" : "重试"}</button>}</div>}
        <div className="model-list scroll" ref={list}>
          {wait && !saving && <div className="empty" role="status">{wait}</div>}
          {!wait && !catalog && !error && <div className="empty" role="status"><span className="spin" /> 正在读取模型…</div>}
          {catalog && !choices.length && <div className="empty">{catalog.models.length ? "没有匹配的模型，试试更短的关键词" : "这个会话没有可用模型"}</div>}
          {choices.map((m) => (
            <button key={`${m.provider}/${m.id}`} className="model-option" aria-current={m === selected} disabled={!!saving || !!wait} onClick={() => m === selected ? onClose() : select(m)}>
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
