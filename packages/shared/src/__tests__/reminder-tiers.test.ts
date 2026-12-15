import { describe, expect, it } from "vitest";
import {
  REMINDER_TIER_DAYS_3_MIN,
  REMINDER_TIER_HOURS_24_MIN,
  REMINDER_TIER_HOURS_2_MIN,
  reminderTierOffsets,
} from "../reminder-tiers";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * 三档提醒的裁档规则（用户原话）：
 *   span > 168h → 3 天 / 24 小时 / 2 小时 三档
 *   span > 32h  → 24 小时 / 2 小时 两档
 *   span ≤ 32h  → 只留 2 小时一档
 */
describe("reminderTierOffsets：按创建→截止跨度裁档", () => {
  const created = 1_700_000_000_000;
  const end = created + 400 * DAY;

  it("跨度大于 168 小时：完整三档", () => {
    expect(reminderTierOffsets(created, end)).toEqual([
      REMINDER_TIER_HOURS_2_MIN,
      REMINDER_TIER_HOURS_24_MIN,
      REMINDER_TIER_DAYS_3_MIN,
    ]);
  });

  it("跨度大于 32 小时但不超过 168 小时：后两档", () => {
    expect(reminderTierOffsets(created, created + 100 * HOUR)).toEqual([
      REMINDER_TIER_HOURS_2_MIN,
      REMINDER_TIER_HOURS_24_MIN,
    ]);
  });

  it("跨度不超过 32 小时：只留最后一档", () => {
    expect(reminderTierOffsets(created, created + 20 * HOUR)).toEqual([REMINDER_TIER_HOURS_2_MIN]);
    expect(reminderTierOffsets(created, created + 1 * HOUR)).toEqual([REMINDER_TIER_HOURS_2_MIN]);
  });

  it("边界按「大于」算：正好 168h / 32h 落进更少一档", () => {
    expect(reminderTierOffsets(created, created + 168 * HOUR)).toEqual([
      REMINDER_TIER_HOURS_2_MIN,
      REMINDER_TIER_HOURS_24_MIN,
    ]);
    expect(reminderTierOffsets(created, created + 32 * HOUR)).toEqual([REMINDER_TIER_HOURS_2_MIN]);
  });

  it("非法时间戳返回空数组（不抛错）", () => {
    expect(reminderTierOffsets(Number.NaN, end)).toEqual([]);
    expect(reminderTierOffsets(created, Number.NaN)).toEqual([]);
  });
});
