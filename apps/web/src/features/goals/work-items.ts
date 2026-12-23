import { DAY, addDays, startOfDay } from "@detter/shared";
import type { PlaneVisibilityRule, Task } from "@detter/shared";
import { RRule } from "rrule";
import {
  fromFloatingDate,
  parseRRuleOptions,
  toFloatingDate,
} from "@/features/calendar/recurrence";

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

/** 平面可见性相关的任务字段（新增字段可缺省，老对象也安全） */
type PlaneVisibilityFields = Pick<Task, "status" | "completedAt" | "updatedAt"> & {
  planeHidden?: boolean | null;
  planeShowFrom?: number | null;
  planeShowRule?: PlaneVisibilityRule | null;
  planeHideAt?: number | null;
  planeHideRule?: PlaneVisibilityRule | null;
  startAt?: number | null;
  dueAt?: number | null;
  createdAt?: number;
  rrule?: string | null;
};

export type PlaneHideReason = "manual" | "done-ttl" | "before-show" | "after-hide";

export interface PlaneVisibilityState {
  hidden: boolean;
  reason: PlaneHideReason | null;
  /** 当前（或最近/下一次）窗口的显示起点与隐藏起点；没有限制时为 null */
  showAt: number | null;
  hideAt: number | null;
  /** 是否配置了显示时间（任意一个字段非空） */
  scheduled: boolean;
}

function asTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 是否配置了平面显示窗口（绝对时间或相对规则任意一个）。 */
export function hasPlaneWindow(task: PlaneVisibilityFields): boolean {
  return (
    asTimestamp(task.planeShowFrom) !== null ||
    task.planeShowRule != null ||
    asTimestamp(task.planeHideAt) !== null ||
    task.planeHideRule != null
  );
}

function anchorAt(
  task: PlaneVisibilityFields,
  anchor: PlaneVisibilityRule["anchor"],
): number | null {
  switch (anchor) {
    case "start":
      return asTimestamp(task.startAt);
    case "due":
      return asTimestamp(task.dueAt);
    case "created":
      return asTimestamp(task.createdAt);
    case "completed": {
      const completed = asTimestamp(task.completedAt);
      if (completed !== null) return completed;
      return isFinished(task) ? asTimestamp(task.updatedAt) : null;
    }
    case "occurrence":
      return asTimestamp(task.startAt) ?? asTimestamp(task.dueAt) ?? asTimestamp(task.createdAt);
  }
}

function ruleThreshold(
  task: PlaneVisibilityFields,
  rule: PlaneVisibilityRule,
  mode: "show" | "hide",
): number | null {
  if (rule.anchor === "occurrence") return null;
  const anchor = anchorAt(task, rule.anchor);
  if (anchor === null) return null;
  // 隐藏按「锚点当天结束后」算：offsetDays=0 → 次日 00:00；负数/正数同样按整天平移。
  if (mode === "show") return addDays(startOfDay(anchor), rule.offsetDays);
  return startOfDay(addDays(startOfDay(anchor), rule.offsetDays + 1));
}

function fixedWindow(task: PlaneVisibilityFields): {
  showAt: number | null;
  hideAt: number | null;
} {
  const shows: number[] = [];
  const hides: number[] = [];
  const showFrom = asTimestamp(task.planeShowFrom);
  if (showFrom !== null) shows.push(showFrom);
  if (task.planeShowRule) {
    const threshold = ruleThreshold(task, task.planeShowRule, "show");
    if (threshold !== null) shows.push(threshold);
  }
  const hideAt = asTimestamp(task.planeHideAt);
  if (hideAt !== null) hides.push(hideAt);
  if (task.planeHideRule) {
    const threshold = ruleThreshold(task, task.planeHideRule, "hide");
    if (threshold !== null) hides.push(threshold);
  }
  return {
    showAt: shows.length > 0 ? Math.max(...shows) : null,
    hideAt: hides.length > 0 ? Math.min(...hides) : null,
  };
}

/**
 * 单次日程窗口：`occurrence` 锚点默认形成「当天 00:00 显示、当天结束后隐藏」。
 * 只有某一侧完全没有显式约束时才补默认值，避免盖掉绝对时间或其它锚点的规则。
 */
function occurrenceWindow(
  task: PlaneVisibilityFields,
  occurrenceStart: number,
): { showAt: number | null; hideAt: number | null } {
  const shows: number[] = [];
  const hides: number[] = [];
  const showFrom = asTimestamp(task.planeShowFrom);
  if (showFrom !== null) shows.push(showFrom);
  const hideAt = asTimestamp(task.planeHideAt);
  if (hideAt !== null) hides.push(hideAt);

  const showRule = task.planeShowRule ?? null;
  const hideRule = task.planeHideRule ?? null;
  if (showRule) {
    if (showRule.anchor === "occurrence") {
      shows.push(addDays(startOfDay(occurrenceStart), showRule.offsetDays));
    } else {
      const threshold = ruleThreshold(task, showRule, "show");
      if (threshold !== null) shows.push(threshold);
    }
  }
  if (hideRule) {
    if (hideRule.anchor === "occurrence") {
      hides.push(startOfDay(addDays(startOfDay(occurrenceStart), hideRule.offsetDays + 1)));
    } else {
      const threshold = ruleThreshold(task, hideRule, "hide");
      if (threshold !== null) hides.push(threshold);
    }
  }
  if (shows.length === 0 && hideRule?.anchor === "occurrence") {
    shows.push(startOfDay(occurrenceStart));
  }
  if (hides.length === 0 && showRule?.anchor === "occurrence") {
    hides.push(startOfDay(addDays(startOfDay(occurrenceStart), 1)));
  }
  return {
    showAt: shows.length > 0 ? Math.max(...shows) : null,
    hideAt: hides.length > 0 ? Math.min(...hides) : null,
  };
}

function usesOccurrenceAnchor(task: PlaneVisibilityFields): boolean {
  return task.planeShowRule?.anchor === "occurrence" || task.planeHideRule?.anchor === "occurrence";
}

/** 取 now 附近的重复日程实例；span 由偏移天数决定，避免偏移很大时漏掉窗口。 */
function recurringOccurrences(task: PlaneVisibilityFields, now: number): number[] {
  if (!task.rrule || typeof task.startAt !== "number") return [];
  const options = parseRRuleOptions(task.rrule);
  if (!options) return [];
  try {
    const rule = new RRule({ ...options, dtstart: toFloatingDate(task.startAt) });
    const maxOffset = Math.max(
      Math.abs(task.planeShowRule?.offsetDays ?? 0),
      Math.abs(task.planeHideRule?.offsetDays ?? 0),
      1,
    );
    const span = (maxOffset + 2) * DAY;
    const set = new Set<number>(
      rule
        .between(toFloatingDate(now - span), toFloatingDate(now + span), true)
        .slice(0, 400)
        .map(fromFloatingDate),
    );
    const previous = rule.before(toFloatingDate(now), true);
    const next = rule.after(toFloatingDate(now), true);
    if (previous) set.add(fromFloatingDate(previous));
    if (next) set.add(fromFloatingDate(next));
    return [...set].sort((left, right) => left - right);
  } catch {
    return [];
  }
}

function finishWindow(
  now: number,
  showAt: number | null,
  hideAt: number | null,
  scheduled: boolean,
): PlaneVisibilityState {
  if (showAt !== null && now < showAt) {
    return { hidden: true, reason: "before-show", showAt, hideAt, scheduled };
  }
  if (hideAt !== null && now >= hideAt) {
    return { hidden: true, reason: "after-hide", showAt, hideAt, scheduled };
  }
  return { hidden: false, reason: null, showAt, hideAt, scheduled };
}

/**
 * 四象限平面可见性：
 * - 已完成：手动隐藏（planeHidden）或完成满 24h 自动隐藏（与旧规则一致）；
 * - 其它情况按显示窗口：未到 planeShowFrom / 相对显示时间，或已到 planeHideAt / 相对隐藏时间；
 * - 重复日程的 `occurrence` 锚点按每一次发生计算，因此「当天显示」只在发生日出现。
 * 未配置窗口的任务保持旧行为（未完成永远显示）。
 */
export function getPlaneVisibility(
  task: PlaneVisibilityFields,
  now: number = Date.now(),
): PlaneVisibilityState {
  const scheduled = hasPlaneWindow(task);
  if (task.status === "done" && task.planeHidden === true) {
    return { hidden: true, reason: "manual", showAt: null, hideAt: null, scheduled };
  }
  if (task.status === "done") {
    const at = finishedAtOf(task);
    if (at !== null && now - at >= DONE_PLANE_TTL_MS) {
      return { hidden: true, reason: "done-ttl", showAt: null, hideAt: null, scheduled };
    }
  }
  if (!scheduled) {
    return { hidden: false, reason: null, showAt: null, hideAt: null, scheduled: false };
  }

  if (usesOccurrenceAnchor(task)) {
    const occurrences =
      task.rrule && typeof task.startAt === "number"
        ? recurringOccurrences(task, now)
        : [anchorAt(task, "occurrence")].filter((value): value is number => value !== null);
    if (occurrences.length === 0) {
      const { showAt, hideAt } = fixedWindow(task);
      return finishWindow(now, showAt, hideAt, scheduled);
    }
    const windows = occurrences.map((occurrence) => ({
      ...occurrenceWindow(task, occurrence),
    }));
    const current = windows.find(
      (window) =>
        (window.showAt === null || now >= window.showAt) &&
        (window.hideAt === null || now < window.hideAt),
    );
    if (current) {
      return {
        hidden: false,
        reason: null,
        showAt: current.showAt,
        hideAt: current.hideAt,
        scheduled,
      };
    }
    const upcoming = windows
      .filter((window) => window.showAt !== null && now < window.showAt)
      .sort((left, right) => (left.showAt as number) - (right.showAt as number))[0];
    if (upcoming) {
      return {
        hidden: true,
        reason: "before-show",
        showAt: upcoming.showAt,
        hideAt: upcoming.hideAt,
        scheduled,
      };
    }
    const expired = windows
      .filter((window) => window.hideAt !== null && now >= window.hideAt)
      .sort((left, right) => (right.hideAt as number) - (left.hideAt as number))[0];
    return {
      hidden: true,
      reason: "after-hide",
      showAt: expired?.showAt ?? null,
      hideAt: expired?.hideAt ?? null,
      scheduled,
    };
  }

  const { showAt, hideAt } = fixedWindow(task);
  return finishWindow(now, showAt, hideAt, scheduled);
}

/** 是否应该从四象限平面隐藏。 */
export function isHiddenFromPlane(task: PlaneVisibilityFields, now: number = Date.now()): boolean {
  return getPlaneVisibility(task, now).hidden;
}

export type PlaneVisibilityAction = "hide" | "restore" | null;

/**
 * 已完成任务在「平面可见性」上还能做什么（菜单用）：
 * - 当前在平面上（未隐藏）→ "hide"（从平面隐藏）
 * - 手动隐藏且仍在 24h 窗口内 → "restore"（重新显示在平面）
 * - 已满 24h 自动隐藏 / 手动隐藏后也满 24h → null（时间到了，恢复也不会显示，不给假入口）
 * - 未完成 / 已放弃 → null
 */
export function planeVisibilityAction(
  task: PlaneVisibilityFields,
  now: number = Date.now(),
): PlaneVisibilityAction {
  if (task.status !== "done") return null;
  if (!isHiddenFromPlane(task, now)) return "hide";
  // 手动隐藏才谈恢复；自动隐藏（满 24h）不给恢复项
  if (task.planeHidden !== true) return null;
  const at = finishedAtOf(task);
  if (at === null) return "restore";
  return now - at < DONE_PLANE_TTL_MS ? "restore" : null;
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
