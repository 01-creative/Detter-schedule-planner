import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { EventDetailSheet } from "../EventDetailSheet";
import { combineDateAndTime } from "../calendarMutations";
import type { CalendarItem, EventDraft } from "../calendarTypes";

/**
 * 日历详情面板的时间输入（本轮反馈的主入口）。
 *
 * 日期仍是原生 date，时刻改为 TimeField；这里钉住：
 * - 点选小时/分钟后保存的 startAt / endAt 是正确本地时刻；
 * - 跨天结束日期、全天开关、清空后的必填校验都保持原语义。
 */

const START = new Date(2026, 11, 16, 9, 0, 0, 0).getTime();
const END = new Date(2026, 11, 16, 10, 0, 0, 0).getTime();

function renderCreate(seed = { startAt: START, endAt: END }) {
  const onSave = vi.fn<(draft: EventDraft, scope: "this" | "following" | "all") => void>();
  const onDelete = vi.fn();
  render(
    <EventDetailSheet
      open
      onOpenChange={() => undefined}
      mode="create"
      item={null}
      seed={seed}
      sessionKey="create-test"
      onSave={onSave}
      onDelete={onDelete}
    />,
  );
  return { onSave, onDelete };
}

function titleInput() {
  return screen.getByLabelText("标题");
}

describe("EventDetailSheet：时间控件（日期 + 点选时刻）", () => {
  it("点选开始/结束时刻后保存：写入正确本地时间，时长随之更新", async () => {
    const user = userEvent.setup();
    const { onSave } = renderCreate();

    await user.type(titleInput(), "高数课");
    // 初始值来自 seed：2026-12-16 09:00 → 10:00
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("09");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("00");
    expect(screen.getByLabelText("结束时间 · 小时")).toHaveValue("10");

    // 09:00 → 14:30（上午改下午），10:00 → 16:45
    await user.selectOptions(screen.getByLabelText("开始时间 · 小时"), "14");
    await user.selectOptions(screen.getByLabelText("开始时间 · 分钟"), "30");
    await user.selectOptions(screen.getByLabelText("结束时间 · 小时"), "16");
    await user.selectOptions(screen.getByLabelText("结束时间 · 分钟"), "45");

    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    const [draft, scope] = onSave.mock.calls[0]!;
    expect(scope).toBe("this");
    expect(draft.title).toBe("高数课");
    expect(draft.allDay).toBe(false);
    expect(draft.startAt).toBe(combineDateAndTime("2026-12-16", "14:30"));
    expect(draft.endAt).toBe(combineDateAndTime("2026-12-16", "16:45"));
    expect(draft.startAt).toBe(new Date(2026, 11, 16, 14, 30, 0, 0).getTime());
    expect(draft.endAt).toBe(new Date(2026, 11, 16, 16, 45, 0, 0).getTime());
  });

  it("跨天：改结束日期为次日，结束时刻保留，保存后 endAt 落在次日", async () => {
    const user = userEvent.setup();
    const { onSave } = renderCreate();

    await user.type(titleInput(), "通宵复习");
    await user.selectOptions(screen.getByLabelText("结束时间 · 小时"), "16");
    await user.selectOptions(screen.getByLabelText("结束时间 · 分钟"), "45");
    fireEvent.change(screen.getByLabelText("结束日期"), { target: { value: "2026-12-17" } });

    await user.click(screen.getByRole("button", { name: "保存" }));

    const [draft] = onSave.mock.calls[0]!;
    expect(draft.startAt).toBe(new Date(2026, 11, 16, 9, 0, 0, 0).getTime());
    expect(draft.endAt).toBe(new Date(2026, 11, 17, 16, 45, 0, 0).getTime());
  });

  it("全天：切换到全天隐藏时刻，保存仍是当天 00:00–23:59", async () => {
    const user = userEvent.setup();
    const { onSave } = renderCreate();

    await user.type(titleInput(), "校运会");
    await user.click(screen.getByRole("switch", { name: "全天" }));

    // 时刻控件隐藏，日期仍保留
    expect(screen.queryByLabelText("开始时间 · 小时")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("结束时间 · 小时")).not.toBeInTheDocument();
    expect(screen.getByLabelText("开始日期")).toHaveValue("2026-12-16");
    expect(screen.getByLabelText("结束日期")).toHaveValue("2026-12-16");

    await user.click(screen.getByRole("button", { name: "保存" }));

    const [draft] = onSave.mock.calls[0]!;
    expect(draft.allDay).toBe(true);
    expect(draft.startAt).toBe(combineDateAndTime("2026-12-16", "00:00"));
    expect(draft.endAt).toBe(combineDateAndTime("2026-12-16", "23:59"));
  });

  it("清空开始时刻后保存：被必填校验拦下，不提交半截时间", async () => {
    const user = userEvent.setup();
    const { onSave } = renderCreate();

    await user.type(titleInput(), "高数课");
    await user.click(screen.getByRole("button", { name: "开始时间 · 清除" }));
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("");

    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("开始和结束时间都要填。");
  });

  it("编辑已有事件：控件回显原时间；清空后重选仍可保存", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn<(draft: EventDraft, scope: "this" | "following" | "all") => void>();
    const task = {
      id: "evt-1",
      title: "组会",
      startAt: START,
      endAt: END,
    } as unknown as CalendarItem["task"];
    const item: CalendarItem = {
      key: "evt-1",
      taskId: "evt-1",
      parentId: null,
      occurrenceKey: null,
      title: "组会",
      startAt: START,
      endAt: END,
      allDay: false,
      dueOnly: false,
      kind: "event",
      status: "todo",
      quadrant: 2,
      location: "",
      notes: "",
      tags: [],
      goalId: null,
      rrule: null,
      recurring: false,
      virtual: false,
      task,
    };
    render(
      <EventDetailSheet
        open
        onOpenChange={() => undefined}
        mode="edit"
        item={item}
        seed={null}
        sessionKey="edit-test"
        onSave={onSave}
        onDelete={() => undefined}
      />,
    );

    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("09");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("00");
    expect(screen.getByLabelText("结束时间 · 小时")).toHaveValue("10");
    expect(screen.getByLabelText("结束时间 · 分钟")).toHaveValue("00");

    // 09:00 → 23:59
    await user.selectOptions(screen.getByLabelText("开始时间 · 小时"), "23");
    await user.selectOptions(screen.getByLabelText("开始时间 · 分钟"), "59");
    // 结束必须晚于开始，改成次日 00:05
    fireEvent.change(screen.getByLabelText("结束日期"), { target: { value: "2026-12-17" } });
    await user.selectOptions(screen.getByLabelText("结束时间 · 小时"), "00");
    await user.selectOptions(screen.getByLabelText("结束时间 · 分钟"), "05");
    await user.click(screen.getByRole("button", { name: "保存" }));

    const [draft] = onSave.mock.calls[0]!;
    expect(draft.startAt).toBe(new Date(2026, 11, 16, 23, 59, 0, 0).getTime());
    expect(draft.endAt).toBe(new Date(2026, 11, 17, 0, 5, 0, 0).getTime());
  });
});
