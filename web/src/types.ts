// Shapes sent by the service (server/tree.ts, server/history.ts, server/live-state.ts).

export type Status = "idle" | "working" | "blocked" | "done" | "error";

export interface LiveInfo {
  address: string;
  sessionId: string | null;
  status: Status | null;
  app: string | null;
  harness: string | null;
  pi: boolean;
  space: string | null;
  tab: string | null;
  pane: string | null;
  title: string;
  created: number;
  turn?: number;
  completedAt?: number;
  bridge: boolean;
  branchActions?: boolean;
  canReload?: boolean;
}


export interface TreeSession {
  id: string;
  title: string;
  kind: string;
  folderId: string | null;
  archived: boolean;
  pinned: boolean;
  mtime: number;
  created: string | null;
  parent: string | null;
  live: LiveInfo | null;
}

export interface Folder {
  id: string;
  parentId: string | null;
  name: string;
  collapsed: boolean;
}

export interface TreeProject {
  key: string;
  name: string;
  path: string;
  pinned: boolean;
  expanded: boolean;
  spaceId: string | null;
  folders: Folder[];
  sessions: TreeSession[];
}

export interface Pane {
  id: string;
  terminal: string;
  sessionId: string | null;
  status: Status | null;
  app: string | null;
  title: string;
  bridge: boolean;
}

export interface TreeSpace {
  id: string;
  name: string;
  folder: string | null;
  projectKey: string | null;
  tabs: Array<{ id: string; name: string; panes: Pane[] }>;
}

export interface Tree {
  rev: number;
  projects: TreeProject[];
  pins: Array<{ id: string; key: string; name: string }>;
  spaces: TreeSpace[];
  pinsCollapsed: boolean;
  archivedCollapsed: string[];
  live: LiveInfo[];
  orgEditable: boolean;
}

export type AgyQuestion = { question: string; options: string[]; is_multi_select?: boolean };

export type Block =
  | { type: "text"; text: string; imageSource?: { entryId: string; block: number }; files?: { start: number; end: number }[] }
  | { type: "thinking"; text: string; redacted?: boolean }
  | { type: "toolCall"; id: string; name: string; args: string; argsTruncated: boolean; questions?: AgyQuestion[] };

export type Entry =
  | { kind: "user"; id: string; ts: string; text: string; images: number; truncated?: boolean }
  | { kind: "assistant"; id: string; ts: string; model: string | null; blocks: Block[]; stopReason: string | null; error: string | null }
  | { kind: "toolResult"; id: string; ts: string; toolCallId: string; toolName: string; text: string; images: number; isError: boolean; pending?: boolean; durationMs?: number; truncated: boolean; bytes: number }
  | { kind: "bash"; id: string; ts: string; command: string; output: string; exitCode: number | null; truncated: boolean }
  | { kind: "compaction"; id: string; ts: string; summary: string; tokensBefore: number | null }
  | { kind: "branchSummary"; id: string; ts: string; summary: string }
  | { kind: "custom"; id: string; ts: string; customType: string; text: string; truncated?: boolean }
  | { kind: "model"; id: string; ts: string; provider: string; modelId: string };

export interface Page {
  sessionId: string;
  title: string | null;
  cwd: string | null;
  parent: string | null;
  entries: Entry[];
  hasMore: boolean;
  leafId: string | null;
}

export interface StreamBlock {
  kind: string;
  text?: string;
  id?: string;
  name?: string;
}

export interface Model {
  provider: string;
  id: string;
  name?: string;
  imageInput?: boolean;
}

export interface RunState {
  running: boolean;
  prompt: { kind: string | null; title: string | null; since: number } | null;
  model: Model | null;
  thinkingLevel: string | null;
  /** Steers pi has accepted; they enter the transcript after the current tools finish. */
  steers?: Array<{ id: string; text: string; images: number; since: number }>;
}

export interface LiveTool {
  toolCallId: string;
  name: string;
  args: string;
  output: string;
  truncated: boolean;
  startedAt: number;
  done?: boolean;
  isError?: boolean;
}

export interface QueueItem {
  id: string;
  text: string;
  images: number;
  state: "queued" | "sending" | "paused" | "uncertain";
}

export interface LiveSnapshot {
  sessionId: string;
  queue?: QueueItem[];
  terminal: LiveInfo | null;
  bridge: (RunState & { terminal: string | null; stream: { mid: string; blocks: StreamBlock[]; model: string | null } | null; tools: LiveTool[] }) | null;
  seq: number;
}
