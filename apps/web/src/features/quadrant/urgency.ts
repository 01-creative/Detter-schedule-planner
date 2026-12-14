export type UrgencyLevel = "calm" | "soon" | "critical" | "overdue";

/**
 * 一个点的「紧迫度」——只用来驱动圆点动效，不参与排序或象限判定。
 *
 * 为什么单独一个文件：这是纯函数，能被单测钉死节奏（周期、放大比例），
 * 免得动效参数散在 JSX 里、以后谁都说不清「3 天到底抖成什么样」。
 *
 * 用户原话：「截止日期三天以内的效果越来越快，越来越明显；2 个小时以内的
 * 开始闪烁并淡淡发十字光；过期的闪烁并带淡红色底光」，并且**时间较长的点
 * 要克制**（5 秒周期、放大 20% 这类，不抢重点）。
 */
export interface UrgencyPulse {
  level: UrgencyLevel;
  /** 呼吸/闪烁周期（毫秒）；calm 时为 0，表示不动 */
  periodMs: number;
  /** 放大峰值：1.2 表示放大 20% */
  scale: number;
}

export const SOON_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
export const CRITICAL_WINDOW_MS = 2 * 60 * 60 * 1000;

/** 3 天外的点：周期 5 秒、放大 20%（克制档） */
const SOON_SLOW_PERIOD_MS = 5000;
const SOON_SLOW_SCALE = 1.2;
/** 逼近 2 小时：周期 2 秒、放大 32%（明显档） */
const SOON_FAST_PERIOD_MS = 2000;
const SOON_FAST_SCALE = 1.32;
/** 临界与过期：闪烁 */
const CRITICAL_PERIOD_MS = 1400;
const OVERDUE_PERIOD_MS = 1100;

export const CALM_PULSE: UrgencyPulse = { level: "calm", periodMs: 0, scale: 1 };

export interface UrgencyInput {
  dueAt?: number | null;
  startAt?: number | null;
  status?: string | null;
}

/** 取「最该被提醒的时间点」：有截止用截止，否则用开始。 */
export function deadlineOf(task: UrgencyInput): number | null {
  if (typeof task.dueAt === "number") return task.dueAt;
  if (typeof task.startAt === "number") return task.startAt;
  return null;
}

export function urgencyOf(task: UrgencyInput, now: number): UrgencyPulse {
  if (task.status === "done" || task.status === "dropped") return CALM_PULSE;

  const deadline = deadlineOf(task);
  if (deadline === null) return CALM_PULSE;

  const remaining = deadline - now;
  if (remaining <= 0) return { level: "overdue", periodMs: OVERDUE_PERIOD_MS, scale: 1.06 };
  if (remaining <= CRITICAL_WINDOW_MS) return { level: "critical", periodMs: CRITICAL_PERIOD_MS, scale: 1.1 };
  if (remaining > SOON_WINDOW_MS) return CALM_PULSE;

  /*
   * 3 天 → 2 小时之间线性过渡：越近，周期越短、放大越明显。
   * 用「剩余时间占比」而不是分档，避免出现「差 1 分钟就突然换档」的跳变。
   */
  const span = SOON_WINDOW_MS - CRITICAL_WINDOW_MS;
  const t = Math.min(1, Math.max(0, (SOON_WINDOW_MS - remaining) / span));
  return {
    level: "soon",
    periodMs: Math.round(SOON_SLOW_PERIOD_MS + (SOON_FAST_PERIOD_MS - SOON_SLOW_PERIOD_MS) * t),
    scale: Number((SOON_SLOW_SCALE + (SOON_FAST_SCALE - SOON_SLOW_SCALE) * t).toFixed(3)),
  };
}
