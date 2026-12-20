import { memo, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./icons";
import type { QueueItem } from "./types";

const labels = { queued: "排队中", sending: "提交中", paused: "已暂停", uncertain: "待确认" };

export const QueuedMessages = memo(function QueuedMessages({ sid, items, running, connected, onQueue }: {
  sid: string; items: QueueItem[]; running: boolean; connected: boolean; onQueue: (items: QueueItem[]) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const list = useRef<HTMLElement>(null);
  const lastId = items.at(-1)?.id;
  useLayoutEffect(() => {
    const el = list.current!;
    el.scrollTop = error ? 0 : el.scrollHeight;
  }, [lastId, error]);

  async function act(item: QueueItem, action: "steer" | "discard") {
    if (busy || (action === "discard" && !confirm("移除这条记录？已经提交给 pi 的消息不会撤回。"))) return;
    setBusy(item.id);
    setError("");
    try {
      const response = await api<{ queue: QueueItem[] }>(`/api/sessions/${encodeURIComponent(sid)}/queue/${encodeURIComponent(item.id)}/${action}`, { body: {} });
      onQueue(response.queue);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return <section ref={list} className="outbox" aria-label="待发送消息" aria-live="polite">
    {error && <div className="error-box small" role="alert">{error}</div>}
    {items.map((item) => {
      const { state } = item;
      const paused = state === "paused";
      return <div className="queued" key={item.id}>
        <span className="queue-label">
          {state === "sending" || busy === item.id ? <span className="spin" /> : <Icon name="clock" size={14} />}
          {labels[state]}
        </span>
        <div className="queue-text">
          {item.images > 0 && <span className="queue-photos"><Icon name="photo" size={14} />{item.images} 张</span>}
          {item.text}
          {state === "uncertain" && <div className="error">请先核对会话，不会自动重发</div>}
        </div>
        {(state === "queued" || paused) && <button className="btn" disabled={!connected || !!busy} onClick={() => act(item, "steer")}>
          {running ? "转为插话" : "现在发送"}
        </button>}
        {(paused || state === "uncertain") && <button className="icon-btn" aria-label="移除记录" disabled={!!busy} onClick={() => act(item, "discard")}>
          <Icon name="close" size={16} />
        </button>}
      </div>;
    })}
  </section>;
});
