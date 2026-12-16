import type { Course, Task } from "@detter/shared";
import { COURSE_TAG_PREFIX } from "@/lib/task-color";

/**
 * 标签输入的解析与「智能联想」。
 *
 * 用户要求：
 *   - 可以打 # 分割多个标签；**没有 # 就整段当一个标签**（不报错）；
 *   - 打「概统」「概率统计」「统计」「数学」都应该联想到对应课程；
 *   - 也要能在这个位置自建新标签，不能只能下拉选。
 *
 * 这里只放纯逻辑，UI 在 TagField.tsx。把匹配规则抽出来是为了能被单测钉住：
 * 「概统」这种缩写匹配一旦回归，用户就又得回去背 `course:<uuid>`。
 */

/** 把输入拆成标签；有 # 按 # 分，没有就整段当一个。 */
export function parseTagInput(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const parts = trimmed.includes("#")
    ? trimmed
        .split("#")
        .map((part) => part.trim())
        .filter(Boolean)
    : [trimmed];
  const seen = new Set<string>();
  for (const part of parts) seen.add(part);
  return [...seen];
}

/**
 * 常见学科词 → 课程名里可能出现的字眼。
 *
 * 为什么需要这张表：用户会把「数学」当成「概率统计（示例）」的口语称呼，
 * 但课程名里根本没有「数学」两个字，纯字符串匹配永远联想不到。
 * 这张表很小、可解释，加一行就能支持一门新学科。
 */
const SUBJECT_HINTS: Record<string, readonly string[]> = {
  数学: ["数学", "概率", "统计", "高数", "代数", "微积分", "线代"],
  英语: ["英语", "英文"],
  政治: ["马克思", "毛泽东", "形势", "政策", "思政"],
  物理: ["物理"],
  化学: ["化学"],
  编程: ["程序", "代码", "Web", "数据库", "数据库系统"],
  体育: ["体育"],
};

/** 查询词是否按顺序出现在目标串里（「概统」→「概率统计」）。 */
export function isSubsequence(query: string, target: string): boolean {
  if (!query) return false;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let index = 0;
  for (const char of t) {
    if (char === q[index]) index += 1;
    if (index === q.length) return true;
  }
  return false;
}

export interface CourseMatch {
  course: Course;
  /** 分数越高越靠前，用于排序 */
  score: number;
  /** 命中的理由，界面上给一句提示（可选） */
  reason: "name" | "prefix" | "code" | "teacher" | "abbr" | "subject";
}

/**
 * 按查询词给课程打分排序。
 *
 * 顺序大致是：名字完全匹配 > 名字前缀 > 名字包含 > 课号/教师 > 缩写子序列 > 学科词。
 * 返回空数组表示「没有匹配」，此时 UI 应该让用户把它当成新标签。
 */
export function matchCourses(courses: readonly Course[], query: string, limit = 6): CourseMatch[] {
  /*
   * 用户在联想框里经常直接打「#数学」：前导 # 是标签语法，不是课程名的一部分。
   * 不剥掉它，`#数学` 会匹配不到「概率统计」，界面上还会显示成「新建标签 ##数学」，
   * 让人以为 # 被塞进了标签里。这里统一归一化，调用方不必各自处理。
   */
  const q = query.trim().replace(/^#+/, "").trim();
  if (!q) return [];
  const lower = q.toLowerCase();
  const subjectKeywords = SUBJECT_HINTS[q] ?? [];

  const matches: CourseMatch[] = [];
  for (const course of courses) {
    const name = course.name ?? "";
    const lowerName = name.toLowerCase();
    let score = 0;
    let reason: CourseMatch["reason"] = "name";

    if (lowerName === lower) {
      score = 100;
    } else if (lowerName.startsWith(lower)) {
      score = 80;
      reason = "prefix";
    } else if (lowerName.includes(lower)) {
      score = 60;
      reason = "name";
    } else if (course.code && course.code.toLowerCase().includes(lower)) {
      score = 50;
      reason = "code";
    } else if (course.teacher && course.teacher.toLowerCase().includes(lower)) {
      score = 40;
      reason = "teacher";
    } else if (isSubsequence(q, name)) {
      // 「概统」→「概率统计」：字按顺序出现即可
      score = 30;
      reason = "abbr";
    } else if (subjectKeywords.some((word) => lowerName.includes(word.toLowerCase()))) {
      score = 20;
      reason = "subject";
    }

    if (score > 0) matches.push({ course, score, reason });
  }

  matches.sort((a, b) => b.score - a.score || a.course.name.localeCompare(b.course.name, "zh-CN"));
  return matches.slice(0, limit);
}

/** 任务绑定的是哪门课（按标签 `course:<id>`）。 */
export function boundCourseOf(task: Pick<Task, "tags">, courses: readonly Course[]): Course | null {
  const tag = task.tags.find((item) => item.startsWith(COURSE_TAG_PREFIX));
  if (!tag) return null;
  const id = tag.slice(COURSE_TAG_PREFIX.length);
  return courses.find((course) => course.id === id) ?? null;
}

/** 把「用户选中的课程」写成标签；已有课程绑定会被替换（一门课一个绑定）。 */
export function withCourseTag(tags: readonly string[], course: Course): string[] {
  const next = tags.filter((tag) => !tag.startsWith(COURSE_TAG_PREFIX));
  next.push(`${COURSE_TAG_PREFIX}${course.id}`);
  return next;
}

/** 去掉课程标签（解绑）。 */
export function withoutCourseTag(tags: readonly string[]): string[] {
  return tags.filter((tag) => !tag.startsWith(COURSE_TAG_PREFIX));
}
