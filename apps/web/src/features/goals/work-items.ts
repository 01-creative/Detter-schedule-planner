import type { Task } from "@detter/shared";

/**
 * 右栏「工作项」列表的纯规则：排序与读数列。
 *
 * 为什么不复用目标栏的 `sortGoals`：目标有 sortIndex（人手工排的），
 * 而任务没有「人造顺序」这回事——用户看这一栏的顺序是**时间语义**：
 * 先看快到期的事，再看到最近记下来的事。
 *
 * 规则（用户原话的直译）：
 *   1) 有截止的按截止时间升序（越急越靠上）；
 *   2) 没有截止的按创建时间倒序（刚记的排前面）；
 *   3) 同一组内用 id 兜底，保证两次渲染顺序稳定、不闪；
 *   4) **已完成 / 已放弃的排到最下面**（用户：「已经完成的工作项目放在工作栏最下面」），
 *      组内按完成时间倒序——刚完成的排前面。
 */

/** 已完成的任务在四象限里多留 24 小时，之后从图上消失（工作记录仍在右栏和详情里）。 */
export const DONE_PLANE_TTL_MS = 24 * 60 * 60 * 1000;

function dueOf(task: Task): number | null {
  return typeof task.dueAt === "number" && Number.isFinite(task.dueAt) ? task.dueAt : null;
}

/** 已完成或已放弃：不再需要「先做哪件」的排序，统一沉底。 */
export function isFinished(task: Pick<Task, "status">): boolean {
  return task.status === "done" || task.status === "dropped";
}

/** 完成时刻：优先 completedAt，老数据没有就退回 updatedAt。 */
export function finishedAtOf(
  task: Pick<Task, "status" | "completedAt" | "updatedAt">,
): number | null {
  if (!isFinished(task)) return null;
  if (typeof task.completedAt === "number" && Number.isFinite(task.completedAt))
    return task.completedAt;
  if (typeof task.updatedAt === "number" && Number.isFinite(task.updatedAt)) return task.updatedAt;
  return null;
}

/**
 * 是否应该从四象限平面隐藏。
 *
 * 只有「已完成」才隐藏（用户只说完成）；已放弃的点保留在原位（淡显），
 * 以免有人把任务拖到「不做」之后找不到它做过的痕迹。
 * 完成不足 24 小时的仍然显示，给用户一点反悔与回看的时间。
 */
export function isHiddenFromPlane(
  task: Pick<Task, "status" | "completedAt" | "updatedAt">,
  now: number = Date.now(),
): boolean {
  if (task.status !== "done") return false;
  const at = finishedAtOf(task);
  if (at === null) return false;
  return now - at >= DONE_PLANE_TTL_MS;
}

export function sortWorkItems(tasks: readonly Task[]): Task[] {
  const activeWithDue: Task[] = [];
  const activeWithoutDue: Task[] = [];
  const finished: Task[] = [];

  for (const task of tasks) {
    if (isFinished(task)) {
      finished.push(task);
      continue;
    }
    if (dueOf(task) === null) activeWithoutDue.push(task);
    else activeWithDue.push(task);
  }

  activeWithDue.sort((left, right) => {
    const dueDiff = (dueOf(left) ?? 0) - (dueOf(right) ?? 0);
    if (dueDiff !== 0) return dueDiff;
    return right.createdAt - left.createdAt || left.id.localeCompare(right.id);
  });

  activeWithoutDue.sort(
    (left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id),
  );

  finished.sort((left, right) => {
    const finishDiff = (finishedAtOf(right) ?? 0) - (finishedAtOf(left) ?? 0);
    if (finishDiff !== 0) return finishDiff;
    // 同一时刻完成：已完成的排在已放弃前面
    if (left.status !== right.status) return left.status === "done" ? -1 : 1;
    return left.id.localeCompare(right.id);
  });

  return [...activeWithDue, ...activeWithoutDue, ...finished];
}

/** 逾期：有截止、已经过点，而且还没完成/没放弃。 */
export function isOverdue(task: Task, now: number = Date.now()): boolean {
  const due = dueOf(task);
  if (due === null || due >= now) return false;
  return task.status !== "done" && task.status !== "dropped";
}

/** 卡片上的读数：紧急 0.72 · 重要 0.80（与平面上拖动时的读数同一句） */
export function axisReadout(posX: number, posY: number): string {
  return `紧急 ${posX.toFixed(2)} · 重要 ${(1 - posY).toFixed(2)}`;
}
