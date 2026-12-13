import { uuidv7 } from "@detter/shared";
import { CommandError, type Quadrant, type Task, type TaskInput, type TaskSource } from "@detter/shared";
import { executeCommand, type ClientCommandResult } from "@/commands/executor";
import { saveEntity } from "@/db/repo";
import {
  DEFAULT_PLANE_POSITION,
  quadrantFromPosition,
  relocateToQuadrant,
  resolveTaskPoint,
} from "./geometry";

/**
 * 四象限里所有任务写操作的唯一入口。
 *
 * 铁律：组件里不出现 `db.tasks.put(...)`，也不直接拼数据库写入。
 * 从 P1 起，写操作统一走命令层（`@detter/shared/commands` + `@/commands/executor`）：
 * 同一套规则（坐标推象限、完成时间、软删除）在网页与 MCP 之间只有一份实现。
 *
 * 坐标语义：posX/posY 是全平面坐标（x = 紧急度，y = 纵向屏幕位置）。
 * `quadrant` 仍然写库，但**由坐标推导**——任何写入坐标的路径都经过同一条命令，
 * 因此不会出现「坐标在 Q1、quadrant 还写着 Q2」的漂移。
 */

function taskFrom(result: ClientCommandResult): Task {
  const row = result.rows.find((item) => item.entity === "task");
  if (!row) throw new Error("命令没有产出任务");
  return row.payload as unknown as Task;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

/** 新建任务至少要自己带 id 与时间戳：离线时没人能替我们发号。 */
export interface NewTaskInput {
  title: string;
  /** 全平面坐标；不传则落在 Q2 近中心处 */
  posX?: number;
  posY?: number;
  goalId?: string | null;
  source?: TaskSource;
  notes?: string;
  dueAt?: number | null;
  startAt?: number | null;
  tags?: string[];
  sortIndex?: number;
}

/**
 * 新建任务的输入（纯函数，供预览与单测使用）。
 *
 * 坐标 → 象限的换算与命令层共用 `@detter/shared/quadrant`，因此这里算出来的
 * quadrant 与真正落库时的值一定一致。
 */
export function buildTaskInput(input: NewTaskInput, now: number = Date.now()): TaskInput {
  const posX = clamp01(input.posX ?? DEFAULT_PLANE_POSITION.x);
  const posY = clamp01(input.posY ?? DEFAULT_PLANE_POSITION.y);
  return {
    id: uuidv7(now),
    title: input.title,
    notes: input.notes ?? "",
    status: "todo",
    // 象限不是用户输入，而是坐标的函数
    quadrant: quadrantFromPosition(posX, posY),
    manualQuadrant: true,
    posX,
    posY,
    goalId: input.goalId ?? null,
    source: input.source ?? "manual",
    startAt: input.startAt ?? null,
    dueAt: input.dueAt ?? null,
    tags: input.tags ?? [],
    sortIndex: input.sortIndex ?? 0,
    createdAt: now,
    updatedAt: now,
  };
}

export async function createTask(input: NewTaskInput): Promise<Task> {
  const result = await executeCommand("task.create", buildTaskInput(input));
  return taskFrom(result);
}

/**
 * 所有 patch 的统一出口：坐标与象限的联动由 `task.update` 命令负责。
 * 这样详情面板改象限、拖拽落点、精确坐标三个入口共用同一条不变量。
 */
export async function patchTask(task: Task, patch: Partial<Task>): Promise<Task> {
  const result = await executeCommand("task.update", { id: task.id, ...patch });
  return taskFrom(result);
}

export async function setTaskDone(task: Task, done: boolean): Promise<Task> {
  const result = await executeCommand("task.complete", { id: task.id, done });
  // 幂等：已经是目标状态时命令不写库，直接返回原任务
  return result.rows.length > 0 ? taskFrom(result) : { ...task, status: done ? "done" : "todo" };
}

export function toggleTaskDone(task: Task): Promise<Task> {
  return setTaskDone(task, !(task.status === "done"));
}

/** 把任务放进指定象限，保留它在原象限里的相对位置。 */
export async function moveTask(
  task: Task,
  quadrant: Quadrant,
  patch: Partial<Task> = {},
): Promise<Task> {
  if (patch.posX !== undefined || patch.posY !== undefined) {
    return patchTask(task, { ...patch, manualQuadrant: true });
  }
  const extra = Object.keys(patch).length > 0;
  if (extra) {
    // 同时改别的字段时走 update：坐标换算仍由同一条命令规则完成
    const point = resolveTaskPoint(task);
    const next = relocateToQuadrant(point.x, point.y, quadrant);
    return patchTask(task, { ...patch, posX: next.x, posY: next.y, manualQuadrant: true });
  }
  const result = await executeCommand("task.move", { id: task.id, quadrant });
  return taskFrom(result);
}

/** 拖拽落点：坐标即事实，象限由命令推导。 */
export function placeTask(task: Task, posX: number, posY: number): Promise<Task> {
  return executeCommand("task.move", {
    id: task.id,
    posX: clamp01(posX),
    posY: clamp01(posY),
  }).then(taskFrom);
}

export function setTaskPosition(task: Task, posX: number, posY: number): Promise<Task> {
  return placeTask(task, posX, posY);
}

export function setTaskGoal(task: Task, goalId: string | null): Promise<Task> {
  return patchTask(task, { goalId });
}

/**
 * 软删除：命令写墓碑，UI 立刻移除。
 * 撤销时用同一份快照按原 id 写回（restoreTask 仍是旧路径，见报告「未迁移清单」）。
 */
export async function removeTask(task: Task): Promise<boolean> {
  try {
    const result = await executeCommand("task.delete", { id: task.id });
    return result.rows.length > 0;
  } catch (error) {
    // 任务可能已经被同步下来的墓碑删掉了：删除是幂等的，不把「本来就没有」当失败
    if (error instanceof CommandError && error.code === "not_found") return false;
    throw error;
  }
}

export function restoreTask(task: Task): Promise<Task> {
  return saveEntity("task", { ...task, deletedAt: null } as unknown as Record<string, unknown>).then(
    (row) => row as unknown as Task,
  );
}
