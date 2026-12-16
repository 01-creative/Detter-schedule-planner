import { describe, expect, it } from "vitest";
import { fromDatetimeLocalValue, toDatetimeLocalValue } from "../datetime-input";

/**
 * datetime-local 的本地换算：详情面板的起止/截止时间与「设置中止点」对话框共用。
 * 重点校验：分钟精度、空值、非法值，以及往返不丢本地时间。
 */
describe("datetime-input：本地时间与 datetime-local 互转", () => {
  it("时间戳 → 本地字符串（补零）", () => {
    const ts = new Date(2026, 0, 5, 9, 7, 30, 0).getTime();
    expect(toDatetimeLocalValue(ts)).toBe("2026-01-05T09:07");
  });

  it("空值 / 非法值 → 空串", () => {
    expect(toDatetimeLocalValue(null)).toBe("");
    expect(toDatetimeLocalValue(Number.NaN)).toBe("");
    expect(toDatetimeLocalValue(Number.POSITIVE_INFINITY)).toBe("");
  });

  it("字符串 → 本地时间戳，往返一致（秒被截掉）", () => {
    const ts = new Date(2026, 11, 16, 14, 33, 0, 0).getTime();
    const value = toDatetimeLocalValue(ts);
    expect(value).toBe("2026-12-16T14:33");
    expect(fromDatetimeLocalValue(value)).toBe(ts);
  });

  it("空串 / 非法字符串 → null", () => {
    expect(fromDatetimeLocalValue("")).toBeNull();
    expect(fromDatetimeLocalValue("not-a-date")).toBeNull();
  });
});
