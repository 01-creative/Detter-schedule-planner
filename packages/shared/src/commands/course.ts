import { z } from "zod";
import {
  AssessmentKindSchema,
  AssessmentStatusSchema,
  type Assessment,
  type Course,
} from "../entities.ts";
import { assessmentTaskDraft } from "../courses.ts";
import { CommandError, defineCommand, type CommandPlan } from "./plan.ts";

/**
 * 课程域命令（P1 只做最典型的一条）。
 *
 * `course.addAssessment` 是「同一个用例有两套实现」最扎眼的地方：
 * 前端实现是「先写考核项 → 建 Task → 回填 taskId」三次写，服务端实现是「先建 Task → 写考核项」两次写，
 * 规则天然会漂移。改成命令之后：
 *   - id 由 ctx.newId() 一次发齐，assessment 直接带着 taskId 落库，没有回填步骤；
 *   - 一条命令 = 一个事务 = 一组 changes，不会出现「考核项有、日程没有」的中间态；
 *   - Task 的字段映射仍然来自 `@detter/shared/courses#assessmentTaskDraft`，两边完全一致。
 */

/* -------------------------------------------------------------------------- */
/*                            课程名匹配（与旧实现一致）                        */
/* -------------------------------------------------------------------------- */

/** 名称归一化：去空白、全角括号转半角、忽略大小写。用于「按课程名找课」。 */
function normalizeCourseName(value: string): string {
  return value
    .replace(/\s+/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .toLowerCase();
}

/**
 * 按课程名找课：先精确、再双向包含。
 * 容错是为 AI 准备的（用户只说「英语」，课程叫「大学英语写作」），
 * 与 services/courses.ts#findCourseByName 保持同一套规则。
 */
export function findCourseByName(
  courses: ReadonlyArray<Readonly<Record<string, unknown>>>,
  name: string,
): Readonly<Record<string, unknown>> | null {
  const target = normalizeCourseName(name);
  if (!target) return null;
  const alive = courses.filter((course) => course.deletedAt === null || course.deletedAt === undefined);
  const exact = alive.find((course) => normalizeCourseName(String(course.name ?? "")) === target);
  if (exact) return exact;
  return (
    alive.find((course) => {
      const candidate = normalizeCourseName(String(course.name ?? ""));
      return candidate.includes(target) || target.includes(candidate);
    }) ?? null
  );
}

/* -------------------------------------------------------------------------- */
/*                              course.addAssessment                           */
/* -------------------------------------------------------------------------- */

const assessmentTaskSources = ["manual", "ai", "import"] as const;

export const courseAddAssessment = defineCommand({
  name: "course.addAssessment",
  summary: "给课程加一个考核项，并自动生成一条带截止时间的任务。",
  input: z.object({
    /** 二选一：courseId 优先；只给名字时按名字找，找不到就建课 */
    courseId: z.string().min(1).optional(),
    courseName: z.string().min(1).max(200).optional(),
    /** 自动建课时的默认值（MCP 的 add_assessment 会用到 weeklyHomework） */
    courseDefaults: z
      .object({
        teacher: z.string().optional(),
        color: z.string().optional(),
        goalId: z.string().nullable().optional(),
        semesterStart: z.string().nullable().optional(),
        weeklyHomework: z.boolean().optional(),
        code: z.string().optional(),
      })
      .default({}),

    title: z.string().min(1).max(200),
    kind: AssessmentKindSchema.default("homework"),
    weight: z.number().min(0).max(100).default(0),
    dueAt: z.number().int().nullable().default(null),
    startAt: z.number().int().nullable().default(null),
    note: z.string().default(""),
    status: AssessmentStatusSchema.default("planned"),
    score: z.number().min(0).max(100).nullable().default(null),
    /** 生成的 Task 的来源标记：人工 / AI / 导入 */
    taskSource: z.enum(assessmentTaskSources).default("manual"),
    /** 允许调用方自带 id（幂等重放） */
    id: z.string().min(1).optional(),
  }),
  reads: (input) =>
    input.courseId
      ? [{ entity: "course", id: input.courseId }]
      : [{ entity: "course", all: true }],
  plan(input, ctx): CommandPlan {
    const ops: CommandPlan["ops"] = [];

    /* 1) 解析课程：id 优先，其次按名字；都没有就自动建课 */
    let course: Pick<Course, "id" | "name" | "teacher" | "goalId">;
    let courseId: string;

    if (input.courseId) {
      const row = ctx.snapshot.get("course", input.courseId);
      if (!row) throw CommandError.notFound("课程不存在");
      courseId = String(row.id);
      course = {
        id: courseId,
        name: String(row.name ?? ""),
        teacher: String(row.teacher ?? ""),
        goalId: (row.goalId ?? null) as string | null,
      };
      // 之前自动建过、但现在被归档了：本次写入顺带复活，避免「看得见考核项却看不到课程」
      if (row.archived === true) {
        ops.push({ kind: "patch", entity: "course", id: courseId, data: { archived: false } });
      }
    } else {
      const name = (input.courseName ?? "").trim();
      if (!name) {
        throw CommandError.validation("需要提供 courseId 或课程名（course）", "courseName");
      }
      const existing = findCourseByName(ctx.snapshot.list("course"), name);
      if (existing) {
        courseId = String(existing.id);
        course = {
          id: courseId,
          name: String(existing.name ?? name),
          teacher: String(existing.teacher ?? ""),
          goalId: (existing.goalId ?? null) as string | null,
        };
        if (existing.archived === true) {
          ops.push({ kind: "patch", entity: "course", id: courseId, data: { archived: false } });
        }
      } else {
        courseId = ctx.newId();
        const defaults = input.courseDefaults;
        const data: Record<string, unknown> = {
          name,
          weeklyHomework: defaults.weeklyHomework === true,
        };
        if (defaults.code !== undefined) data.code = defaults.code;
        if (defaults.teacher !== undefined) data.teacher = defaults.teacher;
        if (defaults.color !== undefined) data.color = defaults.color;
        if (defaults.goalId !== undefined) data.goalId = defaults.goalId;
        if (defaults.semesterStart !== undefined) data.semesterStart = defaults.semesterStart;
        ops.push({ kind: "create", entity: "course", id: courseId, data });
        course = {
          id: courseId,
          name,
          teacher: defaults.teacher ?? "",
          goalId: defaults.goalId ?? null,
        };
      }
    }

    /* 2) 考核项与它的 Task 一次发号，assessment 直接带 taskId —— 没有回填 */
    const taskId = ctx.newId();
    const assessmentId = input.id ?? ctx.newId();
    const assessmentRef: Pick<Assessment, "id" | "title" | "kind" | "weight" | "dueAt" | "startAt" | "note"> = {
      id: assessmentId,
      title: input.title.trim(),
      kind: input.kind,
      weight: input.weight,
      dueAt: input.dueAt,
      startAt: input.startAt,
      note: input.note,
    };

    const taskDraft = assessmentTaskDraft(course, assessmentRef, { source: input.taskSource });
    ops.push({ kind: "create", entity: "task", id: taskId, data: { ...taskDraft } });

    const assessmentData: Record<string, unknown> = {
      courseId,
      title: assessmentRef.title,
      kind: assessmentRef.kind,
      weight: assessmentRef.weight,
      dueAt: assessmentRef.dueAt,
      startAt: assessmentRef.startAt,
      note: assessmentRef.note,
      status: input.status,
      score: input.score,
      taskId,
    };
    ops.push({ kind: "create", entity: "assessment", id: assessmentId, data: assessmentData });

    /* 3) 副作用：新 Task 的提醒（基准时间 = startAt ?? dueAt） */
    const baseAt = taskDraft.startAt ?? taskDraft.dueAt;
    const effects =
      baseAt === null
        ? []
        : [
            {
              kind: "reminder.schedule" as const,
              taskId,
              offsets: [...taskDraft.remindOffsets].sort((left, right) => left - right),
              baseAt,
            },
          ];

    return { ops, effects };
  },
});
