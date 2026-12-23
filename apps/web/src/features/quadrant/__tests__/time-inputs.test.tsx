import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TaskSchema, type MotionPatch, type Task } from "@detter/shared";
import { TaskDetailPanel } from "../TaskDetailPanel";
import { StopAtPointDialog } from "../StopAtPointDialog";
import { toDatetimeLocalValue } from "../datetime-input";

/**
 * 两个高频入口的 datetime 输入：
 * - 任务详情：开始 / 结束 / 截止改成「原生日期 + 点选时刻」，空值仍是 null；
 * - 设置中止点：保留 data-stop-time-input 标记，点选时间后提交的仍是同一套时间戳。
 */

function makeTask(overrides: Record<string, unknown> = {}): Task {
  return TaskSchema.parse({
    id: "task-time-1",
    title: "写周报",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

function renderTaskPanel(initial: Task) {
  const patches = vi.fn<(current: Task, patch: Partial<Task>) => void>();
  function Harness() {
    const [task, setTask] = useState(initial);
    return (
      <TaskDetailPanel
        task={task}
        goals={[]}
        courses={[]}
        side="right"
        now={1_800_000_000_000}
        onClose={() => undefined}
        onPatch={(current, patch) => {
          patches(current, patch);
          setTask((previous) => ({ ...previous, ...patch }));
        }}
        onToggleDone={() => undefined}
        onMoveQuadrant={() => undefined}
        onRequestDelete={() => undefined}
      />
    );
  }
  render(<Harness />);
  return { patches };
}

describe("TaskDetailPanel：日期 + 时刻输入", () => {
  it("计划用时：按小时回显，失焦落库为分钟，清空回 null", async () => {
    const user = userEvent.setup();
    const { patches } = renderTaskPanel(makeTask({ estimateMin: 90 }));
    const input = screen.getByLabelText("计划用时（小时）");
    expect(input).toHaveValue(1.5);

    await user.clear(input);
    await user.type(input, "2");
    fireEvent.blur(input);
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), { estimateMin: 120 });

    await user.clear(input);
    fireEvent.blur(input);
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), { estimateMin: null });
  });

  it("开始时间：选日期补默认 09:00，再点选小时/分钟；清空回 null", async () => {
    const user = userEvent.setup();
    const { patches } = renderTaskPanel(makeTask({ startAt: null }));

    // 不再有原生 datetime-local / time 控件
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();
    expect(document.querySelector('input[type="time"]')).toBeNull();

    const date = screen.getByLabelText("开始时间 · 日期");
    expect(date).toHaveValue("");

    fireEvent.change(date, { target: { value: "2026-12-16" } });
    expect(patches).toHaveBeenLastCalledWith(expect.objectContaining({ id: "task-time-1" }), {
      startAt: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    });

    // 09:00 → 14:30
    await user.selectOptions(screen.getByLabelText("开始时间 · 小时"), "14");
    await user.selectOptions(screen.getByLabelText("开始时间 · 分钟"), "30");
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), {
      startAt: new Date(2026, 11, 16, 14, 30, 0, 0).getTime(),
    });
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("14");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("30");

    // 清空 → null，日期与时刻都回到空态
    await user.click(screen.getByRole("button", { name: "开始时间 · 清除" }));
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), { startAt: null });
    expect(screen.getByLabelText("开始时间 · 日期")).toHaveValue("");
    expect(screen.getByLabelText("开始时间 · 小时")).toHaveValue("09");
    expect(screen.getByLabelText("开始时间 · 分钟")).toHaveValue("00");
  });

  it("截止时间：默认 23:59，可改任意分钟（23:30），清空恢复 null，再选日期仍补 23:59", async () => {
    const user = userEvent.setup();
    const dueAt = new Date(2026, 11, 20, 23, 59, 0, 0).getTime();
    const { patches } = renderTaskPanel(makeTask({ dueAt }));

    // 回显已有值
    expect(screen.getByLabelText("截止时间 · 日期")).toHaveValue("2026-12-20");
    expect(screen.getByLabelText("截止时间 · 小时")).toHaveValue("23");
    expect(screen.getByLabelText("截止时间 · 分钟")).toHaveValue("59");

    await user.selectOptions(screen.getByLabelText("截止时间 · 分钟"), "30");
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), {
      dueAt: new Date(2026, 11, 20, 23, 30, 0, 0).getTime(),
    });

    await user.click(screen.getByRole("button", { name: "截止时间 · 清除" }));
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), { dueAt: null });
    expect(screen.getByLabelText("截止时间 · 日期")).toHaveValue("");
    expect(screen.queryByRole("button", { name: "截止时间 · 清除" })).not.toBeInTheDocument();

    // 清空后再选日期：默认仍补 23:59
    fireEvent.change(screen.getByLabelText("截止时间 · 日期"), {
      target: { value: "2026-12-21" },
    });
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), {
      dueAt: new Date(2026, 11, 21, 23, 59, 0, 0).getTime(),
    });
  });

  it("结束时间：已有值回显，改日期保留时刻、改时刻保留日期", async () => {
    const user = userEvent.setup();
    const endAt = new Date(2026, 11, 16, 16, 45, 0, 0).getTime();
    const { patches } = renderTaskPanel(makeTask({ endAt }));

    expect(screen.getByLabelText("结束时间 · 日期")).toHaveValue("2026-12-16");
    expect(screen.getByLabelText("结束时间 · 小时")).toHaveValue("16");
    expect(screen.getByLabelText("结束时间 · 分钟")).toHaveValue("45");

    fireEvent.change(screen.getByLabelText("结束时间 · 日期"), {
      target: { value: "2026-12-17" },
    });
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), {
      endAt: new Date(2026, 11, 17, 16, 45, 0, 0).getTime(),
    });

    await user.selectOptions(screen.getByLabelText("结束时间 · 小时"), "18");
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), {
      endAt: new Date(2026, 11, 17, 18, 45, 0, 0).getTime(),
    });
  });
});

describe("TaskDetailPanel：四象限显示时间", () => {
  it("当天显示：写入 occurrence 显示/隐藏规则，清空绝对时间", async () => {
    const user = userEvent.setup();
    const startAt = new Date(2026, 11, 25, 15, 0, 0, 0).getTime();
    const { patches } = renderTaskPanel(makeTask({ startAt }));

    await user.click(screen.getByRole("button", { name: "当天显示" }));
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), {
      planeShowFrom: null,
      planeShowRule: { anchor: "occurrence", offsetDays: 0 },
      planeHideAt: null,
      planeHideRule: { anchor: "occurrence", offsetDays: 0 },
    });
  });

  it("显示方式切换：指定时间写入绝对时间并清掉相对规则；相对日期写入规则", async () => {
    const user = userEvent.setup();
    const startAt = new Date(2026, 11, 25, 15, 0, 0, 0).getTime();
    const { patches } = renderTaskPanel(
      makeTask({ startAt, planeShowRule: { anchor: "start", offsetDays: -1 } }),
    );

    await user.selectOptions(screen.getByLabelText("显示方式"), "absolute");
    expect(patches).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ planeShowRule: null, planeShowFrom: expect.any(Number) }),
    );

    await user.selectOptions(screen.getByLabelText("显示方式"), "always");
    expect(patches).toHaveBeenLastCalledWith(expect.anything(), {
      planeShowFrom: null,
      planeShowRule: null,
    });
  });
});

describe("StopAtPointDialog：到达该点的时间", () => {
  const NOW = Date.now();
  const defaultAtMs = Math.ceil((NOW + 60 * 60_000) / 60_000) * 60_000;
  const movingTask = makeTask({
    id: "task-motion-1",
    title: "赶论文",
    posX: 0.44,
    posY: 0.44,
    velocityX: 2,
    velocityY: 0,
    velocityAt: NOW - 10 * 60_000,
  });
  const point = { x: 0.75, y: 0.44 };

  it("保留 data-stop-time-input，回显默认到达时刻；点选新时间后提交的 velocityStopAt 与控件一致", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn<(task: Task, patch: MotionPatch) => Promise<void>>(
      async () => undefined,
    );
    render(
      <StopAtPointDialog
        task={movingTask}
        point={point}
        defaultAtMs={defaultAtMs}
        onClose={() => undefined}
        onConfirm={onConfirm}
      />,
    );

    const root = document.querySelector("[data-stop-time-input]");
    expect(root).not.toBeNull();

    const defaultValue = toDatetimeLocalValue(defaultAtMs);
    const [defaultDate, defaultClock] = defaultValue.split("T");
    const [defaultHour, defaultMinute] = (defaultClock ?? "").split(":");
    expect(screen.getByLabelText("到达该点的时间 · 日期")).toHaveValue(defaultDate);
    expect(screen.getByLabelText("到达该点的时间 · 小时")).toHaveValue(defaultHour);
    expect(screen.getByLabelText("到达该点的时间 · 分钟")).toHaveValue(defaultMinute);

    // 改为 +10 分钟后的时刻（跨小时/跨天都由日期 + 时/分三件套表达）
    const targetMs = defaultAtMs + 10 * 60_000;
    const targetDateObj = new Date(targetMs);
    const pad = (value: number) => String(value).padStart(2, "0");
    const targetDate = `${targetDateObj.getFullYear()}-${pad(targetDateObj.getMonth() + 1)}-${pad(targetDateObj.getDate())}`;
    const targetHour = pad(targetDateObj.getHours());
    const targetMinute = pad(targetDateObj.getMinutes());

    fireEvent.change(screen.getByLabelText("到达该点的时间 · 日期"), {
      target: { value: targetDate },
    });
    await user.selectOptions(screen.getByLabelText("到达该点的时间 · 小时"), targetHour);
    await user.selectOptions(screen.getByLabelText("到达该点的时间 · 分钟"), targetMinute);

    await user.click(screen.getByRole("button", { name: "设为中止点" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));

    const [calledTask, patch] = onConfirm.mock.calls[0]!;
    expect(calledTask.id).toBe("task-motion-1");
    expect(patch.velocityStopAt).toBe(targetMs);
    // 仍是「点了哪个位置就在那个时刻停在那里」：速度被重算且方向朝点击点
    expect(patch.velocityStopAt).toBeGreaterThan(NOW);
    expect(typeof patch.velocityX).toBe("number");
  });

  it("清空后确认：提示选择时间，不提交；选过去时间：提示不合法，不提交", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn<(task: Task, patch: MotionPatch) => Promise<void>>(
      async () => undefined,
    );
    const onClose = vi.fn();
    render(
      <StopAtPointDialog
        task={movingTask}
        point={point}
        defaultAtMs={defaultAtMs}
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );

    await user.click(screen.getByRole("button", { name: "到达该点的时间 · 清除" }));
    await user.click(screen.getByRole("button", { name: "设为中止点" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请选择到达该点的时间。");
    expect(onConfirm).not.toHaveBeenCalled();

    // 重新选一个过去的时间（2020 年）
    fireEvent.change(screen.getByLabelText("到达该点的时间 · 日期"), {
      target: { value: "2020-01-01" },
    });
    await user.click(screen.getByRole("button", { name: "设为中止点" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "时间不合法：请选择晚于当前时刻的时间。",
    );
    expect(onConfirm).not.toHaveBeenCalled();

    // 取消关闭对话框
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
