import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CalendarItem } from "../calendarTypes";
import { MAX_ALL_DAY_VISIBLE, TimelineGrid } from "../TimelineGrid";

/**
 * 日历顶部全天条（2026-12-16 用户反馈：原来只显示 2 条，希望可以到 5 条）。
 * 这里从渲染结果钉住「最多 5 条 + 超出显示 +N」，避免以后又被人改回 2。
 */

const DAY = new Date(2026, 11, 16, 0, 0, 0).getTime();

function allDayItem(index: number): CalendarItem {
  return {
    key: `all-day-${index}`,
    taskId: `task-${index}`,
    parentId: null,
    occurrenceKey: null,
    title: `全天事项 ${index}`,
    startAt: DAY + index * 60_000,
    endAt: null,
    allDay: true,
    dueOnly: true,
    kind: "task",
    status: "todo",
    quadrant: ((index % 4) + 1) as CalendarItem["quadrant"],
    location: "",
    notes: "",
    tags: [],
    goalId: null,
    rrule: null,
    recurring: false,
    virtual: false,
    task: {} as CalendarItem["task"],
  };
}

function renderGrid(count: number) {
  const items = Array.from({ length: count }, (_, index) => allDayItem(index + 1));
  render(
    <TimelineGrid
      days={[DAY]}
      items={items}
      now={DAY + 9 * 3_600_000}
      onOpenItem={vi.fn()}
      onCreateAt={vi.fn()}
      onCommitDrag={vi.fn()}
    />,
  );
  return screen.getByLabelText("日视图");
}

describe("TimelineGrid 全天条", () => {
  it("最多显示 5 条，超出的折叠成 +N", () => {
    expect(MAX_ALL_DAY_VISIBLE).toBe(5);
    const view = renderGrid(7);
    const pills = within(view).getAllByRole("button", { name: /全天事项/ });
    expect(pills).toHaveLength(5);
    expect(pills.map((pill) => pill.textContent?.trim())).toEqual([
      "截止 · 全天事项 1",
      "截止 · 全天事项 2",
      "截止 · 全天事项 3",
      "截止 · 全天事项 4",
      "截止 · 全天事项 5",
    ]);
    expect(within(view).getByText("+2")).toBeInTheDocument();
    expect(within(view).queryByText(/全天事项 6/)).not.toBeInTheDocument();
  });

  it("5 条以内全部展示、不出现 +N", () => {
    const view = renderGrid(5);
    expect(within(view).getAllByRole("button", { name: /全天事项/ })).toHaveLength(5);
    expect(within(view).queryByText(/^\+\d+$/)).not.toBeInTheDocument();
  });

  it("6 条时显示 5 条 +1", () => {
    const view = renderGrid(6);
    expect(within(view).getAllByRole("button", { name: /全天事项/ })).toHaveLength(5);
    expect(within(view).getByText("+1")).toBeInTheDocument();
  });
});
