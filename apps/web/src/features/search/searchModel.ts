import type { Course, Goal, InboxItem, Task } from "@detter/shared";

/**
 * 全局搜索的纯模型。
 *
 * 数据源是本地 Dexie（离线可用），这里不碰 React / Dexie，方便把「怎么算命中」
 * 单独钉在单测里。约定：
 * - 查询按空白分词，**所有词都要命中**（AND）；中文不做分词，直接子串匹配；
 * - 命中越「像标题本身」分越高：标题精确 > 标题前缀 > 标题包含 > 编号 > 标签/备注等；
 * - 同分按更新时间倒序；每组最多 5 条，但保留该组总数，UI 可以显示「还有 N 条」。
 */

export type SearchKind = "task" | "goal" | "course" | "inbox";

export const SEARCH_GROUP_LIMIT = 5;

export const SEARCH_GROUP_LABELS: Record<SearchKind, string> = {
  task: "任务",
  goal: "目标",
  course: "课程",
  inbox: "收件箱",
};

interface ResultBase {
  /** 组内唯一 key（kind:id） */
  key: string;
  id: string;
  title: string;
  /** 一行元信息：编号 / 截止 / 象限 / 老师 / 摘要等 */
  subtitle: string;
  score: number;
  updatedAt: number;
}

export type SearchResult =
  | (ResultBase & { kind: "task"; item: Task })
  | (ResultBase & { kind: "goal"; item: Goal })
  | (ResultBase & { kind: "course"; item: Course })
  | (ResultBase & { kind: "inbox"; item: InboxItem });

export interface SearchGroup {
  kind: SearchKind;
  label: string;
  results: SearchResult[];
  total: number;
}

export interface SearchResults {
  query: string;
  groups: SearchGroup[];
  flat: SearchResult[];
  total: number;
}

export interface SearchData {
  tasks: readonly Task[];
  goals: readonly Goal[];
  courses: readonly Course[];
  inbox: readonly InboxItem[];
}

interface SearchField {
  key: string;
  value: string;
  weight: number;
}

const GROUP_ORDER: readonly SearchKind[] = ["task", "goal", "course", "inbox"];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function shortMoment(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function snippet(text: string, max = 42): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * 单个词的得分：精确/前缀/子串 × 字段权重。
 * 返回 null 表示这个词没命中任何字段（整条就不算命中）。
 */
function scoreToken(fields: readonly SearchField[], token: string): number | null {
  let best = 0;
  for (const field of fields) {
    const text = field.value.toLowerCase();
    if (!text) continue;
    let base = 0;
    if (text === token) base = 100;
    else if (text.startsWith(token)) base = 70;
    else if (text.includes(token)) base = 40;
    if (base > 0) best = Math.max(best, base * field.weight);
  }
  return best > 0 ? best : null;
}

/** 所有词都命中才返回分数；多词命中分散在不同字段也算。 */
export function scoreFields(
  fields: readonly SearchField[],
  tokens: readonly string[],
): number | null {
  if (tokens.length === 0) return null;
  let total = 0;
  for (const token of tokens) {
    const tokenScore = scoreToken(fields, token);
    if (tokenScore === null) return null;
    total += tokenScore;
  }
  return total / tokens.length;
}

export function tokenizeQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function taskResult(task: Task, tokens: readonly string[]): SearchResult | null {
  const seq = Number(task.seq ?? 0) > 0 ? `T-${task.seq}` : "";
  const tags = (task.tags ?? []).join(" ");
  const fields: SearchField[] = [
    { key: "标题", value: task.title, weight: 10 },
    { key: "编号", value: seq, weight: 7 },
    { key: "标签", value: tags, weight: 5 },
    { key: "备注", value: task.notes ?? "", weight: 4 },
    { key: "地点", value: task.location ?? "", weight: 3 },
  ];
  const score = scoreFields(fields, tokens);
  if (score === null) return null;

  const parts: string[] = [];
  if (seq) parts.push(seq);
  parts.push(`Q${task.quadrant}`);
  if (task.kind === "event") parts.push("日程");
  if (task.status === "done") parts.push("已完成");
  else if (task.status === "dropped") parts.push("已放弃");
  else if (task.status === "doing") parts.push("进行中");
  if (typeof task.dueAt === "number") parts.push(`截止 ${shortMoment(task.dueAt)}`);
  if (Array.isArray(task.tags) && task.tags.length > 0) {
    parts.push(
      task.tags
        .slice(0, 2)
        .map((tag) => `#${tag}`)
        .join(" "),
    );
  }

  return {
    key: `task:${task.id}`,
    kind: "task",
    id: task.id,
    title: task.title,
    subtitle: parts.join(" · "),
    score,
    updatedAt: task.updatedAt ?? 0,
    item: task,
  };
}

function goalResult(goal: Goal, tokens: readonly string[]): SearchResult | null {
  const milestones = (goal.milestones ?? []).map((milestone) => milestone.title).join(" ");
  const fields: SearchField[] = [
    { key: "标题", value: goal.title, weight: 10 },
    { key: "描述", value: goal.description ?? "", weight: 4 },
    { key: "里程碑", value: milestones, weight: 4 },
  ];
  const score = scoreFields(fields, tokens);
  if (score === null) return null;

  const statusLabel =
    goal.status === "active"
      ? "进行中"
      : goal.status === "paused"
        ? "已暂停"
        : goal.status === "done"
          ? "已完成"
          : "已归档";
  const parts = [`目标 · ${statusLabel}`];
  if (goal.description?.trim()) parts.push(snippet(goal.description));

  return {
    key: `goal:${goal.id}`,
    kind: "goal",
    id: goal.id,
    title: goal.title,
    subtitle: parts.join(" · "),
    score,
    updatedAt: goal.updatedAt ?? 0,
    item: goal,
  };
}

function courseResult(course: Course, tokens: readonly string[]): SearchResult | null {
  const fields: SearchField[] = [
    { key: "课程名", value: course.name, weight: 10 },
    { key: "老师", value: course.teacher ?? "", weight: 6 },
    { key: "课号", value: course.code ?? "", weight: 5 },
    { key: "备注", value: course.note ?? "", weight: 3 },
  ];
  const score = scoreFields(fields, tokens);
  if (score === null) return null;

  const parts: string[] = [];
  if (course.teacher) parts.push(course.teacher);
  if (course.code) parts.push(course.code);
  if (course.archived) parts.push("已归档");
  if (parts.length === 0) parts.push("课程");

  return {
    key: `course:${course.id}`,
    kind: "course",
    id: course.id,
    title: course.name,
    subtitle: parts.join(" · "),
    score,
    updatedAt: course.updatedAt ?? 0,
    item: course,
  };
}

function inboxResult(item: InboxItem, tokens: readonly string[]): SearchResult | null {
  const fields: SearchField[] = [
    { key: "原文", value: item.rawText ?? "", weight: 6 },
    { key: "标题", value: item.parsed?.title ?? "", weight: 8 },
    { key: "备注", value: item.parsed?.notes ?? "", weight: 4 },
    { key: "地点", value: item.parsed?.location ?? "", weight: 3 },
  ];
  const score = scoreFields(fields, tokens);
  if (score === null) return null;

  const title = item.parsed?.title?.trim() || snippet(item.rawText, 38) || "未命名收件箱";
  const statusLabel =
    item.status === "pending" ? "待分诊" : item.status === "triaged" ? "已分诊" : "已归档";
  const body = snippet(item.rawText, 48);

  return {
    key: `inbox:${item.id}`,
    kind: "inbox",
    id: item.id,
    title,
    subtitle: `${statusLabel}${body ? ` · ${body}` : ""}`,
    score,
    updatedAt: item.capturedAt ?? item.updatedAt ?? 0,
    item,
  };
}

function sortHits<T extends { score: number; updatedAt: number; key: string }>(hits: T[]): T[] {
  return hits.sort(
    (left, right) =>
      right.score - left.score ||
      right.updatedAt - left.updatedAt ||
      left.key.localeCompare(right.key),
  );
}

/** 搜索入口：空查询返回空结果；每组按分数/更新时间排序并截断到 limit。 */
export function searchAll(
  data: SearchData,
  query: string,
  limit: number = SEARCH_GROUP_LIMIT,
): SearchResults {
  const tokens = tokenizeQuery(query);
  const normalized = query.trim();
  if (tokens.length === 0) {
    return { query: normalized, groups: [], flat: [], total: 0 };
  }

  const builders: Record<SearchKind, () => SearchResult[]> = {
    task: () =>
      data.tasks
        .map((task) => taskResult(task, tokens))
        .filter((hit): hit is SearchResult => hit !== null),
    goal: () =>
      data.goals
        .map((goal) => goalResult(goal, tokens))
        .filter((hit): hit is SearchResult => hit !== null),
    course: () =>
      data.courses
        .map((course) => courseResult(course, tokens))
        .filter((hit): hit is SearchResult => hit !== null),
    inbox: () =>
      data.inbox
        .map((item) => inboxResult(item, tokens))
        .filter((hit): hit is SearchResult => hit !== null),
  };

  const groups: SearchGroup[] = [];
  let total = 0;
  for (const kind of GROUP_ORDER) {
    const all = sortHits(builders[kind]());
    if (all.length === 0) continue;
    total += all.length;
    groups.push({
      kind,
      label: SEARCH_GROUP_LABELS[kind],
      results: all.slice(0, Math.max(0, limit)),
      total: all.length,
    });
  }

  return {
    query: normalized,
    groups,
    flat: groups.flatMap((group) => group.results),
    total,
  };
}
