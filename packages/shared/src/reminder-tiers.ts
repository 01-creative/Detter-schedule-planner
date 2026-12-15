/**
 * 提醒分档：按「创建时间 → 截止时间」的跨度决定保留哪几档。
 *
 * 用户原话：
 *   「分为三档提醒：提前三天、提前 24 小时、提前 2 小时；
 *     创建时间与截止时间之间大于 168 小时的采用完整三档；
 *     大于 32 小时的保留后两档；
 *     小于 32 小时的保留最后一档。」
 *
 * 为什么按跨度裁档：给一个「今天下午才建、明天下午就截止」的任务排
 * 「提前三天」的提醒，提醒时间点在任务创建之前，永远不可能触发；
 * 反而会让用户觉得提醒时有时无。
 *
 * 边界取「大于」：span 恰好 168h / 32h 时不算满足「大于」，落进更少一档。
 * 这里是分钟偏移（与 Task.remindOffsets 的单位一致），升序。
 */
export const REMINDER_TIER_DAYS_3_MIN = 3 * 24 * 60;
export const REMINDER_TIER_HOURS_24_MIN = 24 * 60;
export const REMINDER_TIER_HOURS_2_MIN = 2 * 60;

/** 超过这个跨度才给「三天前」这一档 */
export const REMINDER_TIER_THREE_MIN_SPAN_MS = 168 * 60 * 60 * 1000;
/** 超过这个跨度才给「24 小时前」这一档 */
export const REMINDER_TIER_TWO_MIN_SPAN_MS = 32 * 60 * 60 * 1000;

/**
 * 按创建时间与提醒基准时间（startAt ?? dueAt）的跨度，给出该任务适用的提前量。
 * 返回的数组是升序的分钟数，空数组表示任务没有时间点、不需要提醒。
 */
export function reminderTierOffsets(createdAt: number, baseAt: number): number[] {
  if (!Number.isFinite(createdAt) || !Number.isFinite(baseAt)) return [];
  const span = baseAt - createdAt;
  if (span > REMINDER_TIER_THREE_MIN_SPAN_MS) {
    return [REMINDER_TIER_HOURS_2_MIN, REMINDER_TIER_HOURS_24_MIN, REMINDER_TIER_DAYS_3_MIN];
  }
  if (span > REMINDER_TIER_TWO_MIN_SPAN_MS) {
    return [REMINDER_TIER_HOURS_2_MIN, REMINDER_TIER_HOURS_24_MIN];
  }
  return [REMINDER_TIER_HOURS_2_MIN];
}
