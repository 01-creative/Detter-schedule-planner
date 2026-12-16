import { useNow } from "@/lib/use-now";

/**
 * 四象限平面的「现在」。
 *
 * 为什么不用 useNow(1000) 一刀切：
 * - 没有运动任务时，平面只需要每 30 秒检查一次「完成超 24 小时的点该消失」；
 * - 有运动任务时，带速度的点需要每秒前进，否则看起来是一跳一跳的。
 *
 * 所以这里按 hasMovingTasks 选节奏：有矢量 → 1 秒；没有 → 30 秒。
 * 静止的任务在两种节奏下坐标都不变，不会因为「有人设了矢量」而被挪动。
 * 定时器与「节奏切换 / 聚焦时立刻对齐」的细节都收在 lib/use-now 的 useNow 里。
 */
export const PLANE_MOTION_TICK_MS = 1000;
export const PLANE_IDLE_TICK_MS = 30_000;

export function usePlaneClock(hasMovingTasks: boolean): number {
  return useNow(hasMovingTasks ? PLANE_MOTION_TICK_MS : PLANE_IDLE_TICK_MS);
}
