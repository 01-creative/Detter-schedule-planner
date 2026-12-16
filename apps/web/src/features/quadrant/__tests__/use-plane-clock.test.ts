import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { PLANE_IDLE_TICK_MS, PLANE_MOTION_TICK_MS, usePlaneClock } from "../use-plane-clock";

/**
 * 平面时钟的节奏约定：
 * - 没有运动任务时按 30 秒走（只为了完成 24 小时的点消失），静止点不被每秒重算；
 * - 有运动任务时按 1 秒走，圆点才能平滑前进；
 * - 从「有运动」切回「无运动」时定时器跟着降频。
 *
 * 这是性能取舍的可测部分；用假时钟验证真实调度，而不是只看常量。
 */
describe("usePlaneClock：按是否有运动任务选刷新节奏", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 16, 10, 0, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("静止时 1 秒内不刷新，30 秒才刷新一次", () => {
    const start = Date.now();
    const { result } = renderHook(({ moving }) => usePlaneClock(moving), {
      initialProps: { moving: false },
    });
    expect(result.current).toBe(start);

    act(() => {
      vi.advanceTimersByTime(PLANE_MOTION_TICK_MS);
    });
    expect(result.current).toBe(start); // 没有每秒 tick

    act(() => {
      vi.advanceTimersByTime(PLANE_IDLE_TICK_MS - PLANE_MOTION_TICK_MS);
    });
    expect(result.current).toBe(start + PLANE_IDLE_TICK_MS);
  });

  it("有运动任务时每秒刷新；切回静止后又回到 30 秒节奏", () => {
    const start = Date.now();
    const { result, rerender } = renderHook(({ moving }) => usePlaneClock(moving), {
      initialProps: { moving: true },
    });

    act(() => {
      vi.advanceTimersByTime(PLANE_MOTION_TICK_MS * 3);
    });
    expect(result.current).toBe(start + PLANE_MOTION_TICK_MS * 3);

    rerender({ moving: false });
    const atSwitch = Date.now();
    act(() => {
      vi.advanceTimersByTime(PLANE_IDLE_TICK_MS - 1000);
    });
    expect(result.current).toBe(atSwitch); // 切回静止后不再按秒跳
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(atSwitch + PLANE_IDLE_TICK_MS);
  });
});
