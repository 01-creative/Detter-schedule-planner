import type { Goal, Task } from "@detter/shared";

/**
 * 一个点的颜色从哪里来。
 *
 * 优先级只有一条：**任务自己的颜色 → 所属目标的颜色 → 默认灰**。
 * 平面圆点、悬停卡、右栏工作项卡都调这一个函数，
 * 避免三处各写一遍顺序、最后出现「平面上变了、右栏没变」。
 *
 * 为什么默认色是灰而不是某个象限色：灰代表「这个人还没给这件事分类」，
 * 象限信息已经由卡片左侧的 2px 竖条表达，圆点不必再重复一次。
 */
export const DEFAULT_TASK_COLOR = "#94a3b8";

export interface ColoredTask {
  color?: string | null;
}

export function resolveTaskColor(
  task: ColoredTask,
  goal?: Pick<Goal, "color"> | null,
): string {
  const own = task.color?.trim();
  if (own) return own;
  const goalColor = goal?.color?.trim();
  if (goalColor) return goalColor;
  return DEFAULT_TASK_COLOR;
}
