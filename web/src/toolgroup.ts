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
      return { icon: "command", label: "运行命令", group: "命令" } as const;
    case "read": case "read_file": case "view_file":
      return { icon: "document", label: "读取文件", group: "读取" } as const;
    case "edit": case "edit_file": case "apply_patch": case "replace_file_content": case "multi_replace_file_content":
      return { icon: "pencil", label: "编辑文件", group: "编辑" } as const;
    case "write": case "write_file": case "write_to_file":
      return { icon: "pencil", label: "写入文件", group: "写入" } as const;
    case "grep": case "grep_search": case "find": case "find_by_name": case "search": case "code_search":
      return { icon: "search", label: "搜索", group: "搜索" } as const;
    case "ls": case "list_dir": return { icon: "tree", label: "查看目录", group: "目录" } as const;
    case "web_search": case "search_web": case "read_url_content": case "web_fetch":
      return { icon: "globe", label: "访问网页", group: "网页" } as const;
    case "schedule": case "schedule_task": return { icon: "clock", label: "定时任务", group: "任务" } as const;
    case "update_steps": case "update_plan": return { icon: "checklist", label: "更新计划", group: "计划" } as const;
    case "manage_task": return { icon: "activity", label: "管理任务", group: "任务" } as const;
    case "command_status": return { icon: "activity", label: "查看任务", group: "任务" } as const;
    case "subagent": case "invoke_subagent": case "manage_subagents": case "swarm":
      return { icon: "fork", label: "子任务", group: "任务" } as const;
    case "ask_question": return { icon: "chat", label: "提问", group: "提问" } as const;
    case "send_message": case "post_message":
      return { icon: "chat", label: "消息", group: "消息" } as const;
    default: return { icon: "spaces", label: name || "工具", group: "其他" } as const;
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
