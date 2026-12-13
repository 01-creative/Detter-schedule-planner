import { z } from "zod";
import {
  CaptureSourceSchema,
  ParsedDraftSchema,
  QuadrantSchema,
  type ParsedDraft,
} from "../entities.ts";
import { parseQuickCapture } from "../nlp.ts";
import {
  CommandError,
  defineCommand,
  requireAlive,
  type CommandPlan,
  type Effect,
} from "./plan.ts";

/**
 * 捕获 / 收件箱命令。
 *
 * 这两个动作是「人的入口」与「AI 的入口」唯一交汇的地方：
 * 手输（capture.add）与 MCP 的 capture 工具写出的收件箱行必须一模一样，
 * 分诊（inbox.triage）在 UI 与 MCP 之间也必须产出同一条任务。
 *
 * 解析器来自 `@detter/shared/nlp`（与前端离线解析同一套），因此命令里不需要
 * 任何「AI 专用的解析分支」——这正是本次改造要消灭的那类漂移。
 */

/* -------------------------------------------------------------------------- */
/*                                 capture.add                                 */
/* -------------------------------------------------------------------------- */

export const captureAdd = defineCommand({
  name: "capture.add",
  input: z.object({
    /** 一句话原文；解析只是建议，不直接落成任务 */
    text: z.string().min(1).max(4000),
    source: CaptureSourceSchema.default("manual"),
    /** 客户端离线时已经解析过的草稿；不传则用同一套解析器现场解析 */
    draft: ParsedDraftSchema.optional(),
    /** 允许调用方自带 id（幂等重放） */
    id: z.string().min(1).optional(),
  }),
  reads: () => [{ entity: "goal", all: true }],
  plan(input, ctx): CommandPlan {
    const text = input.text.trim();
    if (text.length === 0) throw CommandError.validation("text 不能为空", "text");

    const id = input.id ?? ctx.newId();
    // 目标引用（@高数）与「可能关联哪个目标」都基于同一份存活目标列表；
    // 归档/结束的目标不参与匹配，否则解析器会把新记录挂到已经收尾的目标上。
    const goals = ctx.snapshot
      .list("goal")
      .filter((goal) => goal.deletedAt === null || goal.deletedAt === undefined)
      .filter((goal) => goal.status !== "archived" && goal.status !== "done")
      .map((goal) => ({ id: String(goal.id), title: String(goal.title) }))
      .filter((goal) => goal.id.length > 0 && goal.title.length > 0);

    const parsed = input.draft ?? parseQuickCapture(text, { now: ctx.now, goals });

    return {
      ops: [
        {
          kind: "create",
          entity: "inbox",
          id,
          data: {
            rawText: text,
            source: input.source,
            status: "pending",
            parsed,
            taskId: null,
            capturedAt: ctx.now,
          },
        },
      ],
      effects: [],
    };
  },
});

/* -------------------------------------------------------------------------- */
/*                                inbox.triage                                 */
/* -------------------------------------------------------------------------- */

/** 分诊时可覆盖的字段（对应 UI 的分诊面板与 MCP 的 patch 参数）。 */
const triagePatch = z.object({
  title: z.string().max(500).optional(),
  notes: z.string().optional(),
  quadrant: QuadrantSchema.optional(),
  manualQuadrant: z.boolean().optional(),
  startAt: z.number().int().nullable().optional(),
  endAt: z.number().int().nullable().optional(),
  dueAt: z.number().int().nullable().optional(),
  allDay: z.boolean().optional(),
  location: z.string().optional(),
  tags: z.array(z.string()).optional(),
  goalId: z.string().nullable().optional(),
  rrule: z.string().nullable().optional(),
  /** 预计时长（分钟）；写入 task.estimateMin */
  durationMin: z.number().int().min(0).nullable().optional(),
  /** 新任务默认提前多少分钟提醒；不传则用实体默认值 [0] */
  remindOffsetMin: z.number().int().min(0).optional(),
});

export type TriagePatch = z.infer<typeof triagePatch>;

/**
 * 解析结果 + 用户修正 → 新任务的字段。
 *
 * 纯函数、导出给 UI 复用：分诊面板的预览与真正落库用的是同一份映射。
 * 语义与改造前的 `buildTaskPayload` 一致（原文与标题不同时把原文留在备注里），
 * 因此从收件箱建出来的任务不会因为「换了实现」而变样。
 */
export function buildTriageTaskData(
  parsed: ParsedDraft | null,
  rawText: string,
  patch: TriagePatch = {},
): Record<string, unknown> {
  const raw = (rawText ?? "").trim();
  const title = (patch.title ?? parsed?.title ?? raw).trim() || raw || "未命名的记录";

  const data: Record<string, unknown> = {
    title,
    // 原文和标题不一致时把原文留在备注里：分诊之后仍然找得到「我原来是怎么写的」
    notes: patch.notes ?? (raw && raw !== title ? raw : ""),
    kind: "task",
    status: "todo",
    quadrant: patch.quadrant ?? parsed?.quadrantGuess ?? 2,
    manualQuadrant: patch.manualQuadrant ?? false,
    startAt: patch.startAt !== undefined ? patch.startAt : (parsed?.startAt ?? null),
    endAt: patch.endAt !== undefined ? patch.endAt : (parsed?.endAt ?? null),
    allDay: patch.allDay ?? parsed?.allDay ?? false,
    dueAt: patch.dueAt !== undefined ? patch.dueAt : (parsed?.dueAt ?? null),
    location: patch.location ?? parsed?.location ?? "",
    tags: patch.tags ?? parsed?.tags ?? [],
    estimateMin:
      patch.durationMin !== undefined ? patch.durationMin : (parsed?.durationMin ?? null),
    goalId: patch.goalId !== undefined ? patch.goalId : (parsed?.goalId ?? null),
    rrule: patch.rrule !== undefined ? patch.rrule : (parsed?.rrule ?? null),
    source: "capture",
  };

  if (patch.remindOffsetMin !== undefined) data.remindOffsets = [patch.remindOffsetMin];
  return data;
}

function asDraft(value: unknown): ParsedDraft | null {
  if (typeof value !== "object" || value === null) return null;
  const parsed = ParsedDraftSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const inboxTriage = defineCommand({
  name: "inbox.triage",
  input: z.object({
    id: z.string().min(1),
    patch: triagePatch.default({}),
  }),
  reads: (input) => [{ entity: "inbox", id: input.id }],
  plan(input, ctx): CommandPlan {
    const item = requireAlive(ctx, "inbox", input.id, "收件箱条目不存在");
    if (item.status === "triaged") {
      throw CommandError.invalidState("该条目已经分诊过");
    }

    const patch = input.patch;
    const data = buildTriageTaskData(
      asDraft(item.parsed),
      typeof item.rawText === "string" ? item.rawText : "",
      patch,
    );
    // 象限锁定：分诊面板显式给了象限就是人工决定，之后不再由坐标推导
    if (patch.quadrant !== undefined && patch.manualQuadrant === undefined) {
      data.manualQuadrant = true;
    }

    const taskId = ctx.newId();
    const effects: Effect[] = [];
    const baseAt =
      typeof data.startAt === "number"
        ? data.startAt
        : typeof data.dueAt === "number"
          ? data.dueAt
          : null;
    if (baseAt !== null) {
      effects.push({
        kind: "reminder.schedule",
        taskId,
        offsets: [patch.remindOffsetMin ?? 0],
        baseAt,
      });
    }

    return {
      ops: [
        { kind: "create", entity: "task", id: taskId, data },
        { kind: "patch", entity: "inbox", id: input.id, data: { status: "triaged", taskId } },
      ],
      effects,
    };
  },
});
