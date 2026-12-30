import type { Entry, LiveTool } from "./types";

type Assistant = Extract<Entry, { kind: "assistant" }>;
type Result = Extract<Entry, { kind: "toolResult" }>;
type Calls = { steps: Entry[]; names: string[]; failed: number };
export type ToolRun = Calls & { kind: "tools"; id: string };
export type ProcessRow = Calls & {
  kind: "process"; id: string; complete: boolean; duration: string;
  plan?: { done: number; total: number; items?: { text: string; done: boolean }[] };
};

export function toolKind(name: string) {
  switch (name.toLowerCase()) {
    case "bash": case "run_command": case "shell": case "exec_command":
      return { icon: "command", label: "运行", group: "命令", verb: "运行" } as const;
    case "read": case "read_file": case "view_file":
      return { icon: "document", label: "读取", group: "读取", verb: "读取" } as const;
    case "edit": case "edit_file": case "apply_patch": case "replace_file_content": case "multi_replace_file_content":
      return { icon: "pencil", label: "编辑", group: "编辑", verb: "编辑" } as const;
    case "write": case "write_file": case "write_to_file":
      return { icon: "pencil", label: "写入", group: "写入", verb: "写入" } as const;
    case "grep": case "grep_search": case "find": case "find_by_name": case "search": case "code_search":
      return { icon: "search", label: "搜索", group: "搜索", verb: "搜索" } as const;
    case "ls": case "list_dir": return { icon: "tree", label: "目录", group: "目录", verb: "查看" } as const;
    case "web_search": case "search_web": case "read_url_content": case "web_fetch":
      return { icon: "globe", label: "网页", group: "网页", verb: "访问" } as const;
    case "schedule": case "schedule_task": return { icon: "clock", label: "定时", group: "任务", verb: "定时" } as const;
    case "update_steps": case "update_plan": return { icon: "checklist", label: "计划", group: "计划", verb: "更新" } as const;
    case "manage_task": return { icon: "activity", label: "任务", group: "任务", verb: "管理" } as const;
    case "command_status": return { icon: "activity", label: "查看", group: "任务", verb: "查看" } as const;
    case "subagent": case "invoke_subagent": case "manage_subagents": case "swarm":
      return { icon: "fork", label: "子任务", group: "任务", verb: "启动" } as const;
    case "ask_question": return { icon: "chat", label: "提问", group: "提问", verb: "提问" } as const;
    case "send_message": case "post_message":
      return { icon: "chat", label: "消息", group: "消息", verb: "发送" } as const;
    default: return { icon: "spaces", label: name || "工具", group: "其他", verb: name || "调用" } as const;
  }
}

export function parseArgs(args: string) {
  try { return JSON.parse(args); } catch { return null; }
}

export function toolSummary(name: string, args: string): { text: string; range?: string; code?: boolean } {
  const a = parseArgs(args);
  if (!a || typeof a !== "object") return { text: args.startsWith("{") ? "" : args.slice(0, 120) };
  const { icon } = toolKind(name);
  const path = a.path ?? a.Path ?? a.TargetFile ?? a.AbsolutePath ?? a.file_path;
  if ((icon === "document" || icon === "pencil") && typeof path === "string") {
    const start = Number(a.offset ?? a.StartLine ?? (a.limit ? 1 : 0));
    const end = Number(a.EndLine ?? (start + Number(a.limit) - 1));
    const range = start > 0 && Number.isSafeInteger(start) ? `:${start}${end > start && Number.isSafeInteger(end) ? `–${end}` : ""}` : "";
    return { text: path.split(/[\\/]/).at(-1) || path, range, code: true };
  }
  const firstLine = (...values: unknown[]) => values.find((x): x is string => typeof x === "string" && !!x.trim())?.trim().split("\n", 1)[0].slice(0, 160);
  const description = firstLine(a.toolSummary, a.description, a.Description);
  if (description) return { text: description };
  const code = firstLine(a.command, a.CommandLine, a.pattern);
  if (code) return { text: code, code: true };
  return { text: firstLine(a.query, a.Query, path, a.DirectoryPath, a.title, a.Action, a.prompt, a.Prompt, a.text, a.Message) ?? "" };
}

export function duration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return "<1 秒";
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分${seconds % 60 ? ` ${seconds % 60} 秒` : ""}`;
}

// A plan is a snapshot, not the number of tools that returned successfully.
function planProgress(args: string) {
  const a = parseArgs(args);
  const raw = a?.steps ?? a?.plan;
  const steps = typeof raw === "string" ? parseArgs(raw) : raw;
  if (!Array.isArray(steps) || !steps.length || !steps.every((s) => typeof s?.status === "string")) return;
  const items = steps.map(s => ({ text: s.step ?? s.title ?? s.description ?? s.text, done: s.status === "done" || s.status === "completed" }));
  return { done: items.filter(s => s.done).length, total: steps.length,
    ...(items.every(s => typeof s.text === "string" && s.text.trim()) ? { items } : {}) };
}

// Short live runs stay inline. A long run keeps just the latest active tool below its summary.
export function collapsedSteps(run: ToolRun, complete: boolean, results: Map<string, Result>, tools: Map<string, LiveTool>) {
  if (complete) return [];
  if (run.names.length < 4) return null;
  for (let i = run.steps.length - 1; i >= 0; i--) {
    const e = run.steps[i];
    if (e.kind === "toolResult" && e.pending) return [e];
    const b = e.kind === "assistant" && e.blocks[0];
    if (b && b.type === "toolCall" && (tools.has(b.id) || results.get(b.id)?.pending)) return [e];
  }
  return [];
}

// Group at visible narration, including text and calls mixed in the same message.
export function groupSteps(steps: Entry[], results: Map<string, Result>, complete = true) {
  const rows: (Entry | ToolRun)[] = [];
  let run: ToolRun | null = null;
  function addCall(e: Entry, id: string, name: string, result?: Result) {
    run ??= { kind: "tools", id: "", steps: [], names: [], failed: 0 };
    // Anchor history at the last call (pagination), live runs at the first (appends).
    if (complete || !run.id) run.id = `tools:${id || e.id}`;
    run.steps.push(e);
    run.names.push(name);
    if (result?.isError) run.failed++;
  }
  function flush() {
    if (!run) return;
    if (!complete || run.names.length > 1) rows.push(run);
    else rows.push(...run.steps);
    run = null;
  }
  for (const e of steps) {
    if (e.kind === "toolResult") {
      addCall(e, e.toolCallId, e.toolName, e);
    } else if (e.kind === "assistant" && (complete || e.blocks.some((b) => b.type === "toolCall"))) {
      e.blocks.forEach((b, i) => {
        if (b.type !== "toolCall" && (!b.text.trim() || (b.type === "thinking" && b.redacted))) return;
        const part = e.blocks.length === 1 ? e : { ...e, id: `${e.id}:${i}`, blocks: [b] };
        if (b.type === "toolCall" && b.questions) {
          flush();
          rows.push(part);
        } else if (b.type === "toolCall") addCall(part, b.id, b.name, results.get(b.id));
        else if (complete && b.type === "thinking" && run && e.stopReason === "toolUse") run.steps.push(part);
        else {
          flush();
          rows.push(part);
        }
      });
    } else {
      flush();
      rows.push(e);
    }
  }
  flush();
  return rows;
}

function isReport(e: Entry | undefined): e is Assistant {
  return e?.kind === "assistant" && (!e.stopReason || e.stopReason === "stop") && !e.error &&
    !e.blocks.some((b) => b.type === "toolCall") && e.blocks.some((b) => b.type === "text" && b.text.trim());
}

export function groupTurns(entries: Entry[], active: boolean) {
  const results = new Map<string, Result>();
  const loaded = new Set<string>();
  for (const e of entries) {
    if (e.kind === "toolResult") results.set(e.toolCallId, e);
    if (e.kind === "assistant") for (const b of e.blocks) if (b.type === "toolCall") loaded.add(b.id);
  }

  const rows: (Entry | ProcessRow)[] = [];
  let turn: Entry[] = [];
  function flush(live: boolean) {
    const steps = turn;
    turn = [];
    const last = steps.at(-1);
    const report = !live && isReport(last) ? last : null;
    const names: string[] = [];
    let failed = 0;
    let plan: ProcessRow["plan"];
    for (const e of steps) {
      if (e.kind === "toolResult") {
        names.push(e.toolName); // Its call is on an earlier page.
        if (e.isError) failed++;
      }
      if (e.kind === "assistant") for (const b of e.blocks) if (b.type === "toolCall") {
        names.push(b.name);
        const r = results.get(b.id);
        if (r?.isError) failed++;
        else if (r && !r.pending && (b.name === "update_steps" || b.name === "update_plan")) plan = planProgress(b.args);
      }
    }
    if (!names.length) {
      rows.push(...steps);
      return;
    }
    const prompt = rows.at(-1);
    const elapsed = report && prompt?.kind === "user" ? duration(Date.parse(report.ts) - Date.parse(prompt.ts)) : "";
    if (report) {
      steps.pop();
      const thinking = report.blocks.filter((b) => b.type === "thinking" && !b.redacted && b.text.trim());
      if (thinking.length) steps.push({ ...report, blocks: thinking });
    }
    rows.push({ kind: "process", id: report ? `process:${report.id}` : `trail:${steps[0].id}`,
      steps, names, failed, complete: !!report, duration: elapsed, plan });
    if (report) rows.push({ ...report, blocks: report.blocks.filter((b) => b.type === "text") });
  }

  for (const e of entries) {
    if (e.kind === "toolResult" && loaded.has(e.toolCallId)) continue;
    if (e.kind === "assistant" && (e.error || ["aborted", "error", "length"].includes(e.stopReason ?? ""))) {
      flush(true);
      rows.push(e);
    } else if (e.kind === "assistant" || e.kind === "toolResult" || e.kind === "compaction") {
      turn.push(e);
    } else {
      flush(false);
      rows.push(e);
    }
  }
  flush(active);
  return { rows, results };
}

export type Change = { path: string; name: string; added: number; removed: number; exact: boolean };
export type Digest = { parts: { group: string; lines: string[]; count: number }[]; changes: Change[] };

const callPath = (a: any): string => [a?.path, a?.Path, a?.file_path, a?.TargetFile, a?.AbsolutePath].find((x): x is string => typeof x === "string" && !!x) ?? "";

function textLines(s: string): string[] {
  const lines = s.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

// Whole-line counts after dropping the unchanged head and tail. Large replacements are approximated.
export function lineChanges(oldText: string, newText: string): { added: number; removed: number; exact: boolean } {
  const a = oldText ? textLines(oldText) : [], b = newText ? textLines(newText) : [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const removed = a.length - head - tail, added = b.length - head - tail;
  if (removed * added > 250000) return { added, removed, exact: false };
  const dp = new Uint32Array(added + 1);
  for (let i = 1; i <= removed; i++) {
    let diag = 0;
    for (let j = 1; j <= added; j++) {
      const up = dp[j];
      dp[j] = a[head + i - 1] === b[head + j - 1] ? diag + 1 : Math.max(dp[j], dp[j - 1]);
      diag = up;
    }
  }
  const common = dp[added];
  return { added: added - common, removed: removed - common, exact: true };
}

function patchChanges(patch: string): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}

export function changedFiles(args: string, name: string): Change[] {
  const a = parseArgs(args);
  if (!a || typeof a !== "object" || a.__truncated) return [];
  const path = callPath(a);
  const rows: { path: string; added: number; removed: number; exact?: boolean }[] = [];
  if (typeof a.patch === "string" || name.toLowerCase() === "apply_patch" && typeof a.input === "string") {
    const patch = String(a.patch ?? a.input);
    const chunks = patch.split(/^(?=\*\*\* (?:Add|Update|Delete) File: )/m);
    if (chunks.length > 1) for (const c of chunks) {
      const p = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(c)?.[1]?.trim();
      if (p) rows.push({ path: p, ...patchChanges(c) });
    } else if (path) rows.push({ path, ...patchChanges(patch) });
  } else if (Array.isArray(a.edits) && path) {
    for (const e of a.edits) if (e && typeof e.oldText === "string" && typeof e.newText === "string") rows.push({ path, ...lineChanges(e.oldText, e.newText) });
  } else if (typeof a.oldText === "string" && typeof a.newText === "string" && path) {
    rows.push({ path, ...lineChanges(a.oldText, a.newText) });
  } else if (typeof a.Target === "string" && typeof a.Replacement === "string" && path) {
    rows.push({ path, ...lineChanges(a.Target, a.Replacement) });
  } else if (typeof a.ReplacementChunks === "string" || Array.isArray(a.ReplacementChunks)) {
    const chunks = typeof a.ReplacementChunks === "string" ? parseArgs(a.ReplacementChunks) : a.ReplacementChunks;
    if (Array.isArray(chunks) && path) for (const e of chunks) {
      if (e && typeof e.TargetContent === "string" && typeof e.ReplacementContent === "string") rows.push({ path, ...lineChanges(e.TargetContent, e.ReplacementContent) });
    }
  } else if (name.toLowerCase() === "write" && typeof a.content === "string" && path) {
    rows.push({ path, added: textLines(a.content).length, removed: 0, exact: true });
  } else if (name.toLowerCase() === "write_file" && typeof a.Content === "string" && path) {
    rows.push({ path, added: textLines(a.Content).length, removed: 0, exact: true });
  }
  const merged = new Map<string, Change>();
  for (const r of rows) {
    const c = merged.get(r.path) ?? { path: r.path, name: r.path.split(/[\\/]/).at(-1) || r.path, added: 0, removed: 0, exact: r.exact !== false };
    c.added += r.added;
    c.removed += r.removed;
    c.exact = c.exact && r.exact !== false;
    merged.set(r.path, c);
  }
  return [...merged.values()];
}

export function summarize(steps: Entry[], results: Map<string, Result>): Digest {
  const parts = new Map<string, { count: number; names: Map<string, string> }>();
  const changes = new Map<string, Change>();
  const note = (name: string, argPath = "", change?: Change) => {
    const { group } = toolKind(name);
    const p = parts.get(group) ?? { count: 0, names: new Map() };
    p.count++;
    if (argPath) {
      const label = argPath.split(/[\\/]/).at(-1) || argPath;
      p.names.set(label, argPath);
    }
    parts.set(group, p);
    if (change) {
      const c = changes.get(change.path) ?? { ...change, added: 0, removed: 0 };
      c.added += change.added; c.removed += change.removed; c.exact = c.exact && change.exact;
      changes.set(change.path, c);
    }
  };
  for (const e of steps) {
    if (e.kind === "toolResult") { note(e.toolName); continue; }
    if (e.kind !== "assistant") continue;
    for (const b of e.blocks) {
      if (b.type !== "toolCall") continue;
      const { group } = toolKind(b.name);
      const editing = group === "编辑" || group === "写入";
      const argPath = callPath(parseArgs(b.args));
      const r = results.get(b.id);
      const change = editing && !b.argsTruncated && r && !r.isError && !r.pending ? changedFiles(b.args, b.name)[0] : undefined;
      note(b.name, group === "读取" || editing || group === "目录" ? argPath : "", change);
    }
  }
  const order = ["编辑", "写入", "命令", "读取", "搜索", "目录", "网页", "任务", "计划", "提问", "消息", "其他"];
  return {
    parts: order.filter(g => parts.has(g)).map(g => {
      const p = parts.get(g)!;
      return { group: g, count: p.count, lines: [...p.names.keys()].slice(0, 3) };
    }),
    changes: [...changes.values()],
  };
}

export type CallGroup = {
  kind: "cluster"; id: string; icon: ReturnType<typeof toolKind>["icon"]; verb: string; count: number;
  names: string[]; steps: Entry[]; failed: number; running: boolean; durationMs: number;
};

// Adjacent calls of the same kind read better as one line: "读取 5 个文件".
export function clusterCalls(steps: Entry[], results: Map<string, Result>, tools: Map<string, LiveTool>): (Entry | CallGroup)[] {
  const out: (Entry | CallGroup)[] = [];
  let current: CallGroup | null = null;
  const flush = () => {
    if (!current) return;
    if (current.count > 1) out.push(current);
    else out.push(...current.steps);
    current = null;
  };
  for (const e of steps) {
    if (e.kind === "assistant" && e.blocks[0]?.type === "thinking") { flush(); out.push(e); continue; }
    const c = e.kind === "toolResult" ? { name: e.toolName, args: "", id: e.toolCallId, result: e }
      : e.kind === "assistant" && e.blocks[0]?.type === "toolCall"
        ? { name: e.blocks[0].name, args: e.blocks[0].args, id: e.blocks[0].id, result: results.get(e.blocks[0].id) } : null;
    if (!c) { flush(); out.push(e); continue; }
    const info = toolKind(c.name);
    if (!current || current.icon !== info.icon || current.verb !== info.verb) {
      flush();
      current = { kind: "cluster", id: `cluster:${c.id || e.id}`, icon: info.icon, verb: info.verb, count: 0, names: [], steps: [], failed: 0, running: false, durationMs: 0 };
    }
    const r = c.result;
    current.steps.push(e);
    current.count++;
    if (tools.has(c.id) || r?.pending) current.running = true;
    if (r?.isError) current.failed++;
    if (r?.durationMs) current.durationMs = Math.max(current.durationMs, r.durationMs);
    const summary = toolSummary(c.name, c.args);
    const name = summary.text.split("\n")[0].trim();
    if (name && !current.names.includes(name) && current.names.length < 3) current.names.push(name);
  }
  flush();
  return out;
}

const digestText: Record<string, [string, string]> = {
  编辑: ["修改", "个文件"], 写入: ["写入", "个文件"], 读取: ["读取", "个文件"], 目录: ["查看", "个目录"],
  搜索: ["搜索", "次"], 命令: ["运行", "条命令"], 网页: ["访问", "次"], 任务: ["处理", "次"],
  计划: ["更新计划", "次"], 提问: ["提问", "次"], 消息: ["发送", "次"], 其他: ["调用工具", "次"],
};
export const digestLabel = (group: string) => digestText[group] ?? [group, "次"];
