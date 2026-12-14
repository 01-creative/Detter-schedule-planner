import { describe, expect, it } from "vitest";
import {
  CALM_PULSE,
  CRITICAL_WINDOW_MS,
  SOON_WINDOW_MS,
  deadlineOf,
  urgencyOf,
} from "../urgency";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const task = (remaining: number, over: Record<string, unknown> = {}) => ({
  dueAt: NOW + remaining,
  status: "todo",
  ...over,
});

/**
 * 这组测试钉住「节奏」本身：周期和放大比例是用户明确要求的观感参数，
 * 改动它们等于改产品行为，必须有测试挡着。
 */
describe("urgencyOf：圆点节奏", () => {
  it("没有时间点的任务不动", () => {
    expect(urgencyOf({ status: "todo" }, NOW)).toEqual(CALM_PULSE);
  });

  it("3 天以外不动（克制，不抢重点）", () => {
    expect(urgencyOf(task(SOON_WINDOW_MS + 1), NOW).level).toBe("calm");
  });

  it("刚进 3 天：5 秒周期、放大 20%", () => {
    const pulse = urgencyOf(task(SOON_WINDOW_MS - 1000), NOW);
    expect(pulse.level).toBe("soon");
    expect(pulse.periodMs).toBe(5000);
    expect(pulse.scale).toBeCloseTo(1.2, 2);
  });

  it("越接近截止越快、越明显（单调）", () => {
    const far = urgencyOf(task(SOON_WINDOW_MS - DAY), NOW);
    const mid = urgencyOf(task(SOON_WINDOW_MS / 2), NOW);
    const near = urgencyOf(task(CRITICAL_WINDOW_MS + 1000), NOW);
    expect(far.periodMs).toBeGreaterThan(mid.periodMs);
    expect(mid.periodMs).toBeGreaterThan(near.periodMs);
    expect(far.scale).toBeLessThan(mid.scale);
    expect(mid.scale).toBeLessThan(near.scale);
  });

  it("2 小时以内进入闪烁（critical）", () => {
    const pulse = urgencyOf(task(CRITICAL_WINDOW_MS - 1000), NOW);
    expect(pulse.level).toBe("critical");
    expect(pulse.periodMs).toBeLessThan(2000);
  });

  it("时间已过 = 过期闪烁", () => {
    const pulse = urgencyOf(task(-HOUR), NOW);
    expect(pulse.level).toBe("overdue");
    expect(pulse.periodMs).toBeLessThan(1500);
  });

  it("已完成 / 已放弃的点一律不动", () => {
    expect(urgencyOf(task(HOUR, { status: "done" }), NOW)).toEqual(CALM_PULSE);
    expect(urgencyOf(task(-HOUR, { status: "dropped" }), NOW)).toEqual(CALM_PULSE);
  });

  it("没有截止时间时退回开始时间", () => {
    expect(deadlineOf({ dueAt: null, startAt: NOW + HOUR })).toBe(NOW + HOUR);
    expect(urgencyOf({ startAt: NOW - HOUR, status: "todo" }, NOW).level).toBe("overdue");
  });
});
