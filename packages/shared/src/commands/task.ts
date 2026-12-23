import { z } from "zod";
import {
  ChecklistItemSchema,
  PlaneVisibilityRuleSchema,
  QuadrantSchema,
  TASK_KINDS,
  TASK_STATUSES,
  TaskSourceSchema,
  type Task,
} from "../entities.ts";
import {
  clampUnit,
  quadrantFromPoint,
  relocateToQuadrant,
  resolvePlanePoint,
} from "../quadrant.ts";
import {
  CommandError,
  defineCommand,
  requireAlive,
  requireEntity,
  type CommandPlan,
  type Effect,
} from "./plan.ts";

/**
 * 任务域的命令（P1 首批）。
 *
 * 这五条命令是「全站最高频、所有域都在用」的写动作：
 * UI（四象限 / 目标栏 / 详情面板）与 MCP 工具（create_task …）都改成调它们，
 * 业务规则只在这里写一次。
 *
 * 约定：
 * - `quadrant` 是由坐标推导的派生字段：只要给了坐标就按坐标算，坐标才是事实；
 * - 只给象限、不给坐标时保留默认坐标（与 MCP 现有行为一致），并标记 manualQuadrant；
 * - plan 是纯函数：读快照、产出 ops，不碰库、不碰时钟（时间一律用 ctx.now）。
 */

/* -------------------------------------------------------------------------- */
/*                                 公共片段                                    */
/* -------------------------------------------------------------------------- */

const nullableInt = z.number().int().nullable();

/** 新建时允许显式给的字段（其余走实体 schema 默认值）。 */
const createFields = z.object({
  /** 允许调用方自带 id（客户端离线发号 / 幂等重放） */
  id: z.string().min(1).optional(),
  title: z.string().min(1).max(500),
  notes: z.string().default(""),
  /** 任务自己的颜色；null = 跟随所属目标（见 entities.TaskSchema.color） */
  color: z.string().nullable().default(null),
  kind: z.enum(TASK_KINDS).default("task"),
  status: z.enum(TASK_STATUSES).default("todo"),
  quadrant: QuadrantSchema.optional(),
  manualQuadrant: z.boolean().optional(),
  posX: z.number().optional(),
  posY: z.number().optional(),
  /** 运动矢量（见 entities.TaskSchema）；新建时通常不传，交给 UI 设置 */
  velocityX: z.number().min(-10).max(10).optional(),
  velocityY: z.number().min(-10).max(10).optional(),
  velocityAt: nullableInt.optional(),
  velocityStopAt: nullableInt.optional(),
  goalId: z.string().nullable().default(null),
  okrId: z.string().nullable().default(null),
  krId: z.string().nullable().default(null),
  startAt: nullableInt.default(null),
  endAt: nullableInt.default(null),
  dueAt: nullableInt.default(null),
  allDay: z.boolean().default(false),
  remindOffsets: z.array(z.number().int().min(0)).optional(),
  location: z.string().default(""),
  url: z.string().default(""),
  tags: z.array(z.string()).default([]),
  estimateMin: z.number().int().min(0).nullable().default(null),
  checklist: z.array(ChecklistItemSchema).default([]),
  source: TaskSourceSchema.default("manual"),
  pinned: z.boolean().default(false),
  sortIndex: z.number().default(0),
  rrule: z.string().nullable().default(null),
  planeShowFrom: nullableInt.default(null),
  planeShowRule: PlaneVisibilityRuleSchema.nullable().default(null),
  planeHideAt: nullableInt.default(null),
  planeHideRule: PlaneVisibilityRuleSchema.nullable().default(null),
});

/** 修改时允许给的字段：覆盖了 UI 详情面板与 MCP update_task 的全部用法。 */
const updateFields = z.object({
  title: z.string().min(1).max(500).optional(),
  notes: z.string().optional(),
  /** 只改任务自己的颜色；null = 恢复「跟随目标」 */
  color: z.string().nullable().optional(),
  kind: z.enum(TASK_KINDS).optional(),
  status: z.enum(TASK_STATUSES).optional(),
  quadrant: QuadrantSchema.optional(),
  manualQuadrant: z.boolean().optional(),
  posX: z.number().optional(),
  posY: z.number().optional(),
  /** 已完成任务手动从平面隐藏 / 恢复显示（见 entities.TaskSchema.planeHidden） */
  planeHidden: z.boolean().optional(),
  /** 四象限显示窗口（绝对时间 / 相对规则） */
  planeShowFrom: nullableInt.optional(),
  planeShowRule: PlaneVisibilityRuleSchema.nullable().optional(),
  planeHideAt: nullableInt.optional(),
  planeHideRule: PlaneVisibilityRuleSchema.nullable().optional(),
  velocityX: z.number().min(-10).max(10).optional(),
  velocityY: z.number().min(-10).max(10).optional(),
  velocityAt: nullableInt.optional(),
  velocityStopAt: nullableInt.optional(),
  goalId: z.string().nullable().optional(),
  okrId: z.string().nullable().optional(),
  krId: z.string().nullable().optional(),
  startAt: nullableInt.optional(),
  endAt: nullableInt.optional(),
  dueAt: nullableInt.optional(),
  allDay: z.boolean().optional(),
  remindOffsets: z.array(z.number().int().min(0)).optional(),
  location: z.string().optional(),
  url: z.string().optional(),
  tags: z.array(z.string()).optional(),
  estimateMin: z.number().int().min(0).nullable().optional(),
  actualMin: z.number().int().min(0).optional(),
  checklist: z.array(ChecklistItemSchema).optional(),
  pinned: z.boolean().optional(),
  sortIndex: z.number().optional(),
  rrule: z.string().nullable().optional(),
  recurrenceId: z.string().nullable().optional(),
  occurrenceKey: z.string().nullable().optional(),
  completedAt: nullableInt.optional(),
});

/** 「有时间的任务」才排提醒：基准时间 = startAt ?? dueAt。 */
function reminderBaseAt(task: { startAt?: number | null; dueAt?: number | null }): number | null {
  if (typeof task.startAt === "number") return task.startAt;
  if (typeof task.dueAt === "number") return task.dueAt;
  return null;
}

function reminderEffect(
  taskId: string,
  offsets: readonly number[],
  baseAt: number | null,
): Effect[] {
  if (baseAt === null) return [];
  const unique = [...new Set(offsets.filter((value) => Number.isFinite(value) && value >= 0))].sort(
    (left, right) => left - right,
  );
  return [{ kind: "reminder.schedule", taskId, offsets: unique, baseAt }];
}

/** 读快照里的数字字段（快照值是 unknown）。 */
function numberOf(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/* -------------------------------------------------------------------------- */
/*                                 task.create                                 */
/* -------------------------------------------------------------------------- */

export const taskCreate = defineCommand({
  name: "task.create",
  summary: "新建一条任务（也可当作日程事件）；给了时间就会排提醒。",
  input: createFields,
  plan(input, ctx): CommandPlan {
    const id = input.id ?? ctx.newId();

    // 坐标即事实：给了坐标就由坐标推导象限；只给象限时保留默认坐标并锁定象限。
    const hasPoint = input.posX !== undefined || input.posY !== undefined;
    const posX = clampUnit(input.posX ?? 0.44);
    const posY = clampUnit(input.posY ?? 0.44);
    const quadrant = hasPoint ? quadrantFromPoint(posX, posY) : (input.quadrant ?? 2);
    const manualQuadrant = input.manualQuadrant ?? (hasPoint || input.quadrant !== undefined);

    const data: Record<string, unknown> = {
      title: input.title,
      notes: input.notes,
      color: input.color,
      kind: input.kind,
      status: input.status,
      quadrant,
      manualQuadrant,
      posX,
      posY,
      velocityX: input.velocityX ?? 0,
      velocityY: input.velocityY ?? 0,
      velocityAt: input.velocityAt ?? null,
      velocityStopAt: input.velocityStopAt ?? null,
      goalId: input.goalId,
      okrId: input.okrId,
      krId: input.krId,
      startAt: input.startAt,
      endAt: input.endAt,
      dueAt: input.dueAt,
      allDay: input.allDay,
      location: input.location,
      url: input.url,
      tags: input.tags,
      estimateMin: input.estimateMin,
      checklist: input.checklist,
      source: input.source,
      pinned: input.pinned,
      sortIndex: input.sortIndex,
      rrule: input.rrule,
      planeShowFrom: input.planeShowFrom,
      planeShowRule: input.planeShowRule,
      planeHideAt: input.planeHideAt,
      planeHideRule: input.planeHideRule,
    };
    if (input.remindOffsets !== undefined) data.remindOffsets = input.remindOffsets;

    const offsets = input.remindOffsets ?? [];
    return {
      ops: [{ kind: "create", entity: "task", id, data }],
      effects: reminderEffect(id, offsets, reminderBaseAt(input)),
    };
  },
});

/* -------------------------------------------------------------------------- */
/*                                 task.update                                 */
/* -------------------------------------------------------------------------- */

export const taskUpdate = defineCommand({
  name: "task.update",
  summary: "修改任务的部分字段；只传要改的，不需要传全量。",
  input: updateFields.extend({ id: z.string().min(1) }),
  reads: (input) => [{ entity: "task", id: input.id }],
  plan(input, ctx): CommandPlan {
    const current = requireAlive(ctx, "task", input.id, "任务不存在") as Partial<Task>;

    const { id, ...rest } = input;
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) patch[key] = value;
    }
    if (Object.keys(patch).length === 0) {
      throw CommandError.validation("至少要提供一个要修改的字段");
    }

    // 坐标变了 → 象限跟着变（与 UI 的 patchTask 共用同一套换算）
    if (patch.posX !== undefined || patch.posY !== undefined) {
      patch.posX = clampUnit(
        typeof patch.posX === "number" ? patch.posX : numberOf(current.posX, 0.44),
      );
      patch.posY = clampUnit(
        typeof patch.posY === "number" ? patch.posY : numberOf(current.posY, 0.44),
      );
      patch.quadrant = quadrantFromPoint(patch.posX as number, patch.posY as number);
    }

    // 状态联动完成时间：done 写 now，重新打开清空；显式传 completedAt 时以调用方为准
    if (patch.status !== undefined && patch.completedAt === undefined) {
      patch.completedAt = patch.status === "done" ? ctx.now : null;
    }

    // 重新打开已完成任务时，清掉「手动从平面隐藏」：
    // 否则用户把任务改回未完成后点回来，下次再标记完成会直接消失，像是丢了。
    if (patch.status !== undefined && patch.status !== "done" && patch.planeHidden === undefined) {
      patch.planeHidden = false;
    }

    const offsets = Array.isArray(patch.remindOffsets)
      ? (patch.remindOffsets as number[])
      : Array.isArray(current.remindOffsets)
        ? current.remindOffsets
        : [0];
    const baseAt = reminderBaseAt({
      startAt: (patch.startAt !== undefined ? patch.startAt : current.startAt) as number | null,
      dueAt: (patch.dueAt !== undefined ? patch.dueAt : current.dueAt) as number | null,
    });

    return {
      ops: [{ kind: "patch", entity: "task", id, data: patch }],
      effects: reminderEffect(id, offsets, baseAt),
    };
  },
});

/* -------------------------------------------------------------------------- */
/*                                  task.move                                  */
/* -------------------------------------------------------------------------- */

export const taskMove = defineCommand({
  name: "task.move",
  summary: "把任务移到另一个象限或坐标；坐标优先，象限由坐标推导。",
  input: z.object({
    id: z.string().min(1),
    /** 目标象限；给了坐标时由坐标推导，忽略此值 */
    quadrant: QuadrantSchema.optional(),
    /** 目标坐标（全平面 0..1） */
    posX: z.number().optional(),
    posY: z.number().optional(),
  }),
  reads: (input) => [{ entity: "task", id: input.id }],
  plan(input, ctx): CommandPlan {
    const task = requireAlive(ctx, "task", input.id, "任务不存在");
    const hasPoint = input.posX !== undefined || input.posY !== undefined;

    if (!hasPoint && input.quadrant === undefined) {
      throw CommandError.validation("task.move 需要 quadrant 或 posX/posY");
    }

    let posX: number;
    let posY: number;
    let quadrant: Task["quadrant"];
    if (hasPoint) {
      posX = clampUnit(input.posX ?? numberOf(task.posX, 0.44));
      posY = clampUnit(input.posY ?? numberOf(task.posY, 0.44));
      quadrant = quadrantFromPoint(posX, posY);
    } else {
      // 只给象限：从当前落点换算，保留它在原象限内的相对位置
      const from = resolvePlanePoint({
        posX: numberOf(task.posX, 0.44),
        posY: numberOf(task.posY, 0.44),
        quadrant: numberOf(task.quadrant, 2) as Task["quadrant"],
      });
      const next = relocateToQuadrant(from.x, from.y, input.quadrant as Task["quadrant"]);
      posX = next.x;
      posY = next.y;
      quadrant = quadrantFromPoint(posX, posY);
    }

    return {
      ops: [
        {
          kind: "patch",
          entity: "task",
          id: input.id,
          data: { posX, posY, quadrant, manualQuadrant: true },
        },
      ],
      effects: [],
    };
  },
});

/* -------------------------------------------------------------------------- */
/*                                task.complete                                */
/* -------------------------------------------------------------------------- */

export const taskComplete = defineCommand({
  name: "task.complete",
  summary: "把任务标记为完成；done=false 可撤销完成。",
  input: z.object({
    id: z.string().min(1),
    /** false = 撤销完成（重新打开） */
    done: z.boolean().default(true),
  }),
  reads: (input) => [{ entity: "task", id: input.id }],
  plan(input, ctx): CommandPlan {
    const task = requireAlive(ctx, "task", input.id, "任务不存在");
    const targetStatus = input.done ? "done" : "todo";
    // 幂等：已经是目标状态就什么都不写（不产生新的 rev / change）
    if (task.status === targetStatus) return { ops: [], effects: [] };

    return {
      ops: [
        {
          kind: "patch",
          entity: "task",
          id: input.id,
          data: {
            status: targetStatus,
            completedAt: input.done ? ctx.now : null,
          },
        },
      ],
      effects: [],
    };
  },
});

/* -------------------------------------------------------------------------- */
/*                                 task.delete                                 */
/* -------------------------------------------------------------------------- */

export const taskDelete = defineCommand({
  name: "task.delete",
  summary: "软删除任务；墓碑会保留，可通过同步恢复。",
  input: z.object({ id: z.string().min(1) }),
  reads: (input) => [{ entity: "task", id: input.id }],
  plan(input, ctx): CommandPlan {
    const task = requireEntity(ctx, "task", input.id, "任务不存在");
    // 幂等：已经躺着的墓碑不再产生第二条 change
    if (task.deletedAt !== null && task.deletedAt !== undefined) return { ops: [], effects: [] };
    return { ops: [{ kind: "delete", entity: "task", id: input.id }], effects: [] };
  },
});
