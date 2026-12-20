import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError } from "./api";
import { Chevron, Icon } from "./icons";
import { duration } from "./toolgroup";
import type { AgyQuestion, Entry } from "./types";
import { terminalHref } from "./ui";

type Prompt = { token: string; index: number; total: number; question: AgyQuestion; checked: number[]; custom?: string };
type Result = Extract<Entry, { kind: "toolResult" }>;

function Option({ text }: { text: string }) {
  const prefix = /^\(Recommended\)\s*/i;
  return <span>{prefix.test(text) && <small>推荐</small>}{text.replace(prefix, "")}</span>;
}

/** The timeline is read-only, including answers supplied on the desktop. */
export function QuestionRecord({ questions, result, children }: { questions: AgyQuestion[]; result?: Result; children: ReactNode }) {
  const replies = result && !result.pending && !result.isError && !result.truncated ? result.text.split(/\n(?=A\d+:)/) : [];
  const answered = replies.length === questions.length && replies.every((s, i) => s.startsWith(`A${i + 1}:`));
  const answers = replies.map((s) => s.replace(/^A\d+:\s*/, ""));
  const skipped = answered && answers.every((s) => s === "User Skipped");
  return <div className="question-record">
    <div className="question-head"><Icon name="chat" size={17} />提问 · {questions.length} 题
      <span className="push-right">{result?.durationMs != null && duration(result.durationMs)}</span>
      {skipped ? "已跳过" : answered ? <span className="working">已回答</span> : result?.isError ? <span className="error">失败</span> : !result || result.pending ? "等待回答" : "已结束"}
    </div>
    {questions.map((q, i) => <details key={i}>
      <summary>{q.question}
        {answered && <span className="question-reply">{answers[i] === "User Skipped" ? "已跳过" : answers[i] || "未作答"}</span>}
      </summary>
      <ol>{q.options.map((text, n) => <li key={n}><Option text={text} /></li>)}</ol>
    </details>)}
    <details className="question-raw"><summary>原始记录</summary>{children}</details>
  </div>;
}

/** Only a live, verified native dialog supplies interactive controls. */
export function QuestionPanel({ sid, address }: { sid: string; address: string }) {
  const url = `/api/sessions/${encodeURIComponent(sid)}/question`;
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [custom, setCustom] = useState(false);
  const [text, setText] = useState("");
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [sync, setSync] = useState(0);
  const drafts = useRef(new Map<string, { selected: number[]; custom: boolean; text: string }>());
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = body.current;
    if (!custom || !box) return;
    // The keyboard resizes this scroller after autofocus has already run.
    const reveal = () => { box.scrollTop = box.scrollHeight; };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(box);
    return () => observer.disconnect();
  }, [custom, collapsed]);
  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    setError("");
    api<Prompt>(url, { signal: abort.signal }).then((p) => {
      if (abort.signal.aborted) return;
      const saved = drafts.current.get(p.token);
      setPrompt(p);
      setSelected(saved?.selected ?? p.checked);
      setText(saved?.text ?? p.custom ?? "");
      setCustom(saved?.custom ?? !!p.custom);
      setCollapsed(false);
    }).catch((e) => {
      if (!abort.signal.aborted) setError(e instanceof ApiError && e.code === "NO_QUESTION" ? "AGY 等待终端操作" : "无法确认当前题目，请查看终端");
    }).finally(() => { if (!abort.signal.aborted) setBusy(false); });
    return () => abort.abort();
  }, [url, sync]);

  async function submit(previous = false) {
    if (!prompt || busy || error || done) return;
    setBusy(true);
    try {
      const payload = previous ? { token: prompt.token, action: "previous" } : { token: prompt.token, selected, text: custom ? text.trim() : "" };
      const r = await api<{ done: boolean }>(url, { body: payload });
      if (previous) drafts.current.set(prompt.token, { selected, custom, text });
      else drafts.current.delete(prompt.token);
      if (r.done) { setDone(true); return; }
      setSync((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "回答结果未确认，请先同步题目");
      setBusy(false);
    }
  }

  const terminal = <a className="link" href={terminalHref(address)}>打开终端</a>;
  if (done) return <div className="banner" role="status">已提交回答</div>;
  if (!prompt) return <div className="banner" role="status">{error || "正在读取提问…"}
    {error && <button className="link" onClick={() => setSync((n) => n + 1)}>同步</button>}{terminal}</div>;
  const { index, total, question: q } = prompt;
  const multi = q.is_multi_select;
  const valid = custom ? !!text.trim() : !!selected.length;
  return <section className="question-panel" aria-label="AGY 提问">
    <div className="question-head">
      <button aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><Icon name="chat" size={17} /> AGY 提问 {index + 1}/{total} <Chevron open={!collapsed} /></button>
      <button className="link push-right" disabled={busy} onClick={() => setSync((n) => n + 1)}>同步</button>{terminal}
    </div>
    {!collapsed && <>
      <div ref={body} className="question-body scroll" key={prompt.token}>
        <fieldset disabled={busy || !!error}>
          <legend><small>{multi ? "多选" : "单选"}</small>{q.question}</legend>
          {q.options.map((option, i) => <label key={i}>
            <input type={multi ? "checkbox" : "radio"} name="answer" checked={selected.includes(i)} onChange={(e) => {
              if (!multi) { setSelected([i]); setCustom(false); }
              else setSelected(e.target.checked ? [...selected, i] : selected.filter((n) => n !== i));
            }} />
            <Option text={option} />
          </label>)}
          <label><input type={multi ? "checkbox" : "radio"} name="answer" checked={custom} onChange={(e) => {
            setCustom(e.target.checked);
            if (!multi) setSelected([]);
          }} />自填答案</label>
          {custom && <input autoFocus type="text" aria-label="自填内容" maxLength={1000} placeholder="输入你的答案…" value={text} onChange={(e) => setText(e.target.value)} />}
        </fieldset>
      </div>
      {error ? <div className="error-box small" role="alert">{error}</div> :
        <div className="question-actions">
          {index > 0 && <button className="btn" disabled={busy} onClick={() => submit(true)}>上一题</button>}
          <button className="btn primary" disabled={!valid || busy} onClick={() => submit()}>{busy ? "正在同步…" : index + 1 === total ? "提交回答" : "下一题"}</button>
        </div>}
    </>}
  </section>;
}
