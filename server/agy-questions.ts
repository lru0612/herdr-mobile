import { HttpError } from "./http.ts";

export type AgyQuestion = { question: string; options: string[]; is_multi_select?: boolean };

export function questionsOf(value: unknown): AgyQuestion[] | undefined {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return; }
  }
  if (!Array.isArray(value) || !value.length || value.length > 32) return;
  const text = (s: unknown) => typeof s === "string" && !!s.trim();
  if (!value.every((q) => text(q?.question) && Array.isArray(q.options) && q.options.length >= 2 &&
    q.options.length <= 32 && q.options.every(text) && (q.is_multi_select === undefined || typeof q.is_multi_select === "boolean"))) return;
  const questions = value.map(({ question, options, is_multi_select }) => ({ question, options, is_multi_select }));
  if (JSON.stringify(questions).length <= 32 * 1024) return questions;
}

// AGY wraps CJK text mid-word. Compare all non-whitespace characters, never a prefix.
const compact = (s: string) => s.replace(/\s+/gu, "");
export function questionMenu(screen: string, questions: AgyQuestion[]) {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  const head = lines.findLastIndex((l) => l === "Question");
  if (head < 0 || !/^─{20,}$/.test(lines[head + 1])) return null;
  const body = lines.slice(head + 2).filter(Boolean);
  const title = /^Question (\d+)\/(\d+): (.+)$/.exec(body[0] ?? "");
  if (!title || Number(title[2]) !== questions.length || !body.at(-1)?.startsWith("esc to cancel")) return null;
  const index = Number(title[1]) - 1;
  const q = questions[index];
  if (!q) return null;
  const footer = body.at(-2) ?? "";
  const submitAll = questions.length > 1 && index === questions.length - 1;
  const submit = submitAll ? "Submit All" : "Submit";
  const writing = footer === `  enter ${submit} · esc Back`;
  const rows = body.slice(1, -2);
  if (writing && rows.pop() !== "  Your answer:") return null; // Never append to a desktop draft.
  const options: string[] = [], checked: number[] = [];
  let cursor = -1, question = title[3];
  for (const line of rows) {
    const m = /^(> |  )(\d+)\. (.*)$/.exec(line);
    if (!m) {
      if (options.length) options[options.length - 1] += line;
      else question += line;
      continue;
    }
    const pos = options.length;
    if (Number(m[2]) !== pos + 1) return null;
    if (m[1] === "> ") {
      if (cursor !== -1) return null;
      cursor = pos;
    }
    if (q.is_multi_select && pos < q.options.length) {
      if (!/^\[[ x]\] /.test(m[3])) return null;
      if (m[3][1] === "x") checked.push(pos);
      options.push(m[3].slice(4));
    } else options.push(m[3]);
  }
  if (cursor < 0 || compact(question) !== compact(q.question) || options.pop() !== "Write-in..." ||
    options.length !== q.options.length || options.some((o, i) => compact(o) !== compact(q.options[i])) ||
    (writing && cursor !== options.length)) return null;
  const action = cursor === options.length ? "Write-in" : q.is_multi_select || submitAll ? submit : "Select";
  const controls = ["↑/↓ Navigate", index > 0 && "← Back", index + 1 < questions.length && "→ Next",
    q.is_multi_select && "space Toggle", `enter ${action}`, "esc Skip"];
  if (!writing && footer !== `  ${controls.filter(Boolean).join(" · ")}`) return null;
  return { index, cursor, checked, writing };
}

export function readAnswer(q: AgyQuestion, selected: unknown, text: unknown) {
  if (!Array.isArray(selected) || selected.some((i) => !Number.isInteger(i) || i < 0 || i >= q.options.length) ||
    new Set(selected).size !== selected.length || typeof text !== "string" || text.length > 1000 || /[\x00-\x1f\x7f]/.test(text)) {
    throw new HttpError(400, "BAD_ANSWER", "选项或自填答案无效");
  }
  const count = selected.length + Number(!!text.trim());
  if (!count || (!q.is_multi_select && count !== 1)) throw new HttpError(400, "BAD_ANSWER", "请按题目要求选择答案");
  return { selected: selected as number[], text: text.trim() };
}

type Menu = NonNullable<ReturnType<typeof questionMenu>>;

/** Plan navigation only. The caller must verify the resulting screen before Enter or paste. */
export function planAnswer(q: AgyQuestion, menu: Menu, reply: { selected: unknown; text: unknown }) {
  const { selected, text } = readAnswer(q, reply.selected, reply.text);
  const keys: string[] = [];
  let cursor = menu.cursor;
  const move = (target: number) => {
    keys.push(...Array(Math.abs(target - cursor)).fill(target > cursor ? "down" : "up"));
    cursor = target;
  };
  if (q.is_multi_select) q.options.forEach((_, i) => {
    if (menu.checked.includes(i) !== selected.includes(i)) { move(i); keys.push("space"); }
  });
  if (text) move(q.options.length);
  else if (!q.is_multi_select || cursor === q.options.length) move(selected[0]);

  const values = q.options.filter((_, i) => selected.includes(i));
  if (text) values.push(text);
  const matches = (m: Menu | null, writing = false) => m?.index === menu.index && m.writing === writing && m.cursor === cursor &&
    (!q.is_multi_select || (m.checked.length === selected.length && m.checked.every((i) => selected.includes(i))));
  return { keys, text, matches, expected: `A${menu.index + 1}: ${values.join(", ")}` };
}
