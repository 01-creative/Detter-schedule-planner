import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TaskSchema, type Task } from "@detter/shared";
import { TaskDetailPanel } from "../TaskDetailPanel";
import {
  MOTION_DIRECTIONS,
  MOTION_SPEED_PRESETS,
  directionVector,
  nearestSpeedPresetIndex,
} from "../MotionEditorDialog";
import { describeSpeed } from "@detter/shared";

/**
 * 移动端矢量设置：没有 Ctrl 拖拽、Shift、右键时的入口。
 * 这里钉住：
 * 1. 静止任务详情也能看到「设置矢量」，打开对话框预填默认方向/速度；
 * 2. 选方向 + 速度后提交的 patch 走 setMotion（从现在位置出发、清中止点）；
 * 3. 已有运动的任务打开时按当前矢量回显方向/速度档；
 * 4. 纯函数：八向映射与速度档的最近匹配。
 */

const NOW = 1_800_000_000_000;

function makeTask(overrides: Record<string, unknown> = {}): Task {
  return TaskSchema.parse({
    id: "task-motion-1",
    title: "写论文",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

function renderPanel(initial: Task) {
  const patches = vi.fn<(current: Task, patch: Partial<Task>) => void>();
  function Harness() {
    const [task, setTask] = useState(initial);
    return (
      <TaskDetailPanel
        task={task}
        goals={[]}
        courses={[]}
        side="bottom"
        now={NOW}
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

describe("运动矢量对话框：纯函数", () => {
  it("八向映射与 describeDirection 一致（右=更紧急，上=更重要）", () => {
    expect(MOTION_DIRECTIONS.map((item) => item.arrow)).toEqual([
      "→",
      "↗",
      "↑",
      "↖",
      "←",
      "↙",
      "↓",
      "↘",
    ]);
    expect(MOTION_DIRECTIONS[0]).toMatchObject({ short: "右", phrase: "更紧急", angleDeg: 0 });
    expect(MOTION_DIRECTIONS[2]).toMatchObject({ short: "上", phrase: "更重要", angleDeg: 90 });
    expect(MOTION_DIRECTIONS[6]).toMatchObject({ short: "下", phrase: "更不重要", angleDeg: 270 });
  });

  it("directionVector：0° 向右、90° 向上（y 变小=更重要）、速度大小等于预设", () => {
    expect(directionVector(0, 0.5)).toEqual({ velocityX: 0.5, velocityY: 0 });
    const up = directionVector(2, 2);
    expect(up.velocityX).toBeCloseTo(0, 9);
    expect(up.velocityY).toBeCloseTo(-2, 9);
    const upRight = directionVector(1, 1);
    expect(upRight.velocityX).toBeCloseTo(Math.SQRT1_2, 9);
    expect(upRight.velocityY).toBeCloseTo(-Math.SQRT1_2, 9);
  });

  it("速度档提示与 describeSpeed 一致；最近档按对数距离挑", () => {
    for (const preset of MOTION_SPEED_PRESETS) {
      expect(describeSpeed(preset.speedPerHour)).toContain(preset.hint);
    }
    expect(nearestSpeedPresetIndex(1 / (7 * 24))).toBe(0);
    expect(nearestSpeedPresetIndex(1 / 48)).toBe(1);
    expect(nearestSpeedPresetIndex(1 / 12)).toBe(2);
    expect(nearestSpeedPresetIndex(0.5)).toBe(3);
    expect(nearestSpeedPresetIndex(2)).toBe(4);
    expect(nearestSpeedPresetIndex(0)).toBe(1);
  });
});

describe("TaskDetailPanel：移动端设置矢量", () => {
  it("静止任务也能打开「设置矢量」，选方向和速度后提交 setMotion patch", async () => {
    const user = userEvent.setup();
    const task = makeTask({ posX: 0.4, posY: 0.6 });
    const { patches } = renderPanel(task);

    // 以前运动区块只在已经运动后出现；现在静止任务也有入口
    expect(screen.getByRole("region", { name: "运动矢量" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "设置矢量" }));

    expect(await screen.findByRole("dialog", { name: "设置运动矢量" })).toBeInTheDocument();
    expect(screen.getByText("当前方向：↗ 更紧急、更重要")).toBeInTheDocument();
    expect(screen.getByText("速度 0.021/h · 约 2 天穿过平面")).toBeInTheDocument();

    // 方向：上（更重要）；速度：很快（约 30 分钟）
    await user.click(screen.getByRole("button", { name: "上（更重要）" }));
    expect(screen.getByText("当前方向：↑ 更重要")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "很快：约 30 分钟穿过平面" }));
    expect(screen.getByText("速度 2/h · 约 30 分钟穿过平面")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "确认设置" }));

    await waitFor(() => expect(patches).toHaveBeenCalledTimes(1));
    const [current, patch] = patches.mock.calls[0]!;
    expect(current.id).toBe(task.id);
    expect(patch.velocityX).toBeCloseTo(0, 9);
    expect(patch.velocityY).toBeCloseTo(-2, 9);
    expect(patch.velocityAt).toBe(NOW);
    expect(patch.velocityStopAt).toBeNull();
    expect(patch.posX).toBeCloseTo(0.4, 9);
    expect(patch.posY).toBeCloseTo(0.6, 9);

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "调整运动矢量" })).not.toBeInTheDocument(),
    );
    // 应用后详情立刻切到运动态，并出现「调整矢量」
    expect(await screen.findByRole("button", { name: "调整矢量" })).toBeInTheDocument();
  });

  it("已有运动的任务：按当前矢量的方向和速度档回显；取消不写库", async () => {
    const user = userEvent.setup();
    const task = makeTask({
      velocityX: 0.5,
      velocityY: 0,
      velocityAt: NOW - 60_000,
    });
    const { patches } = renderPanel(task);

    await user.click(screen.getByRole("button", { name: "调整矢量" }));
    expect(await screen.findByRole("dialog", { name: "调整运动矢量" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "右（更紧急）" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "快：约 2 小时穿过平面" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText("速度 0.5/h · 约 2 小时穿过平面")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "调整运动矢量" })).not.toBeInTheDocument(),
    );
    expect(patches).not.toHaveBeenCalled();
  });
});
