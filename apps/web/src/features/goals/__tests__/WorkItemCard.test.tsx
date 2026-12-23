import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TaskSchema } from "@detter/shared";
import type { Task } from "@detter/shared";
import { WorkItemCard } from "../WorkItemCard";

/**
 * 一张工作项卡就是平面上的一个点。
 *
 * 这里锁的是用户原话里「纯列出来没有任何交互价值」的反面：
 * 同一张卡里必须同时给出颜色、坐标数值、截止与创建日期，并且每个入口都通。
 *
 * 特别地：**没有目标的任务（右键新建的那种）走完全一样的渲染路径**，
 * 不存在「无对应目标 → 缩成一行」的分支。
 */

function makeTask(overrides: Record<string, unknown> = {}): Task {
  return TaskSchema.parse({
    id: "task-1",
    title: "交高数作业",
    createdAt: new Date(2026, 10, 20, 9).getTime(), // 11-20
    updatedAt: 1,
    posX: 0.72,
    posY: 0.2,
    // 坐标与象限必须自洽：resolvePlanePoint 对旧数据会按 quadrant 做一次兼容换算
    quadrant: 1,
    ...overrides,
  });
}

function renderCard(task: Task, overrides: Record<string, unknown> = {}) {
  const handlers = {
    onOpen: vi.fn(),
    onOpenCoordinates: vi.fn(),
    onSetColor: vi.fn(),
    onToggleDone: vi.fn(),
    onDelete: vi.fn(),
    onLinkGoal: vi.fn(),
    onTogglePlaneHidden: vi.fn(),
  };
  const view = render(
    <WorkItemCard task={task} goal={null} course={null} {...handlers} {...overrides} />,
  );
  return { ...view, ...handlers };
}

describe("WorkItemCard", () => {
  it("没有目标的任务也有完整一张卡：颜色点 + 标题 + 坐标 + 两个日期", () => {
    const task = makeTask({
      goalId: null,
      color: null,
      dueAt: new Date(2026, 11, 28, 18).getTime(), // 12-28
    });
    renderCard(task);

    expect(screen.getByRole("button", { name: "交高数作业" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "设置「交高数作业」的颜色" })).toBeInTheDocument();
    expect(screen.getByText("紧急 0.72 · 重要 0.80")).toBeInTheDocument();
    expect(screen.getByText("截止 12-28")).toBeInTheDocument();
    expect(screen.getByText("创建 11-20")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "「交高数作业」更多操作" })).toBeInTheDocument();
  });

  it("没有截止日期时只显示创建日期", () => {
    renderCard(makeTask({ dueAt: null }));
    expect(screen.queryByText(/截止/)).toBeNull();
    expect(screen.getByText("创建 11-20")).toBeInTheDocument();
  });

  it("标题点击打开详情，数值行点击打开精确坐标", async () => {
    const task = makeTask();
    const { onOpen, onOpenCoordinates } = renderCard(task);

    await userEvent.click(screen.getByRole("button", { name: "交高数作业" }));
    expect(onOpen).toHaveBeenCalledWith(task);

    await userEvent.click(screen.getByRole("button", { name: "设置「交高数作业」的精确坐标" }));
    expect(onOpenCoordinates).toHaveBeenCalledWith(task);
  });

  it("点颜色点弹出色板，选一色写回 task.color", async () => {
    const task = makeTask();
    const { onSetColor } = renderCard(task);

    await userEvent.click(screen.getByRole("button", { name: "设置「交高数作业」的颜色" }));
    await userEvent.click(screen.getByRole("button", { name: "颜色 #10B981" }));
    expect(onSetColor).toHaveBeenCalledWith(task, "#10B981");
  });

  it("色板里的「跟随目标」把颜色清成 null", async () => {
    const task = makeTask({ color: "#EF4444" });
    const { onSetColor } = renderCard(task);

    await userEvent.click(screen.getByRole("button", { name: "设置「交高数作业」的颜色" }));
    await userEvent.click(screen.getByRole("button", { name: /跟随目标/ }));
    expect(onSetColor).toHaveBeenCalledWith(task, null);
  });

  it("右下角菜单：完成 / 关联目标 / 删除都走回调", async () => {
    const task = makeTask();
    const { onToggleDone, onLinkGoal, onDelete } = renderCard(task);

    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "完成" }));
    expect(onToggleDone).toHaveBeenCalledWith(task);

    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "关联目标…" }));
    expect(onLinkGoal).toHaveBeenCalledWith(task);

    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(onDelete).toHaveBeenCalledWith(task);
  });

  it("更多操作菜单 portal 到 body（不在卡片 DOM 内），点卡片空白会关闭；色板仍在卡片内", async () => {
    const task = makeTask();
    const { container } = renderCard(task);
    const card = container.querySelector("[data-work-item='task-1']");
    expect(card).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    const menu = screen.getByRole("menu", { name: "「交高数作业」操作" });
    // 线上问题：菜单原本是卡片里的 absolute 面板，会被右栏 overflow-y-auto 裁掉
    expect(card!.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe("fixed");

    // 菜单开着时点击原卡片空白处 → 关闭
    await userEvent.click(card!);
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "「交高数作业」操作" })).toBeNull(),
    );

    // 颜色色板保持非 portal（仍在卡片内），未被本次改动波及
    await userEvent.click(screen.getByRole("button", { name: "设置「交高数作业」的颜色" }));
    const palette = screen.getByRole("dialog", { name: "「交高数作业」的颜色" });
    expect(card!.contains(palette)).toBe(true);
  });

  it("已完成的任务：菜单里是「取消完成」，标题划线", () => {
    renderCard(makeTask({ status: "done", completedAt: 1 }));
    expect(screen.getByRole("button", { name: "交高数作业" }).className).toContain("line-through");
  });

  it("左侧竖条用象限色，用来区分 Q1..Q4", () => {
    const { container } = renderCard(makeTask({ posX: 0.72, posY: 0.2 }));
    const item = container.querySelector("[data-work-item='task-1']");
    expect(item?.getAttribute("data-quadrant")).toBe("1");
  });

  it("运动点：传入当前位置时读数与象限跟着走（不是库里的旧锚点）", () => {
    // 库里的锚点在 Q1，但当前位置已经滑到左下角（Q4）
    const { container } = renderCard(makeTask({ posX: 0.72, posY: 0.2 }), {
      point: { x: 0.2, y: 0.8 },
    });
    expect(screen.getByText("紧急 0.20 · 重要 0.20")).toBeInTheDocument();
    const item = container.querySelector("[data-work-item='task-1']");
    expect(item?.getAttribute("data-quadrant")).toBe("4");
  });
});

describe("WorkItemCard：已完成任务的平面隐藏入口", () => {
  const NOW = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it("已完成且在平面上：菜单有「从平面隐藏」，点击走回调；不显示隐藏标记", async () => {
    const task = makeTask({ status: "done", completedAt: NOW - HOUR, planeHidden: false });
    const { onTogglePlaneHidden, container } = renderCard(task, { now: NOW });
    const item = container.querySelector("[data-work-item='task-1']");
    expect(item?.getAttribute("data-plane-hidden")).toBeNull();
    expect(container.querySelector("[data-plane-hidden-badge]")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    const hide = screen.getByRole("menuitem", { name: "从平面隐藏" });
    expect(screen.getByRole("menuitem", { name: "取消完成" })).toBeInTheDocument();
    await userEvent.click(hide);
    expect(onTogglePlaneHidden).toHaveBeenCalledWith(task);
  });

  it("手动隐藏且在 24h 窗口内：显示「已从平面隐藏」标记，菜单是「重新显示在平面」", async () => {
    const task = makeTask({
      status: "done",
      completedAt: NOW - HOUR,
      planeHidden: true,
    });
    const { onTogglePlaneHidden, container } = renderCard(task, { now: NOW });
    const item = container.querySelector("[data-work-item='task-1']");
    expect(item?.getAttribute("data-plane-hidden")).toBe("true");
    expect(screen.getByText("已从平面隐藏")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    expect(screen.queryByRole("menuitem", { name: "从平面隐藏" })).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "重新显示在平面" }));
    expect(onTogglePlaneHidden).toHaveBeenCalledWith(task);
  });

  it("完成满 24h 自动隐藏：显示「已自动隐藏」标记，菜单不再给隐藏/恢复项", async () => {
    const task = makeTask({
      status: "done",
      completedAt: NOW - DAY - MINUTE,
      planeHidden: false,
    });
    const { container } = renderCard(task, { now: NOW });
    const item = container.querySelector("[data-work-item='task-1']");
    expect(item?.getAttribute("data-plane-hidden")).toBe("true");
    expect(screen.getByText("已自动隐藏")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    expect(screen.queryByRole("menuitem", { name: "从平面隐藏" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "重新显示在平面" })).toBeNull();
    // 其它操作仍在
    expect(screen.getByRole("menuitem", { name: "取消完成" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "删除" })).toBeInTheDocument();
  });

  it("手动隐藏后也满 24h：仍显示标记，但不给「重新显示」（时间到了恢复也看不到）", async () => {
    const task = makeTask({
      status: "done",
      completedAt: NOW - DAY - HOUR,
      planeHidden: true,
    });
    renderCard(task, { now: NOW });
    expect(screen.getByText("已从平面隐藏")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "「交高数作业」更多操作" }));
    expect(screen.queryByRole("menuitem", { name: "重新显示在平面" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "从平面隐藏" })).toBeNull();
  });

  it("普通任务与已放弃任务：没有隐藏标记，也没有平面隐藏菜单项", async () => {
    for (const overrides of [
      {},
      { status: "dropped" as const, completedAt: NOW - HOUR },
      { status: "todo" as const, planeHidden: true },
    ]) {
      const task = makeTask({ ...overrides, id: "task-x", title: "普通任务" });
      const view = renderCard(task, { now: NOW });
      expect(view.container.querySelector("[data-plane-hidden]")).toBeNull();
      expect(view.container.querySelector("[data-plane-hidden-badge]")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "「普通任务」更多操作" }));
      expect(screen.queryByRole("menuitem", { name: "从平面隐藏" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "重新显示在平面" })).toBeNull();
      view.unmount();
    }
  });

  it("显示时间未到：显示「未到显示时间」标记", () => {
    const start = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
    const task = makeTask({
      status: "todo",
      startAt: start,
      planeShowRule: { anchor: "occurrence", offsetDays: 0 },
      planeHideRule: { anchor: "occurrence", offsetDays: 0 },
    });
    const { container } = renderCard(task, { now: new Date(2026, 11, 19, 12, 0, 0, 0).getTime() });
    expect(
      container.querySelector("[data-work-item='task-1']")?.getAttribute("data-plane-hidden"),
    ).toBe("true");
    expect(screen.getByText("未到显示时间")).toBeInTheDocument();
  });
});
