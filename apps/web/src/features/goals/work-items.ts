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
 *   3) 同一组内用 id 兜底，保证两次渲染顺序稳定、不闪。
 */

function dueOf(task: Task): number | null {
  return typeof task.dueAt === "number" && Number.isFinite(task.dueAt) ? task.dueAt : null;
}

export function sortWorkItems(tasks: readonly Task[]): Task[] {
  const withDue: Task[] = [];
  const withoutDue: Task[] = [];
  for (const task of tasks) {
    if (dueOf(task) === null) withoutDue.push(task);
    else withDue.push(task);
  }

  withDue.sort((left, right) => {
    const dueDiff = (dueOf(left) ?? 0) - (dueOf(right) ?? 0);
    if (dueDiff !== 0) return dueDiff;
    return right.createdAt - left.createdAt || left.id.localeCompare(right.id);
  });

  withoutDue.sort(
    (left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id),
  );

  return [...withDue, ...withoutDue];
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
