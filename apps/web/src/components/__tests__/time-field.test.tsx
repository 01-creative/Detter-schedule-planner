import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DateTimeField, TimeField, joinDateTimeValue, splitDateTimeValue } from "@detter/ui";

/**
 * 时间选择控件的回归用例（用户反馈：原生 time 滚轮列「太敏感，鼠标不好选」）。
 *
 * 这里钉住四件事：
 * 1. 小时/分钟靠点选，00:00、23:59 和任意分钟都能选到，回调值正确；
 * 2. 空值 / 清空 / 重新赋值 / 禁用态可用；
 * 3. 滚轮事件绝不改值（聚焦时只让下拉失焦，未聚焦时什么都不做）；
 * 4. 可访问名称齐全、不产生重复 id。
 */

function localToday(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function TimeHarness({
  initial = "09:05",
  ...field
}: {
  initial?: string;
  allowEmpty?: boolean;
  clearable?: boolean;
  disabled?: boolean;
}) {
  const [value, setValue] = useState(initial);
  return (
    <div>
      <TimeField label="开始时间" value={value} onChange={setValue} {...field} />
      <output data-testid="value">{value}</output>
    </div>
  );
}

function DateTimeHarness({
  initial = "",
  defaultTime,
  disabled,
}: {
  initial?: string;
  defaultTime?: string;
  disabled?: boolean;
}) {
  const [value, setValue] = useState(initial);
  return (
    <div>
      <DateTimeField
        label="开始时间"
        value={value}
        onChange={setValue}
        defaultTime={defaultTime}
        disabled={disabled}
      />
      <output data-testid="value">{value}</output>
    </div>
  );
}

const timeValue = () => screen.getByTestId("value").textContent;

describe("TimeField：点选小时/分钟", () => {
  it("可访问名称：组名 + 小时/分钟/清除各自可读，不产生重复 id", () => {
    render(<TimeHarness />);
    expect(screen.getByRole("group", { name: "开始时间" })).toBeInTheDocument();
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("09");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("05");
    expect(screen.getByRole("button", { name: "开始时间 · 清除" })).toBeInTheDocument();

    expect(screen.getByLabelText("开始时间 · 小时").id).toBe("");
    expect(screen.getByLabelText("开始时间 · 分钟").id).toBe("");
  });

  it("点选小时/分钟后回调正确值（上午改下午、任意分钟 23:59、00:00）", async () => {
    const user = userEvent.setup();
    render(<TimeHarness initial="09:05" />);
    const hour = screen.getByLabelText("开始时间 · 小时");
    const minute = screen.getByLabelText("开始时间 · 分钟");

    await user.selectOptions(hour, "14");
    expect(timeValue()).toBe("14:05");

    await user.selectOptions(minute, "30");
    expect(timeValue()).toBe("14:30");

    // 上午改下午：只动小时，分钟保留
    await user.selectOptions(hour, "09");
    expect(timeValue()).toBe("09:30");
    await user.selectOptions(hour, "15");
    expect(timeValue()).toBe("15:30");

    // 分钟精确到 1 分钟：23:59
    await user.selectOptions(hour, "23");
    await user.selectOptions(minute, "59");
    expect(timeValue()).toBe("23:59");

    // 00:00
    await user.selectOptions(hour, "00");
    await user.selectOptions(minute, "00");
    expect(timeValue()).toBe("00:00");
  });

  it("空值：两个下拉显示 --；先选小时或分钟会自动补另一段；可清空", async () => {
    const user = userEvent.setup();
    render(<TimeHarness initial="" />);
    const hour = screen.getByLabelText("开始时间 · 小时");
    const minute = screen.getByLabelText("开始时间 · 分钟");

    expect(hour).toHaveValue("");
    expect(minute).toHaveValue("");
    expect(screen.queryByRole("button", { name: "开始时间 · 清除" })).not.toBeInTheDocument();

    // 先选小时：分钟缺省 00
    await user.selectOptions(hour, "08");
    expect(timeValue()).toBe("08:00");

    // 清除按钮一次清空
    await user.click(screen.getByRole("button", { name: "开始时间 · 清除" }));
    expect(timeValue()).toBe("");
    expect(hour).toHaveValue("");
    expect(minute).toHaveValue("");

    // 先选分钟：小时缺省 00
    await user.selectOptions(minute, "45");
    expect(timeValue()).toBe("00:45");

    // 把小时选回「--」也等于清空
    await user.selectOptions(hour, "");
    expect(timeValue()).toBe("");
    expect(minute).toHaveValue("");
  });

  it("allowEmpty=false / clearable=false：不提供 -- 与清除按钮，选项覆盖 24×60", () => {
    render(
      <TimeField
        label="开始时间"
        value="09:05"
        onChange={() => undefined}
        allowEmpty={false}
        clearable={false}
      />,
    );
    const hour = screen.getByLabelText("开始时间 · 小时") as HTMLSelectElement;
    const minute = screen.getByLabelText("开始时间 · 分钟") as HTMLSelectElement;
    expect(hour.options).toHaveLength(24);
    expect(minute.options).toHaveLength(60);
    expect(Array.from(hour.options).some((option) => option.value === "")).toBe(false);
    expect(minute.options[59]?.value).toBe("59");
    expect(screen.queryByRole("button", { name: "开始时间 · 清除" })).not.toBeInTheDocument();
  });

  it("禁用态：小时、分钟、清除都 disabled", () => {
    render(<TimeHarness initial="09:05" disabled />);
    expect(screen.getByLabelText("开始时间 · 小时")).toBeDisabled();
    expect(screen.getByLabelText("开始时间 · 分钟")).toBeDisabled();
    expect(screen.getByRole("button", { name: "开始时间 · 清除" })).toBeDisabled();
  });

  it("键盘可达：Tab 依次进入小时、分钟、清除", async () => {
    const user = userEvent.setup();
    render(<TimeHarness />);
    await user.tab();
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "开始时间 · 清除" })).toHaveFocus();
  });

  it("滚轮不会误改值：聚焦时滚轮只让下拉失焦，未聚焦时也不触发 onChange", () => {
    const onChange = vi.fn();
    render(<TimeField label="开始时间" value="09:05" onChange={onChange} />);
    const hour = screen.getByLabelText("开始时间 · 小时");
    const minute = screen.getByLabelText("开始时间 · 分钟");

    hour.focus();
    expect(hour).toHaveFocus();
    fireEvent.wheel(hour, { deltaY: 120 });
    expect(onChange).not.toHaveBeenCalled();
    expect(hour).toHaveValue("09");
    expect(hour).not.toHaveFocus();

    // 未聚焦时滚轮 = 滚页面：值也不能变
    fireEvent.wheel(minute, { deltaY: 240 });
    expect(onChange).not.toHaveBeenCalled();
    expect(minute).toHaveValue("05");

    // 聚焦在分钟上同理
    minute.focus();
    fireEvent.wheel(minute, { deltaY: 240 });
    expect(onChange).not.toHaveBeenCalled();
    expect(minute).toHaveValue("05");
    expect(minute).not.toHaveFocus();
  });
});

describe("DateTimeField：日期 + 时刻组合", () => {
  it("纯函数：split / join 只在两半齐全时给出值", () => {
    expect(splitDateTimeValue("2026-12-16T14:30")).toEqual({ date: "2026-12-16", time: "14:30" });
    expect(splitDateTimeValue("2026-12-16T9:05")).toEqual({ date: "2026-12-16", time: "09:05" });
    expect(splitDateTimeValue("")).toEqual({ date: "", time: "" });
    expect(splitDateTimeValue("2026-12-16")).toEqual({ date: "", time: "" });
    expect(splitDateTimeValue("2026-12-16T25:00")).toEqual({ date: "", time: "" });
    expect(joinDateTimeValue("2026-12-16", "14:30")).toBe("2026-12-16T14:30");
    expect(joinDateTimeValue("", "14:30")).toBe("");
    expect(joinDateTimeValue("2026-12-16", "")).toBe("");
  });

  it("先选日期补默认时刻，再点选小时/分钟；改日期保留时刻", async () => {
    const user = userEvent.setup();
    render(<DateTimeHarness />);
    const date = screen.getByLabelText("开始时间 · 日期");
    const hour = screen.getByLabelText("开始时间 · 小时");
    const minute = screen.getByLabelText("开始时间 · 分钟");

    expect(date).toHaveValue("");
    // 空值时时刻下拉先显示默认时刻（09:00），方便直接点选
    expect(hour).toHaveValue("09");
    expect(minute).toHaveValue("00");
    expect(screen.queryByRole("button", { name: "开始时间 · 清除" })).not.toBeInTheDocument();

    fireEvent.change(date, { target: { value: "2026-12-16" } });
    expect(timeValue()).toBe("2026-12-16T09:00");

    await user.selectOptions(hour, "14");
    expect(timeValue()).toBe("2026-12-16T14:00");
    await user.selectOptions(minute, "59");
    expect(timeValue()).toBe("2026-12-16T14:59");

    // 只改日期：时刻保留（23:59 这类任意分钟不能丢）
    fireEvent.change(date, { target: { value: "2026-12-17" } });
    expect(timeValue()).toBe("2026-12-17T14:59");
  });

  it("defaultTime 可定制：截止类默认 23:59", () => {
    render(<DateTimeHarness defaultTime="23:59" />);
    fireEvent.change(screen.getByLabelText("开始时间 · 日期"), {
      target: { value: "2026-12-20" },
    });
    expect(timeValue()).toBe("2026-12-20T23:59");
  });

  it("只改时刻：已有日期保留；日期为空时以今天补齐", () => {
    const { unmount } = render(<DateTimeHarness initial="2026-12-16T09:00" />);
    fireEvent.change(screen.getByLabelText("开始时间 · 分钟"), { target: { value: "30" } });
    expect(timeValue()).toBe("2026-12-16T09:30");
    unmount();

    const before = localToday();
    render(<DateTimeHarness initial="" />);
    fireEvent.change(screen.getByLabelText("开始时间 · 小时"), { target: { value: "15" } });
    const after = localToday();
    expect([`${before}T15:00`, `${after}T15:00`]).toContain(timeValue());
  });

  it("清空：一次清掉日期与时刻，输出空串；清空后再选日期回到默认时刻", async () => {
    const user = userEvent.setup();
    render(<DateTimeHarness initial="2026-12-16T14:30" />);
    const date = screen.getByLabelText("开始时间 · 日期");
    expect(date).toHaveValue("2026-12-16");
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("14");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("30");

    await user.click(screen.getByRole("button", { name: "开始时间 · 清除" }));
    expect(timeValue()).toBe("");
    expect(date).toHaveValue("");
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("09");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("00");

    fireEvent.change(date, { target: { value: "2027-01-02" } });
    expect(timeValue()).toBe("2027-01-02T09:00");
  });

  it("重新赋值：受控值变化后日期与时刻同步；空值清掉全部控件", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <DateTimeField label="开始时间" value="2026-12-16T14:30" onChange={onChange} />,
    );
    expect(screen.getByLabelText("开始时间 · 日期")).toHaveValue("2026-12-16");
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("14");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("30");

    rerender(<DateTimeField label="开始时间" value="2027-02-03T23:59" onChange={onChange} />);
    expect(screen.getByLabelText("开始时间 · 日期")).toHaveValue("2027-02-03");
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("23");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("59");

    rerender(<DateTimeField label="开始时间" value="" onChange={onChange} />);
    expect(screen.getByLabelText("开始时间 · 日期")).toHaveValue("");
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("09");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("00");
    expect(screen.queryByRole("button", { name: "开始时间 · 清除" })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("字段可访问名称：组「开始时间」、日期/小时/分钟/清除；滚轮不改值", () => {
    const onChange = vi.fn();
    render(<DateTimeField label="开始时间" value="2026-12-16T14:30" onChange={onChange} />);
    expect(screen.getByRole("group", { name: "开始时间" })).toBeInTheDocument();
    expect(screen.getByLabelText("开始时间 · 日期")).toBeInTheDocument();
    expect(screen.getByLabelText("开始时间 · 小时")).toBeInTheDocument();
    expect(screen.getByLabelText("开始时间 · 分钟")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始时间 · 清除" })).toBeInTheDocument();

    const hour = screen.getByLabelText("开始时间 · 小时");
    hour.focus();
    fireEvent.wheel(hour, { deltaY: 120 });
    expect(onChange).not.toHaveBeenCalled();
    expect(hour).not.toHaveFocus();
  });

  it("禁用态：日期、小时、分钟、清除全部 disabled", () => {
    render(<DateTimeHarness initial="2026-12-16T14:30" disabled />);
    expect(screen.getByLabelText("开始时间 · 日期")).toBeDisabled();
    expect(screen.getByLabelText("开始时间 · 小时")).toBeDisabled();
    expect(screen.getByLabelText("开始时间 · 分钟")).toBeDisabled();
    expect(screen.getByRole("button", { name: "开始时间 · 清除" })).toBeDisabled();
  });
});
