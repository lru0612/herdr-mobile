import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, events } from "./api";
import { appendNew, forgetTail, mergeTail, olderBatch, PAGE_SIZE, recentTail, rememberTail, visibleEntries } from "./transcript";
import { activityLabel, changedFiles, clusterCalls, collapsedSteps, duration, groupSteps, groupTurns, lineChanges, parseArgs, summarize, toolKind, toolSummary, type ProcessRow, type ToolRun } from "./toolgroup";
import { MAX_PHOTOS, Picture, preparePhoto, type Photo } from "./Photos";
import { applyModelSelection, isAgySession } from "./navigation";
import { loadTree, toast, trackLaunch, useStore } from "./store";
import { MessageMenu, type MenuAction } from "./MessageMenu";
import { TurnRail, useCurrentTurn, type Turn } from "./TurnRail";
import { STATUS_TEXT, StatusDot, clock, go, sessionHref, terminalHref } from "./ui";
import { useCommandMenu } from "./CommandMenu";
import { ModelPicker } from "./ModelPicker";
import { QuestionPanel, QuestionRecord } from "./AgyQuestions";
import { QueuedMessages } from "./QueuedMessages";
import { AgentIcon, Chevron, Icon } from "./icons";
import { FilePreview, OpenFile } from "./FilePreview";
import type { Block, Entry, LiveSnapshot, LiveTool, Model, Page, QueueItem, RunState, StreamBlock } from "./types";

type Renderer = typeof import("./Markdown").default;
const RendererContext = createContext<Renderer | null>(null);
let loadedRenderer: Renderer | null = null;

// A slow or offline syntax bundle must not block reading messages.
type TextBlock = Extract<Block, { type: "text" }>;
function imageBase(sid: string, source: TextBlock["imageSource"]) {
  return source && `api/sessions/${encodeURIComponent(sid)}/entries/${encodeURIComponent(source.entryId)}/markdown-images/${source.block}`;
}

function Markdown({ text, streaming, imageBase, files }: { text: string; streaming?: boolean; imageBase?: string; files?: TextBlock["files"] }) {
  const Render = useContext(RendererContext);
  return Render ? <Render text={text} streaming={streaming} imageBase={imageBase} files={files} /> : <div className="plain">{text}</div>;
}

type ToolResult = Extract<Entry, { kind: "toolResult" }>;

interface SessionData {
  entries: Entry[];
  leafId: string | null;
  queue: QueueItem[];
  hasMore: boolean;
  loading: boolean;
  loadingOlder: boolean;
  error: string | null;
  title: string | null;
  run: RunState | null;
  stream: { mid: string; blocks: StreamBlock[] } | null;
  tools: Map<string, LiveTool>;
  /** Bumped by every history reload, so the overview refetches. */
  version: number;
}

const EMPTY: SessionData = { entries: [], leafId: null, queue: [], hasMore: false, loading: true, loadingOlder: false, error: null, title: null, run: null, stream: null, tools: new Map(), version: 0 };

function useSession(sid: string, starting: boolean) {
  const [d, setD] = useState<SessionData>(() => {
    const cached = recentTail(sid);
    return cached ? { ...EMPTY, entries: cached.entries, hasMore: cached.hasMore, title: cached.title } : EMPTY;
  });
  const ref = useRef(d);
  ref.current = d;
  const update = useCallback((fn: (d: SessionData) => SessionData) => setD((prev) => fn(prev)), []);

  // An SSE update can overtake a POST response. Never resurrect an older queue.
  const acceptQueue = useCallback((queue: QueueItem[]) => {
    update((p) => p.queue === d.queue ? { ...p, queue } : p);
  }, [d.queue, update]);
  const request = useRef(0);
  const olderRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!d.loading && !d.error) rememberTail(sid, d);
  }, [sid, d.entries, d.loading, d.title, d.hasMore, d.error]);

  const loadTail = useCallback(async (reset = false) => {
    if (reset) olderRequest.current?.abort();
    const id = ++request.current;
    const start = ref.current;
    try {
      const base = `/api/sessions/${encodeURIComponent(sid)}`;
      const [page, live] = await Promise.all([
        api<Page>(`${base}/entries?limit=${PAGE_SIZE}`), isAgySession(sid) ? { bridge: null, queue: [] } : api<LiveSnapshot>(`${base}/live`),
      ]);
      if (id !== request.current) return;
      update((p) => {
        const b = live.bridge;
        const tools = new Map<string, LiveTool>();
        for (const t of b?.tools ?? []) tools.set(t.toolCallId, t);
        // Keep live entries that arrived while the history request was in flight.
        const tail = mergeTail(p.entries, page.entries, reset || start.loading, isAgySession(sid));
        const last = start.entries.at(-1);
        const offset = last ? p.entries.findIndex((e) => e.id === last.id) + 1 : 0;
        const entries = p.entries === start.entries ? tail : appendNew(tail, p.entries.slice(offset));
        return {
          ...p,
          version: p.version + 1,
          entries,
          leafId: p.leafId === start.leafId ? page.leafId : p.leafId,
          hasMore: tail.length > page.entries.length ? p.hasMore : page.hasMore,
          loading: false,
          error: null,
          title: page.title,
          run: p.run !== start.run ? p.run : b ? { running: b.running, prompt: b.prompt, model: b.model, thinkingLevel: b.thinkingLevel, steers: b.steers ?? [] } : null,
          queue: p.queue !== start.queue ? p.queue : live.queue ?? [],
          stream: p.stream !== start.stream ? p.stream : b?.stream ?? null,
          tools: p.tools !== start.tools ? p.tools : tools,
        };
      });
    } catch (e: any) {
      if (id !== request.current) return;
      const denied = e instanceof ApiError && [401, 403, 404].includes(e.status);
      if (denied) forgetTail(sid);
      update((p) => ({ ...(denied ? EMPTY : p), loading: false, error: String(e.message ?? e) }));
    }
  }, [sid, update]);

  // Scrolling, viewport fill and rail jumps share one in-flight request.
  const loadOlder = useCallback(async (until?: string) => {
    const cur = ref.current;
    if (olderRequest.current || cur.loading || cur.loadingOlder || !cur.hasMore || !cur.entries.length) return;
    const before = cur.entries[0].id;
    const controller = new AbortController();
    olderRequest.current = controller;
    update((p) => ({ ...p, loadingOlder: true }));
    try {
      const batch = await olderBatch(before, until, (cursor, limit) => api<Page>(
        `/api/sessions/${encodeURIComponent(sid)}/entries?limit=${limit}&before=${encodeURIComponent(cursor)}`,
        { signal: controller.signal },
      ));
      update((p) => {
        // Live updates can append during a long read, but a replaced history must not be stitched in.
        if (controller.signal.aborted || p.entries[0]?.id !== before) return { ...p, loadingOlder: false };
        const seen = new Set(p.entries.map((e) => e.id));
        const fresh = batch.entries.filter((e) => !seen.has(e.id));
        return { ...p, entries: [...fresh, ...p.entries], hasMore: fresh.length > 0 && batch.hasMore, loadingOlder: false, error: null };
      });
    } catch (e: any) {
      update((p) => ({ ...p, loadingOlder: false, error: controller.signal.aborted ? p.error : String(e.message ?? e) }));
    } finally {
      olderRequest.current = null;
    }
  }, [sid, update]);

  useEffect(() => {
    // A new session has no history until pi is ready; keep the draft mounted.
    if (starting) return;
    // Establish focus before the snapshot. Fall back to history if SSE stalls.
    const fallback = window.setTimeout(loadTail, 600);
    const mine = (fn: (data: any) => void) => (data: any) => data?.sessionId === sid && fn(data);
    const offs = [
      events.on(
        "entries",
        mine((data) => update((p) => ({ ...p, entries: appendNew(p.entries, data.entries), leafId: data.leafId ?? null }))),
      ),
      events.on(
        "stream",
        mine((data) =>
          update((p) => {
            if (data.op === "start") return { ...p, stream: { mid: data.mid, blocks: [] } };
            if (data.op === "end") return p.stream?.mid === data.mid ? { ...p, stream: null } : p;
            if (!p.stream || p.stream.mid !== data.mid) return p;
            const blocks = p.stream.blocks.slice();
            for (const x of data.deltas ?? []) {
              const b = { ...(blocks[x.i] ?? { kind: x.kind }) };
              if (x.kind === "toolCall") Object.assign(b, { kind: x.kind, id: x.id, name: x.name });
              else b.text = x.set || b.kind !== x.kind ? x.text : (b.text ?? "") + x.text;
              b.kind = x.kind;
              blocks[x.i] = b;
            }
            return { ...p, stream: { ...p.stream, blocks } };
          }),
        ),
      ),
      events.on(
        "tool",
        mine((data) =>
          update((p) => {
            const tools = new Map(p.tools);
            if (data.op === "start") tools.set(data.toolCallId, { toolCallId: data.toolCallId, name: data.name, args: data.args, output: "", truncated: false, startedAt: data.startedAt });
            else if (data.op === "update") {
              const t = tools.get(data.toolCallId);
              if (t) tools.set(data.toolCallId, { ...t, output: data.output, truncated: data.truncated });
            } else if (data.op === "end") tools.delete(data.toolCallId);
            return { ...p, tools };
          }),
        ),
      ),
      events.on("queue", mine((data) => update((p) => ({ ...p, queue: data.items })))),
      events.on(
        "run",
        mine((data) => update((p) => ({ ...p, run: { running: data.running, prompt: data.prompt, model: data.model, thinkingLevel: data.thinkingLevel, steers: data.steers ?? [] }, ...(data.running ? {} : { stream: null, tools: new Map() }) }))),
      ),
      events.on(
        "session.reload",
        mine(({ reason }) => void loadTail(reason !== "agy")),
      ),
      events.on("hello", () => {
        if (events.focusedSession !== sid) return;
        clearTimeout(fallback);
        void loadTail();
      }),
    ];
    if (events.focusedSession === sid) {
      clearTimeout(fallback);
      void loadTail();
    }
    return () => {
      request.current++;
      olderRequest.current?.abort();
      clearTimeout(fallback);
      for (const off of offs) off();
    };
  }, [sid, starting, loadTail, update]);

  function modelSelected(model: Model, previous: Model | null) {
    update(p => ({ ...p, run: applyModelSelection(p.run, previous, model) }));
  }
  // Hide what a rewind removes at once; the reload that follows confirms or restores it.
  const cut = useCallback((at: number) => {
    olderRequest.current?.abort();
    update((p) => ({ ...p, entries: p.entries.slice(0, at) }));
  }, [update]);
  return { d, loadOlder, reload: loadTail, modelSelected, acceptQueue, cut };
}

// ------------------------------------------------------------------ rendering

function prettyArgs(args: string): string {
  const a = parseArgs(args);
  if (!a) return args;
  if (typeof a.command === "string" && Object.keys(a).length <= 2) return a.command;
  if (typeof a.CommandLine === "string" && Object.keys(a).length === 1) return a.CommandLine;
  return JSON.stringify(a, null, 2);
}

function FullText({ sid, entryId, text, truncated }: { sid: string; entryId: string; text: string; truncated: boolean }) {
  const [full, setFull] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <pre className="out">{full ?? text}</pre>
      {truncated && full === null && (
        <button
          className="link"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const e = await api<Entry>(`/api/sessions/${encodeURIComponent(sid)}/entries/${encodeURIComponent(entryId)}`);
              setFull(e.kind === "toolResult" ? e.text : e.kind === "bash" ? e.output : text);
            } catch {
              setFailed(true);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "加载中…" : failed ? "加载失败，重试" : "加载全文"}
        </button>
      )}
    </>
  );
}

// Show the changed lines with a little context. Long edits keep the head and tail.
function DiffLines({ oldText, newText, added, removed }: { oldText: string; newText: string; added: number; removed: number }) {
  const lines = (t: string) => { const v = t.replace(/\r\n?/g, "\n").split("\n"); if (v.at(-1) === "") v.pop(); return v; };
  const a = lines(oldText), b = lines(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const rows: { sign: "+" | "-" | ""; text: string }[] = [];
  const context = 2;
  for (let i = Math.max(0, head - context); i < head; i++) rows.push({ sign: "", text: a[i] });
  const droppedOld = a.length - tail - head;
  const droppedNew = b.length - tail - head;
  for (let i = head; i < head + Math.min(droppedOld, 30); i++) rows.push({ sign: "-", text: a[i] });
  if (droppedOld > 30) rows.push({ sign: "", text: `…… 还有 ${droppedOld - 30} 行删除` });
  for (let i = head; i < head + Math.min(droppedNew, 30); i++) rows.push({ sign: "+", text: b[i] });
  if (droppedNew > 30) rows.push({ sign: "", text: `…… 还有 ${droppedNew - 30} 行新增` });
  for (let i = a.length - tail; i < Math.min(a.length, a.length - tail + context); i++) rows.push({ sign: "", text: a[i] });
  return (
    <div className="diff">
      <div className="diff-stat">{added > 0 && <span className="diff-add">+{added}</span>}{removed > 0 && <span className="diff-del">−{removed}</span>}</div>
      <pre className="diff-lines">{rows.map((r, i) =>
        <span key={i} className={r.sign === "+" ? "add" : r.sign === "-" ? "del" : "ctx"}>{r.sign || " "} {r.text || " "}</span>)}</pre>
    </div>
  );
}

const ToolBody = memo(function ToolBody({ sid, name, args, result, live, truncated }: {
  sid: string; name: string; args: string; result?: ToolResult; live?: LiveTool; truncated?: boolean;
}) {
  const { icon } = toolKind(name);
  const parsed = useMemo(() => parseArgs(args), [args]);
  const changes = icon === "pencil" && !truncated && parsed ? (Array.isArray(parsed.edits) ? parsed.edits : [parsed]) : [];
  const diffs = changes.flatMap((part: any) => {
    const before = part?.oldText ?? part?.Target;
    const after = part?.newText ?? part?.Replacement;
    return typeof before === "string" && typeof after === "string" ? [{ before, after }] : [];
  });
  const command = icon === "command" && (parsed?.command ?? parsed?.CommandLine);
  const file = parsed?.path ?? parsed?.Path ?? parsed?.file_path;
  const written = icon === "pencil" && (parsed?.content ?? parsed?.Content);
  return (
    <div className="tool-body">
      {typeof file === "string" && <div className="tool-path">{file}</div>}
      {diffs.length > 0 ? diffs.map(({ before, after }: { before: string; after: string }, i: number) =>
        <DiffLines key={i} oldText={before} newText={after} {...lineChanges(before, after)} />)
        : typeof command === "string" ? <pre className="tool-cmd">{command}</pre>
        : typeof written === "string" ? <pre className="tool-cmd">{written}</pre>
        : args && args !== "{}" && !(icon === "document" && typeof file === "string") && <pre className="args">{prettyArgs(args)}</pre>}
      {truncated && <span className="tool-tag">参数过长，已截断</span>}
      {result ? (
        <FullText sid={sid} entryId={result.id} text={result.text || (result.images ? `[${result.images} 张图片]` : "(无输出)")} truncated={result.truncated} />
      ) : live ? (
        <pre className="out">{live.output || "运行中…"}</pre>
      ) : null}
    </div>
  );
});

const ToolRow = memo(function ToolRow({ sid, name, args, result, live, ts, truncated }: { sid: string; name: string; args: string; result?: ToolResult; live?: LiveTool; ts?: string; truncated?: boolean }) {
  const [open, setOpen] = useState(false);
  const state = result ? (result.isError ? "error" : result.pending ? "pending" : "ok") : live ? "running" : "pending";
  const { icon, label } = toolKind(name);
  const summary = useMemo(() => toolSummary(name, args), [name, args]);
  const change = useMemo(() => icon === "pencil" && state === "ok" ? changedFiles(args, name)[0] : undefined, [icon, state, name, args]);
  const estimate = result && ts && !isAgySession(sid) ? duration(Date.parse(result.ts) - Date.parse(ts)) : "";
  const time = result?.durationMs != null ? duration(result.durationMs) : estimate && (estimate.startsWith("<") ? estimate : `约 ${estimate}`);
  const status = state === "running" ? "运行中" : state === "error" ? "失败" : state === "ok" ? "完成" : result?.pending ? "已启动" : "待返回";
  return (
    <div className={`tool tool-${state}`}>
      <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={icon} className={`tool-icon is-${icon}`} size={15} />
        <span className="tool-name">{label}</span>
        <span className={summary.code ? "tool-sum tool-code" : "tool-sum"}>
          {summary.text || <span className="dim">参数过长</span>}{summary.range && <span className="tool-range">{summary.range}</span>}
        </span>
        {change && (change.added > 0 || change.removed > 0) && <span className="tool-diff" aria-label={`新增 ${change.added} 行，删除 ${change.removed} 行`}>
          {change.added > 0 && <span className="diff-add">+{change.added}</span>}{change.removed > 0 && <span className="diff-del">−{change.removed}</span>}
        </span>}
        {time && state !== "pending" && <span className="tool-time">{time}</span>}
        {state !== "ok" && <span className="tool-state" role="img" aria-label={status}>{state === "running" ? <span className="spin" /> : state === "error" ? <Icon name="close" size={14} /> : <span className="tool-dot" />}</span>}
        <Chevron open={open} />
      </button>
      {open && <ToolBody sid={sid} name={name} args={args} result={result} live={live} truncated={truncated} />}
    </div>
  );
});

type StepProps = { sid: string; results: Map<string, ToolResult>; tools: Map<string, LiveTool> };

function ToolSegment({ run, complete, current, ...props }: StepProps & { run: ToolRun; complete: boolean; current: boolean }) {
  const [choice, choose] = useState<boolean>();
  const preview: Entry[] | null = collapsedSteps(run, complete, props.results, props.tools);
  const grouped = run.names.length > 1;
  const clusters = useMemo(() => clusterCalls(run.steps, props.results, props.tools), [run.steps, props.results, props.tools]);
  const single = clusters.length === 1 && clusters[0].kind === "cluster" ? clusters[0] : null;
  const running = !complete && (current || !!preview?.length || clusters.some(c => c.kind === "cluster" && c.running));
  const open = !grouped || (choice ?? (running && !preview));
  return <div className="msg tool-run">
    {grouped && <button className="run-head" aria-expanded={open} onClick={() => choose(!open)}>
      <Icon name={single?.icon ?? "activity"} className="tool-icon" size={15} />
      <strong>{activityLabel(run.names)}</strong>
      <span className="tool-counts">{run.names.length} 次调用</span>
      {!open && single && single.icon === "document" && <span className="cluster-names">{single.names.join(" · ")}</span>}
      {run.failed > 0 && <span className="error">{run.failed} 次失败</span>}
      {running && <span className="spin" aria-label="运行中" />}
      <Chevron open={open} />
    </button>}
    <div className={grouped ? "cluster-body" : undefined} onClickCapture={() => choose(true)}>
      {run.steps.map(e => {
        const visible = open || (choice === undefined && preview?.includes(e));
        if (!visible && choice === undefined) return null;
        return <div key={e.id} hidden={!visible}><EntryView e={e} {...props} /></div>;
      })}
    </div>
  </div>;
}

function ProgressNote({ sid, block }: { sid: string; block: TextBlock }) {
  const body = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = body.current!;
    const observer = new ResizeObserver(() => setLong(el.offsetHeight > 2 * parseFloat(getComputedStyle(el).lineHeight) + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return <div className="msg assistant progress-note">
    <div className={long && !open ? "clipped" : ""} inert={long && !open}>
      <div ref={body}><Markdown text={block.text} imageBase={imageBase(sid, block.imageSource)} files={block.files} /></div>
    </div>
    {long && <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起说明" : "展开说明"}<Chevron open={open} /></button>}
  </div>;
}

function FileChanges({ changes }: { changes: ReturnType<typeof summarize>["changes"] }) {
  const shown = changes.slice(0, 4);
  return <span className="change-list">
    {shown.map((c) => <span className="change" key={c.path} title={c.path}>
      <span className="change-name">{c.name}</span>
      {c.added > 0 && <span className="diff-add">+{c.added}</span>}
      {c.removed > 0 && <span className="diff-del">−{c.removed}</span>}
    </span>)}
    {changes.length > shown.length && <span className="dim">+{changes.length - shown.length}</span>}
  </span>;
}

const TurnProcess = memo(function TurnProcess({ row, select, ...props }: StepProps & { row: ProcessRow; select: (e: Entry, anchor: HTMLElement) => void }) {
  const [choice, choose] = useState<boolean>();
  const show = choice ?? !row.complete;
  const mounted = show || choice !== undefined;
  const steps = useMemo(() => mounted ? groupSteps(row.steps, props.results, row.complete) : [], [row, props.results, mounted]);
  const originals = useMemo(() => !row.complete && new Set(row.steps), [row]);
  const digest = useMemo(() => summarize(row.steps, props.results), [row.steps, props.results]);
  return <div className={`msg process${row.phase === "正在工作" ? " live" : " done"}`}>
    <button className="process-head" aria-expanded={show} onClick={() => choose(!show)}>
      {row.phase === "正在工作" ? <span className="spin" /> : <Icon name="sparkle" size={15} />}
      <span className="process-title">{row.phase}</span>
      {row.duration && <span className="process-meta">· {row.duration}</span>}
      <span className="process-meta">· {row.names.length} 次调用</span>
      {row.failed > 0 && <span className="error">{row.failed} 次失败</span>}
      <Chevron open={show} />
      {!show && <span className="process-digest">{digest.parts.slice(0, 3).map(p => `${p.group} ${p.count}`).join(" · ")}{digest.parts.length > 3 && " …"}</span>}
    </button>
    {digest.changes.length > 0 && <FileChanges changes={digest.changes} />}
    {row.plan && !row.plan.items && <div className="dim small">计划进度：{row.plan.done}/{row.plan.total}</div>}
    {row.plan?.items && <details className="step-list" open={show && row.plan.items.length <= 6}>
      <summary><Icon name="checklist" size={16} /><b>步骤</b> {row.plan.done}/{row.plan.total} 完成<Icon name="chevron" size={14} /></summary>
      <ol>{row.plan.items.map((item, i) => <li key={i}>
        {item.done ? <><Icon name="check" size={15} /><s>{item.text}</s></> : <><span className="dot dot-idle" />{item.text}</>}
      </li>)}</ol>
    </details>}
    {mounted && <div className="process-steps" hidden={!show} onClickCapture={() => choose(true)}>
      {steps.map((e, i) => {
        if (e.kind === "tools") return <ToolSegment key={e.steps[0].id} run={e} complete={row.phase !== "正在工作"} current={i === steps.length - 1} {...props} />;
        if (row.complete && e.kind === "assistant" && e.blocks[0]?.type === "text") return <ProgressNote key={e.id} sid={props.sid} block={e.blocks[0]} />;
        return <EntryView key={e.id} e={e} {...props} select={originals && originals.has(e) ? select : undefined} />;
      })}
    </div>}
  </div>;
});

function Thinking({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState<boolean>();
  const expanded = open ?? !!streaming;
  if (!text.trim()) return null;
  const heading = /^\s*(?:\*\*(.+?)\*\*|#{1,4} ([^\n]+))/.exec(text.slice(0, 160));
  const preview = heading?.[1] ?? heading?.[2] ?? text.replace(/\s+/g, " ").trim().slice(0, 60);
  return (
    <div className={`thinking${expanded ? " open" : ""}`}>
      <button className="link" aria-expanded={expanded} onClick={() => setOpen(!expanded)}>
        <Icon name="sparkle" size={15} /><span className="thinking-label">{streaming ? "思考中" : "思考"}</span>
        {!expanded && <span className="tool-sum">{preview}</span>}<Chevron open={expanded} />
      </button>
      {expanded && <div className="thinking-body"><Markdown text={text} streaming={streaming} /></div>}
    </div>
  );
}

function AssistantBlocks({ sid, blocks, results, tools, streaming, ts }: StepProps & { blocks: Array<Block | StreamBlock>; streaming?: boolean; ts?: string }) {
  return (
    <>
      {blocks.map((b: any, i) => {
        if (!b) return null;
        const kind = b.type ?? b.kind;
        if (kind === "text") return b.text?.trim() ? <Markdown key={i} text={b.text} streaming={streaming && i === blocks.length - 1} imageBase={imageBase(sid, b.imageSource)} files={b.files} /> : null;
        if (kind === "thinking") return b.redacted ? null : <Thinking key={i} text={b.text ?? ""} streaming={streaming && i === blocks.length - 1} />;
        if (kind === "toolCall") {
          const live = tools.get(b.id);
          const result = results.get(b.id);
          if (b.questions && b.name === "ask_question" && isAgySession(sid)) {
            return <QuestionRecord key={b.id} questions={b.questions} result={result}>
              <pre className="args">{prettyArgs(b.args)}</pre>
              {result && <FullText sid={sid} entryId={result.id} text={result.text} truncated={result.truncated} />}
            </QuestionRecord>;
          }
          return <ToolRow key={b.id || i} sid={sid} name={b.name || live?.name || "工具"} args={b.args ?? live?.args ?? ""} ts={ts} result={result} live={live} truncated={b.argsTruncated} />;
        }
        return null;
      })}
    </>
  );
}

function Collapsible({ label, text, className }: { label: string; text: string; className: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={className}>
      <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Chevron open={open} /> {label}
      </button>
      {open && <Markdown text={text} />}
    </div>
  );
}

function CopyReply({ entry }: { entry: Extract<Entry, { kind: "assistant" }> }) {
  const [state, setState] = useState("复制 Markdown");
  async function copy() {
    try {
      await navigator.clipboard.writeText(entry.blocks.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n\n"));
      setState("已复制");
    } catch {
      setState("请长按复制");
    }
    setTimeout(() => setState("复制 Markdown"), 1800);
  }
  return <button className="copy-reply" onClick={copy} aria-live="polite"><Icon name={state === "已复制" ? "check" : "copy"} size={14} />{state}</button>;
}

function MessageActions({ entry, select }: { entry: Entry; select: (e: Entry, anchor: HTMLElement) => void }) {
  const reply = entry.kind === "assistant" && entry.blocks.some((b) => b.type === "text" && b.text.trim()) ? entry : null;
  return <div className="message-actions">
    {reply?.model && <span className="reply-model">{reply.model}</span>}
    <button className="msg-meta" aria-label={`${entry.kind === "user" ? "提问" : "回复"}操作，${clock(entry.ts)}`} aria-haspopup="dialog"
      onClick={(ev) => select(entry, ev.currentTarget)}>
      <span className="time">{clock(entry.ts)}</span><Icon name="more" size={14} />
    </button>
    {reply && <CopyReply entry={reply} />}
  </div>;
}

const EntryView = memo(function EntryView({ sid, e, results, tools, select }: {
  sid: string; e: Entry; results: Map<string, ToolResult>; tools: Map<string, LiveTool>; select?: (e: Entry, anchor: HTMLElement) => void;
}) {
  switch (e.kind) {
    case "user":
      return (
        <div className="msg user" data-entry={e.id}>
          {e.images > 0 && <div className="pictures sent-pictures">
            {Array.from({ length: e.images }, (_, i) => <Picture key={i} number={i + 1}
              src={`api/sessions/${encodeURIComponent(sid)}/entries/${encodeURIComponent(e.id)}/images/${i}`} />)}
          </div>}
          {(e.text || !e.images) && <div className="bubble">{e.text.split(/(`[^`\n]+`|https?:\/\/\S+|[\w./-]{16,})/g).map((s, i) =>
            i % 2 ? <span className="identifier" key={i}>{s}</span> : s)}</div>}
          {select && <MessageActions entry={e} select={select} />}
        </div>
      );
    case "assistant":
      return (
        <div className="msg assistant">
          <AssistantBlocks sid={sid} blocks={e.blocks} results={results} tools={tools} ts={e.ts} />
          {e.stopReason === "aborted" && <div className="note">已停止</div>}
          {e.error && <div className="error-box">{e.error}</div>}
          {select && !e.blocks.some((b) => b.type === "toolCall") && <MessageActions entry={e} select={select} />}
        </div>
      );
    case "toolResult":
      return (
        <div className="msg assistant orphan">
          <ToolRow sid={sid} name={e.toolName} args="{}" result={e} />
        </div>
      );
    case "bash":
      return (
        <div className="msg user">
          <div className="bubble mono">
            $ {e.command}
            <FullText sid={sid} entryId={e.id} text={e.output} truncated={e.truncated} />
          </div>
        </div>
      );
    case "compaction":
      return <Collapsible className="sep" label={`上下文已压缩${e.tokensBefore ? `（之前 ${Math.round(e.tokensBefore / 1000)}k tokens）` : ""}`} text={e.summary} />;
    case "branchSummary":
      return <Collapsible className="sep" label="分支摘要" text={e.summary} />;
    case "custom":
      return <Collapsible className="sep" label={e.customType || "扩展消息"} text={e.text} />;
    case "model":
      return (
        <div className="sep">
          切换模型 {e.provider}/{e.modelId}
        </div>
      );
  }
}, (prev, next) => {
  // A running tool updates frequently. Only its own row needs the new map.
  if (prev.e !== next.e || prev.sid !== next.sid || prev.select !== next.select) return false;
  const { e } = next;
  return e.kind !== "assistant" || e.blocks.every((b) => b.type !== "toolCall" || (
    prev.results.get(b.id) === next.results.get(b.id) && prev.tools.get(b.id) === next.tools.get(b.id)
  ));
});

// ------------------------------------------------------------------ composer

function uuid(): string {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

type ReloadState = "pending" | "done" | { error: string } | null;

const Composer = memo(function Composer({ sid, running, imageInput, agy, bridge, starting, onSent, onReload, onQueue, restored, desktop, modelButton, chooseModel }: {
  desktop: boolean; modelButton?: React.ReactNode; chooseModel: () => void;
  sid: string; running: boolean; imageInput?: boolean; agy: boolean; bridge: boolean; starting: boolean; onSent: () => void; onQueue: (items: QueueItem[]) => void;
  onReload: (state: ReloadState) => void;
  restored: { text: string; replace?: string } | null;
}) {
  const canReload = useStore((s) => s.bySession.get(sid)?.canReload);
  const key = `hm.draft.${sid}`;
  const [text, setText] = useState(() => {
    try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
  });
  const slash = useCommandMenu(sid, text, setText);
  const { input } = slash;
  useEffect(() => {
    const node = input.current!;
    const save = () => {
      try {
        if (node.value) localStorage.setItem(key, node.value);
        else localStorage.removeItem(key);
      } catch { /* Private browsing may disable storage. */ }
    };
    let timer: number;
    const schedule = () => {
      clearTimeout(timer);
      timer = window.setTimeout(save, 180);
    };
    node.addEventListener("input", schedule);
    window.addEventListener("pagehide", save);
    return () => {
      clearTimeout(timer);
      node.removeEventListener("input", schedule);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [key]);
  const [receipt, setReceipt] = useState<{ id: string; title: string } | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [mode, setMode] = useState<"steer" | "followUp">("followUp");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [preparing, setPreparing] = useState(false);
  const [showHint, setShowHint] = useState(false);
  useEffect(() => {
    // Fill an empty box, or replace the guess shown while a rewind was confirmed.
    const value = input.current?.value ?? "";
    if (restored && !photos.length && (!value || value === restored.replace)) setText(restored.text);
  }, [restored]);
  const pending = useRef<{ id: string; text: string; photos: Photo[] } | null>(null);
  const unavailable = imageInput === false ? "当前模型不支持图片，请切换到支持图片的模型。" : "当前会话未启用图片。请在桌面 pi 空闲时手动执行 /reload，或重新打开会话。";
  const canSend = !starting && !busy && !preparing && Boolean(text.trim() || photos.length);
  const modes = bridge || agy;
  const prompt = starting ? "可以先写消息…" : !running ? "发消息…" : !modes ? "通过终端发送…" : mode === "followUp" ? "排队发送…" : "插入消息…";

  async function attach(files: File[]) {
    if (!files.length || busy || preparing) return;
    if (!imageInput) return setShowHint(true);
    if (photos.length + files.length > MAX_PHOTOS) return setErr(`一次最多发送 ${MAX_PHOTOS} 张图片`);
    setPreparing(true);
    setErr(null);
    try {
      // Large camera originals must not be decoded concurrently on the phone.
      const added: Photo[] = [];
      for (const file of files) added.push(await preparePhoto(file));
      setPhotos((prev) => [...prev, ...added]);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setPreparing(false);
    }
  }

  useLayoutEffect(() => {
    if (CSS.supports("field-sizing", "content")) return;
    const el = input.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  async function send() {
    const body = text.trim();
    if (!canSend) return;
    if (body === "/") return setErr("请选择一条命令");
    if (body === "/model") {
      if (photos.length) return setErr("请单独发送 /model，不能附图");
      if (!modelButton) return setErr("当前会话尚未连接模型服务");
      setText("");
      setErr(null);
      try { localStorage.removeItem(key); } catch { /* Storage is optional. */ }
      chooseModel();
      return;
    }
    const compact = !agy && /^\/compact(?:\s|$)/.test(body);
    const reload = !agy && body === "/reload";
    if (reload && (running || photos.length)) return setErr("请在 pi 空闲时单独发送 /reload，不能附图、插话或排队");
    if (reload && !canReload) return setErr("当前连接不支持重载。请点右上角终端，确认 pi 空闲且没有草稿后手动执行一次 /reload");
    if (photos.length && !imageInput) return setShowHint(true);
    // Reuse the id only for retries of the same text and attachments.
    if (!pending.current || pending.current.text !== body || pending.current.photos !== photos) {
      pending.current = { id: uuid(), text: body, photos };
    }
    const clientMessageId = pending.current.id;
    onReload(reload ? "pending" : null);
    setCompacting(compact);
    setBusy(true);
    setErr(null);
    try {
      const result = await api<{ ok: boolean; delivered?: string; notice?: string; queue?: QueueItem[]; pending?: boolean; result?: { uncertain?: boolean; delivered?: string } }>(`/api/sessions/${encodeURIComponent(sid)}/send`, {
        body: { text: body, images: photos.length ? photos : undefined, clientMessageId, deliverAs: modes && running ? mode : undefined },
      });
      if (reload && (result.delivered ?? result.result?.delivered) !== "reloaded") throw new Error("未确认 pi 重载完成，请查看终端。");
      if (!result.ok || result.pending || result.result?.uncertain) throw new Error("发送结果尚未确认，请先查看会话记录。");
      if (result.queue) onQueue(result.queue);
      const delivered = result.delivered ?? result.result?.delivered;
      if (delivered === "command") setReceipt({ id: clientMessageId, title: result.notice ?? "命令已提交" });
      else if (agy && delivered) setReceipt({ id: clientMessageId, title: delivered === "steer" ? "插话已送出" : "已发送给 AGY，未确认插话，可能仍在排队" });
      pending.current = null;
      setPhotos([]);
      if (input.current?.value === text) {
        setText("");
        try { localStorage.removeItem(key); } catch { /* Storage is optional. */ }
      }
      if (reload) onReload("done");
      else onSent();
    } catch (e: any) {
      const error = String(e.message ?? e);
      if (reload) onReload({ error });
      else setErr(error);
    } finally {
      setCompacting(false);
      setBusy(false);
    }
  }

  async function stop() {
    setErr(null);
    try {
      await api(`/api/sessions/${encodeURIComponent(sid)}/abort`, { body: {} });
    } catch (e: any) {
      setErr(String(e.message ?? e));
    }
  }

  return (
    <div className="composer">
      {receipt && <SentPill key={receipt.id} title={receipt.title} />}
      {compacting && <div className="processing" role="status">正在压缩上下文…</div>}
      {err && <div className="error-box small" role="alert">{err}</div>}
      {(showHint || photos.length > 0) && !imageInput && <div className="banner" role="status">
        {unavailable}
        {!photos.length && <button className="icon-btn" aria-label="关闭提示" onClick={() => setShowHint(false)}><Icon name="close" /></button>}
      </div>}
      {running && (
        <div className="modes">
          {modes && (
            <>
              <label>
                <input type="radio" checked={mode === "steer"} onChange={() => setMode("steer")} /> 插话
              </label>
              <label>
                <input type="radio" checked={mode === "followUp"} onChange={() => setMode("followUp")} /> 排队
              </label>
            </>
          )}
          <button className="btn danger" onClick={stop}>
            停止
          </button>
        </div>
      )}
      {(preparing || photos.length > 0) && <div className="pictures pending-pictures">
        {photos.map((photo, i) => <div className="photo-slot" key={i}>
          <Picture src={`data:${photo.mimeType};base64,${photo.data}`} number={i + 1} />
          <button className="remove-photo" disabled={busy} aria-label={`移除图片 ${i + 1}`} onClick={() => {
            setPhotos(photos.filter((_, j) => i !== j));
            pending.current = null;
            setErr(null);
          }}><Icon name="close" size={15} /></button>
        </div>)}
        {preparing && <span className="processing" role="status"><span className="spin" /> 处理图片…</span>}
      </div>}
      <div className="compose-row">
        <input hidden ref={picker} type="file" accept="image/*" multiple onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void attach(files);
        }} />
        <button className="icon-btn add-photo" aria-label="添加图片" title={imageInput ? "拍照或选择图片" : unavailable}
          disabled={starting || busy || preparing || photos.length >= MAX_PHOTOS}
          onClick={() => imageInput ? picker.current?.click() : setShowHint(true)}>
          <Icon name={desktop ? "attach" : "photo"} size={desktop ? 18 : 22} />
        </button>
        {desktop && <div className="compose-tools">
          <span className="engine"><AgentIcon kind={agy ? "antigravity" : "pi"} />{agy ? "Antigravity" : "pi"}</span>
          {modelButton}
          <span className="send-hint">⌘ / Ctrl ↵ 发送</span>
        </div>}
        {slash.menu}
        <textarea {...slash.editor} value={text} rows={1} aria-label="消息" autoCapitalize="off" placeholder={photos.length ? agy ? "默认发送：请看图。" : "添加说明（可选）" : prompt}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
            if (files.length) {
              e.preventDefault();
              void attach(files);
            }
          }}
          onKeyDown={(e) => {
            slash.keydown(e);
            if (!e.defaultPrevented && e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }} />
        <button className="send" aria-label="发送" disabled={!canSend} onClick={send}>
          {busy ? <span className="spin" /> : <Icon name={desktop ? "arrowUp" : "up"} size={20} />}
        </button>
      </div>
    </div>
  );
});

function SentPill({ title, preview }: { title: string; preview?: string }) {
  const [phase, setPhase] = useState<"in" | "out" | "gone">("in");
  useEffect(() => {
    const fade = setTimeout(() => setPhase("out"), 2600);
    const hide = setTimeout(() => setPhase("gone"), 3400);
    return () => { clearTimeout(fade); clearTimeout(hide); };
  }, []);
  if (phase === "gone") return null;
  return <div className={`steer-pill ${phase}`} role="status">
    <Icon name="check" size={15} />
    <span>{title}</span>
    {preview && <b>{preview}</b>}
  </div>;
}

// ------------------------------------------------------------------ page

function ConversationSkeleton() {
  return <div className="skeleton" role="status" aria-label="读取会话"><i /><i /><i /><i /></div>;
}

export default function SessionView({ sid, desktop, sidebar, toggleSidebar }: {
  sid: string; desktop: boolean; sidebar: boolean; toggleSidebar: () => void;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const fileTrigger = useRef<HTMLElement | null>(null);
  const previewAnchor = useRef<number | null>(null);
  const openFile = useCallback((url: string, trigger: HTMLElement) => {
    fileTrigger.current = trigger;
    previewAnchor.current = trigger.getBoundingClientRect().top;
    setPreview(url);
  }, []);
  const closeFile = useCallback(() => {
    const trigger = fileTrigger.current;
    if (trigger?.isConnected) {
      previewAnchor.current = trigger.getBoundingClientRect().top;
      trigger.focus({ preventScroll: true });
    }
    setPreview(null);
  }, []);
  const [renderer, setRenderer] = useState(() => loadedRenderer);
  useEffect(() => {
    if (loadedRenderer) return;
    void import("./Markdown").then((module) => {
      loadedRenderer = module.default;
      setRenderer(() => module.default);
    }).catch(() => {});
  }, []);
  const launch = useStore((s) => s.launches.get(sid));
  // A branch already has history; only a brand-new session waits for pi before loading.
  const starting = Boolean(launch && !launch.fork);
  const { d, loadOlder, reload, modelSelected, acceptQueue, cut } = useSession(sid, starting);
  const live = useStore((s) => s.bySession.get(sid) ?? null);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!starting) return;
    const timer = setTimeout(() => setSlow(true), 10_000);
    return () => clearTimeout(timer);
  }, [starting]);
  const tree = useStore((s) => s.tree);
  const listRef = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const reading = useRef(false);
  const [unread, setUnread] = useState(false);
  const lastId = d.entries.at(-1)?.id;
  const streaming = Boolean(d.stream);
  useEffect(() => {
    if (reading.current && (streaming || lastId)) setUnread(true);
  }, [lastId, streaming]);
  const pendingJump = useRef<string | null>(null);
  const anchor = useRef<{ node: HTMLElement | null; top: number; height: number } | null>(null);
  const [resuming, setResuming] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [choosingModel, setChoosingModel] = useState(false);
  const openModel = useCallback(() => setChoosingModel(true), []);
  const [agyModel, setAgyModel] = useState<Model | null>(null);
  const [modelReceipt, setModelReceipt] = useState<{ id: string; label: string } | null>(null);
  const [menu, setMenu] = useState<{ entry: Entry; leaf: string | null; anchor: HTMLElement } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Keep the composer mounted while pi replaces its bridge connection.
  const [reloadState, setReloadState] = useState<ReloadState>(null);
  const reloading = reloadState === "pending";
  const [restored, setRestored] = useState<{ text: string; replace?: string } | null>(null);
  const currentLeaf = useRef(d.leafId);
  currentLeaf.current = d.leafId;
  const select = useCallback((entry: Entry, anchor: HTMLElement) => setMenu({ entry, leaf: currentLeaf.current, anchor }), []);

  const treeSession = useMemo(() => {
    for (const p of tree?.projects ?? []) {
      const s = p.sessions.find((x) => x.id === sid);
      if (s) return { s, p };
    }
    return null;
  }, [tree, sid]);
  const agy = isAgySession(sid);
  const model = agy ? agyModel : d.run?.model;
  useEffect(() => { setAgyModel(null); }, [live?.address, live?.created]);
  const title = starting ? `${launch!.project} · 新会话` : treeSession?.s.title ?? d.title ?? live?.title ?? "会话";

  const running = Boolean(d.run?.running) || live?.status === "working";
  const status = d.run?.prompt ? "blocked" : running ? "working" : (live?.status ?? null);
  const active = running || status === "blocked" || streaming || d.tools.size > 0;
  const { rows, results } = useMemo(() => groupTurns(visibleEntries(d.entries), active), [d.entries, active]);
  const asking = agy && status === "blocked" && !d.loading && d.entries.slice().reverse().find((e) => e.kind !== "toolResult");
  const question = asking && asking.kind === "assistant" && asking.blocks.find((b) => b.type === "toolCall" && b.questions &&
    (!results.has(b.id) || results.get(b.id)?.pending));
  const historyRows = useMemo(() => rows.map((r, i) => r.kind === "process"
    ? <TurnProcess key={rows[i - 1]?.kind === "user" ? `turn:${rows[i - 1].id}` : r.id} sid={sid} row={r} results={results} tools={r.complete ? EMPTY.tools : d.tools} select={select} />
    : <EntryView key={r.id} sid={sid} e={r} results={results} tools={d.tools} select={select} />
  ), [sid, rows, results, d.tools, select]);
  const bottom = useCallback(() => {
    const el = listRef.current;
    reading.current = false;
    anchor.current = null;
    if (el) el.scrollTop = el.scrollHeight;
    setAway(false);
    setUnread(false);
  }, []);
  const previousTop = useRef(0);
  useLayoutEffect(() => {
    const trigger = fileTrigger.current, top = previewAnchor.current, el = listRef.current;
    previewAnchor.current = null;
    if (!desktop || !el || !trigger?.isConnected || top == null) return;
    const bounds = el.getBoundingClientRect();
    if (top < bounds.top || top > bounds.bottom) return;
    el.scrollTop += trigger.getBoundingClientRect().top - top;
    previousTop.current = el.scrollTop;
    reading.current = el.scrollHeight - el.scrollTop - el.clientHeight > 10;
    setAway(reading.current);
  }, [preview, desktop]);
  const canPage = !starting && !busy && !d.loading && !d.loadingOlder && !d.error && d.hasMore && d.entries.length > 0;
  const hasPrompt = useMemo(() => d.entries.some((e) => e.kind === "user"), [d.entries]);
  const earlier = useCallback(() => {
    const el = listRef.current;
    if (!el || !canPage || anchor.current || pendingJump.current) return;
    // A process or an orphaned tool can be regrouped when its prompt arrives.
    const node = el.querySelector<HTMLElement>(".msg.user[data-entry]") ?? el.querySelector<HTMLElement>(".msg:not(.orphan), .sep");
    anchor.current = { node, top: node?.offsetTop ?? 0, height: el.scrollHeight };
    void loadOlder();
  }, [canPage, loadOlder]);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el || !anchor.current || d.loadingOlder) return;
    const { node, top, height } = anchor.current;
    anchor.current = null;
    if (reading.current && !d.error) el.scrollTop += node?.isConnected ? node.offsetTop - top : el.scrollHeight - height;
    previousTop.current = el.scrollTop;
  }, [d.entries, d.loadingOlder, d.error]);
  // A collapsed first page may have neither a prompt nor enough height to generate a scroll event.
  useLayoutEffect(() => {
    const el = listRef.current!;
    const follow = () => {
      if (!reading.current && !anchor.current) {
        el.scrollTop = el.scrollHeight;
        previousTop.current = el.scrollTop;
      }
      if (canPage && el.clientHeight && (!hasPrompt || el.scrollHeight <= el.clientHeight + 10 || el.scrollTop <= 0)) earlier();
    };
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    follow();
    return () => observer.disconnect();
  }, [canPage, hasPrompt, earlier]);
  const updatePosition = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    reading.current = distance > 10;
    setAway(reading.current);
    if (!reading.current) setUnread(false);
  }, []);
  const onScroll = () => {
    updatePosition();
    const el = listRef.current!;
    const upwards = el.scrollTop < previousTop.current;
    previousTop.current = el.scrollTop;
    if (upwards && reading.current && el.scrollTop < Math.min(420, el.clientHeight / 2)) earlier();
  };
  const keepDisclosure = (e: React.MouseEvent) => {
    if ((e.target as Element).closest("button[aria-expanded]")) {
      // Inspect an expanded tool or thought in place, even when it fills the viewport.
      reading.current = true;
      requestAnimationFrame(updatePosition);
    }
  };

  // ---- overview: every prompt, including pages not loaded yet
  const [serverTurns, setServerTurns] = useState<Turn[]>([]);
  useEffect(() => {
    if (starting || !d.hasMore) return;
    const request = new AbortController();
    api<{ turns: Turn[] }>(`/api/sessions/${encodeURIComponent(sid)}/turns`, { signal: request.signal }).then((r) => setServerTurns(r.turns), () => {});
    return () => request.abort();
  }, [sid, starting, d.version, d.hasMore]);
  const turns = useMemo(() => {
    const users = d.entries.flatMap((e) => e.kind === "user" ? [{ id: e.id, ts: e.ts, text: e.text.replace(/\s+/g, " ").trim().slice(0, 160) }] : []);
    if (!d.hasMore) return users;
    const loaded = new Set(users.map((u) => u.id));
    const first = d.entries[0]?.ts ?? "";
    return [...serverTurns.filter((t) => !loaded.has(t.id) && t.ts < first), ...users];
  }, [d.entries, d.hasMore, serverTurns]);
  const [currentTurn, setCurrentTurn] = useCurrentTurn(listRef, d.entries);
  const showTurn = useCallback((id: string, smooth = false) => {
    const el = listRef.current;
    const node = el?.querySelector<HTMLElement>(`.msg.user[data-entry="${CSS.escape(id)}"]`);
    if (!el || !node) return false;
    reading.current = true;
    anchor.current = null;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: node.offsetTop - 14, behavior: smooth && !still ? "smooth" : "auto" });
    setCurrentTurn(id);
    return true;
  }, []);
  const jumpTo = useCallback((id: string, smooth: boolean) => {
    if (showTurn(id, smooth)) { pendingJump.current = null; return; }
    pendingJump.current = id;
    void loadOlder(id);
  }, [showTurn, loadOlder]);
  useLayoutEffect(() => {
    const id = pendingJump.current;
    if (!id || d.loadingOlder) return;
    if (d.error || showTurn(id, false) || !d.hasMore) pendingJump.current = null;
    else void loadOlder(id);
  }, [d.entries, d.loadingOlder, d.error]);

  // ---- message bubble: rewind or branch
  function menuFor(entry: Entry, leaf: string | null) {
    const lastReply = d.entries.slice().reverse().find((e) => e.kind === "user" || e.kind === "assistant");
    const previous = entry.kind === "assistant" && entry.id === lastReply?.id;
    const note = !live ? "会话未运行，请先继续会话" : active || d.queue.length ? "请等这一轮结束、队列清空" :
      !leaf || leaf !== d.leafId || d.error ? "会话刚有变化，请重新选择" : !agy && !live.branchActions ? "请在电脑端 pi 空闲时执行 /reload 后刷新" : "";
    const undo = agy ? "AGY 会删除之后的记录，无法找回；需要保留就先分支。" : "电脑端同步回退，可用 /tree 找回。";
    const rewind: MenuAction = previous
      ? { key: "rewind", label: "撤回这一轮", hint: "提问回到输入框", confirm: { title: "撤回最后一轮？", text: undo, ok: "撤回" } }
      : entry.kind === "user"
        ? { key: "rewind", label: "从这里重写", hint: "回到这条提问之前", confirm: { title: "回到这条提问之前？", text: `提问会放回输入框。${undo}`, ok: "回退" } }
        : { key: "rewind", label: "回退到这里", hint: "保留这条回复", confirm: { title: "回退到这条回复？", text: `之后的对话会移出上下文。${undo}`, ok: "回退" } };
    const fork: MenuAction = { key: "fork", label: "从这里分支",
      hint: entry.kind === "user" ? "提问放进新分支，留在当前会话" : "另建会话，留在当前对话" };
    // pi keeps no file for a branch with nothing before its first prompt.
    return { previous, note, actions: !agy && entry.id === turns[0]?.id ? [rewind] : [rewind, fork] };
  }

  async function run(key: MenuAction["key"]) {
    if (!menu || busy) return;
    const { entry, leaf } = menu;
    const { previous } = menuFor(entry, leaf);
    const forking = key === "fork";
    const users = d.entries.flatMap((e, i) => e.kind === "user" ? [{ e, i }] : []);
    const prompt = forking ? null : previous ? users.at(-1) : entry.kind === "user" ? users.find((u) => u.e.id === entry.id) : null;
    const guess = prompt?.e.kind === "user" && !prompt.e.truncated ? prompt.e.text : "";
    setActionErr(null);
    setBusy(forking ? "正在创建分支…" : "正在回退…");
    if (!forking) {
      // Show the result at once; the reload after the reply confirms it or puts it back.
      setMenu(null);
      cut(prompt ? prompt.i : d.entries.findIndex((e) => e.id === entry.id) + 1);
      if (guess) setRestored({ text: guess });
      bottom();
    }
    try {
      const r = await api<{ sessionId?: string; draft?: string; terminalDraft?: boolean }>(
        `/api/sessions/${encodeURIComponent(sid)}/entries/${encodeURIComponent(entry.id)}/branch`,
        { body: { action: key, leafId: leaf, previous: !forking && previous } });
      if (forking) {
        if (!r.sessionId || r.sessionId === sid) throw new Error("未确认新分支，请先查看会话列表");
        try { if (r.draft) localStorage.setItem(`hm.draft.${r.sessionId}`, r.draft); } catch { /* Private mode. */ }
        if (!agy) trackLaunch(r.sessionId, treeSession?.p.name || "分支", undefined, true);
        void loadTree();
        toast({ title: "已创建分支", body: r.terminalDraft ? "点此打开，草稿在新终端中" : "点此打开新会话", url: sessionHref(r.sessionId) });
        return;
      }
      forgetTail(sid);
      if ((r.draft ?? "") !== guess) setRestored({ text: r.draft ?? "", replace: guess });
      if (r.terminalDraft) setActionErr("提问留在 AGY 终端输入框里，请在终端发送或清空");
      await reload(true);
      bottom();
    } catch (e) {
      const error = (e as Error).message;
      const terminal = forking && e instanceof ApiError && e.code === "AGY_FORK" && e.terminal;
      if (terminal) toast({ title: "分支需要确认", body: `点此检查新终端 ${terminal}`, url: terminalHref(terminal) });
      setActionErr(error);
      if (guess) setRestored({ text: "", replace: guess });
      if (!forking) void reload(true);
    } finally {
      setBusy(null);
      setMenu(null);
    }
  }

  async function resume() {
    setResuming(true);
    setActionErr(null);
    try {
      await api(`/api/sessions/${encodeURIComponent(sid)}/resume`, { body: {} });
    } catch (e: any) {
      setActionErr(String(e.message ?? e));
    } finally {
      setResuming(false);
    }
  }

  const modelWait = !agy ? "" : busy || (status === "blocked" ? "AGY 正在等待确认，请先处理终端中的提示。"
    : active ? "AGY 正在回复，空闲后会自动加载模型列表。" : "");
  const modelButton = (agy ? !!live : live?.bridge || d.run?.model) && (
    <button className="model-chip" onClick={openModel} aria-label="切换模型" aria-haspopup="dialog" aria-expanded={choosingModel}>
      <span className="model-name">{model?.name || model?.id || "选择模型"}</span>
      <span className="model-caret" aria-hidden="true" />
    </button>
  );
  const recap = turns.find(t => t.id === currentTurn) ?? turns.at(-1);
  return (
    <OpenFile.Provider value={openFile}>
    <div className="page session-page">
      <header className="bar">
        {desktop ? <button className="icon-btn" aria-label={sidebar ? "收起侧栏" : "展开侧栏"} aria-expanded={sidebar} onClick={toggleSidebar}>
          <Icon name="sidebar" size={19} />
        </button> : <button className="icon-btn" aria-label="返回" onClick={() => (history.length > 1 ? history.back() : go("#/"))}>
          <Icon name="chevron" className="back" size={21} />
        </button>}
        {desktop && <>
          <StatusDot status={status} running={!!live} />
          {treeSession && <span className="crumb">{treeSession.p.name}</span>}
        </>}
        <div className="bar-title">
          <div className="t">{title}</div>
          <div className="s">
            {!desktop && <StatusDot status={status} running={Boolean(live)} />}
            {!desktop && agy && <span className="agy-label">AGY</span>}
            {!desktop && treeSession?.p.name && <span className="session-project">{treeSession.p.name}</span>}
            {launch ? (launch.error ? "未能启动" : "正在启动 pi…") : live ? (status ? STATUS_TEXT[status] : "运行中") : tree ? "未运行" : "连接中"}
            {d.loading && d.entries.length > 0 && <span className="spin" aria-label="正在同步" />}
            {!launch && !agy && live && !live.bridge && <span className="dim"> · 重开会话可启用实时流</span>}
            {!desktop && modelButton}
          </div>
        </div>
        {desktop && treeSession?.s.parent && <span className="session-tag"><Icon name="fork" size={14} />分支</span>}
        {desktop && agy && status === "blocked" && modelButton}
        {desktop && <span className="session-tag"><AgentIcon kind={agy ? "antigravity" : "pi"} />{agy ? "AGY" : "pi"}</span>}
        {live && (
          <a className="icon-btn" href={terminalHref(live.address)} title="终端">
            <Icon name="terminal" size={21} />
          </a>
        )}
      </header>
      {d.run?.prompt && (
        <div className="banner">
          需要在终端里回答{d.run.prompt.title ? `：${d.run.prompt.title}` : ""}
          {live && (
            <a className="btn" href={terminalHref(live.address)}>
              打开终端
            </a>
          )}
        </div>
      )}
      {busy && !menu && <div className="banner" role="status">{busy}</div>}
      {actionErr && <div className="error-box small">{actionErr}</div>}
      {desktop && recap && <button className="recap" title="定位到本轮提问" onClick={() => jumpTo(recap.id, true)}>
        <Icon name="clock" size={15} /><b>对话概览</b><span>{turns.length} 轮</span>
        <span className="recap-text">{recap.text || "图片提问"}</span>
        <Icon name="up" size={13} />
      </button>}
      <div className="transcript">
        <div className="chat" ref={listRef} onScroll={onScroll} aria-busy={d.loadingOlder}>
          <div className="messages" onClickCapture={keepDisclosure}>
            {starting ? <div className="empty chat-empty" role="status">
              {!launch!.error && <span className="spin" />}
              {launch!.error || (slow ? "连接比平时慢，请检查终端。草稿会保留。" : "可以先写消息，连接后再发送")}
              {live && slow && <a className="btn" href={terminalHref(live.address)}>检查终端</a>}
            </div> : d.loading && !d.entries.length && <ConversationSkeleton />}
            {d.error && (
              <div className="error-box">
                {d.error}{" "}
                <button className="link" onClick={() => void reload()}>重试</button>
              </div>
            )}
            {!d.loading && !d.error && !d.entries.length && !running && !d.stream && (
              <div className="empty chat-empty"><Icon name="chat" size={24} />{agy ? "暂无可显示的 AGY 消息" : live ? "发送第一条消息" : "暂无会话记录"}</div>
            )}
            <RendererContext.Provider value={renderer}>
              {historyRows}
              {d.stream && (
                <div className="msg assistant streaming">
                  <AssistantBlocks sid={sid} blocks={d.stream.blocks} results={results} tools={d.tools} streaming />
                  {!d.stream.blocks.some((b) => b?.text?.trim() || b?.kind === "toolCall") && <span className="spin" />}
                </div>
              )}
            </RendererContext.Provider>
            {running && !d.stream && d.tools.size === 0 && <div className="typing" role="status" aria-label="正在回复"><i /><i /><i /></div>}
          </div>
        </div>
        {d.loadingOlder && <div className="history-loading" role="status"><span className="spin" />加载更早的消息…</div>}
        {away && <button className="jump" aria-label="回到最新消息" onClick={bottom}>{unread && "有新消息"}<Icon name="up" size={16} /></button>}
        {!starting && <TurnRail turns={turns} current={currentTurn} onPreview={showTurn} onJump={jumpTo} />}
      </div>
      {d.queue.length > 0 && <QueuedMessages sid={sid} items={d.queue} running={running} connected={!!live?.bridge} onQueue={acceptQueue} />}
      {reloading && <div className="processing pad" role="status"><span className="spin" /> 正在重载 pi…</div>}
      {reloadState && typeof reloadState === "object" && <div className="error-box small" role="alert">{reloadState.error}</div>}
      <div className="steer-pills" aria-live="polite">
        {d.run?.steers?.map((s) => <SentPill key={s.id} title="插话已送出" preview={s.text || `${s.images} 张图片`} />)}
        {modelReceipt && <SentPill key={modelReceipt.id} title="模型已切换" preview={modelReceipt.label} />}
        {reloadState === "done" && <SentPill title="pi 已重载" />}
      </div>
      {agy && live && status === "blocked" ? (
        question && question.type === "toolCall" ? <QuestionPanel key={question.id} sid={sid} address={live.address} /> :
          <div className="banner">AGY 等待操作<a className="btn" href={terminalHref(live.address)}>打开终端</a></div>
      ) : live || launch || reloading ? <Composer sid={sid} desktop={desktop} modelButton={modelButton} chooseModel={openModel} restored={restored} running={running} agy={agy} starting={!!launch || busy !== null} bridge={!agy && !!live?.bridge} imageInput={agy || (live?.bridge ? d.run?.model?.imageInput : undefined)} onSent={bottom} onReload={setReloadState} onQueue={acceptQueue} /> : !d.loading && tree && (
        <div className="resume"><span>会话未运行</span><button className="btn primary" disabled={resuming} onClick={resume}>{resuming ? "启动中…" : "继续会话"}</button></div>
      )}
      {menu && (() => {
        const { note, actions } = menuFor(menu.entry, menu.leaf);
        return <MessageMenu anchor={menu.anchor} side={menu.entry.kind === "user" ? "end" : "start"} note={note} actions={actions}
          busy={busy} onRun={(key) => void run(key)} onClose={() => setMenu(null)} />;
      })()}
      {choosingModel && <ModelPicker sid={sid} current={model ?? null} wait={modelWait} onClose={() => setChoosingModel(false)}
        onCurrent={agy ? setAgyModel : undefined} onSelected={(selected, previous) => {
          if (agy) setAgyModel(selected);
          else modelSelected(selected, previous);
          setModelReceipt({ id: uuid(), label: `${selected.provider} / ${selected.id}` });
        }} />}
    </div>
    {preview && renderer && <FilePreview key={preview} url={preview} desktop={desktop} render={renderer} close={closeFile} />}
    </OpenFile.Provider>
  );
}
