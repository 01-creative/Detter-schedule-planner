import { describe, expect, it } from "vitest";
import { GoalSchema, TaskSchema } from "@detter/shared";
import { DONE_PLANE_TTL_MS } from "@/features/goals/work-items";
import { buildCellContextMenu, buildMotionContextMenu, buildTaskContextMenu } from "../menu-model";
import type { MenuEntry } from "../menu-model";

/**
 * 右键菜单的「状态」——这一层最容易出现「已完成的任务还显示完成」。
 * 断言的是模型，不是像素。
 */

const activeGoal = GoalSchema.parse({
  id: "goal-active",
  title: "每周三次健身",
  kind: "recurring",
  status: "active",
  createdAt: 1,
  updatedAt: 1,
});

const archivedGoal = GoalSchema.parse({
  id: "goal-archived",
  title: "已经放弃的目标",
  status: "archived",
  createdAt: 1,
  updatedAt: 1,
});

function task(overrides: Record<string, unknown>) {
  return TaskSchema.parse({
    id: "task-1",
    title: "交高数作业",
    quadrant: 1,
    status: "todo",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

function findEntry(items: MenuEntry[], key: string): MenuEntry | undefined {
  for (const item of items) {
    if (item.type === "separator") continue;
    if (item.key === key) return item;
    if (item.type === "submenu") {
      const nested = findEntry(item.items, key);
      if (nested) return nested;
    }
  }
  return undefined;
}

describe("buildTaskContextMenu", () => {
  it("未完成任务显示「完成」，点击项顺序符合任务书", () => {
    const items = buildTaskContextMenu({
      task: task({}),
      goals: [activeGoal],
      quadrant: 1,
    });
    const labels = items
      .filter(
        (entry): entry is Extract<MenuEntry, { type: "item" | "submenu" }> =>
          entry.type !== "separator",
      )
      .map((entry) => entry.label);

    expect(labels).toEqual([
      "新建任务",
      "完成",
      "移动到",
      "设置精确坐标…",
      "关联目标",
      "复制标题",
      "删除",
    ]);
  });

  it("已完成任务改成「取消完成」", () => {
    const items = buildTaskContextMenu({
      task: task({ status: "done" }),
      goals: [],
      quadrant: 1,
    });
    expect(findEntry(items, "toggle-done")).toMatchObject({ label: "取消完成" });
  });

  it("「移动到」列出四个象限并标出当前位置", () => {
    const items = buildTaskContextMenu({ task: task({ quadrant: 3 }), goals: [], quadrant: 3 });
    const move = findEntry(items, "move");
    expect(move?.type).toBe("submenu");
    if (move?.type !== "submenu") return;
    expect(move.items).toHaveLength(4);
    const active = move.items
      .filter((entry): entry is Extract<MenuEntry, { type: "item" }> => entry.type === "item")
      .filter((entry) => entry.active);
    expect(active.map((entry) => entry.key)).toEqual(["move:3"]);
  });

  it("「关联目标」只列进行中的目标，并始终给出新建 / 取消关联", () => {
    const items = buildTaskContextMenu({
      task: task({ goalId: activeGoal.id }),
      goals: [activeGoal, archivedGoal],
      quadrant: 1,
    });
    const submenu = findEntry(items, "goal");
    if (submenu?.type !== "submenu") throw new Error("缺少关联目标子菜单");

    const goalKeys = submenu.items
      .filter((entry): entry is Extract<MenuEntry, { type: "item" }> => entry.type === "item")
      .map((entry) => entry.key);

    expect(goalKeys).toContain(`goal:${activeGoal.id}`);
    expect(goalKeys).not.toContain(`goal:${archivedGoal.id}`);
    // 已有关联 → 提供取消关联；并且当前目标是 active 状态
    expect(goalKeys).toContain("goal:clear");
    expect(submenu.items.find((entry) => entry.key === `goal:${activeGoal.id}`)).toMatchObject({
      active: true,
    });
  });

  it("没有进行中的目标时给出禁用提示，且提供新建入口", () => {
    const items = buildTaskContextMenu({
      task: task({}),
      goals: [archivedGoal],
      quadrant: 1,
    });
    const submenu = findEntry(items, "goal");
    if (submenu?.type !== "submenu") throw new Error("缺少关联目标子菜单");
    expect(submenu.items.find((entry) => entry.key === "goal:none")).toMatchObject({
      disabled: true,
    });
    expect(submenu.items.find((entry) => entry.key === "goal:new")).toBeTruthy();
  });

  it("删除项是危险项", () => {
    const items = buildTaskContextMenu({ task: task({}), goals: [], quadrant: 1 });
    expect(findEntry(items, "delete")).toMatchObject({ danger: true });
  });

  it("有开始/截止时间的任务提供「当天显示」，已配置窗口的提供「清除显示时间」", () => {
    const scheduled = buildTaskContextMenu({
      task: task({ startAt: 1_000 }),
      goals: [],
      quadrant: 1,
    });
    expect(findEntry(scheduled, "plane-day-show")).toMatchObject({ label: "当天显示" });
    expect(findEntry(scheduled, "plane-window-clear")).toBeUndefined();

    const windowed = buildTaskContextMenu({
      task: task({
        startAt: 1_000,
        planeShowRule: { anchor: "occurrence", offsetDays: 0 },
      }),
      goals: [],
      quadrant: 1,
    });
    expect(findEntry(windowed, "plane-window-clear")).toMatchObject({ label: "清除显示时间" });
  });

  describe("已完成任务的平面可见性（手动隐藏 / 24h 自动隐藏）", () => {
    const NOW = 100 * DONE_PLANE_TTL_MS;
    const HOUR = 60 * 60 * 1000;

    it("已完成且在平面上：在「取消完成」后给出「从平面隐藏」", () => {
      const items = buildTaskContextMenu({
        task: task({ status: "done", completedAt: NOW - HOUR }),
        goals: [],
        quadrant: 1,
        now: NOW,
      });
      expect(findEntry(items, "toggle-plane-hidden")).toMatchObject({
        type: "item",
        key: "toggle-plane-hidden",
        label: "从平面隐藏",
      });
      const labels = items
        .filter(
          (entry): entry is Extract<MenuEntry, { type: "item" | "submenu" }> =>
            entry.type !== "separator",
        )
        .map((entry) => entry.label);
      expect(labels.slice(0, 4)).toEqual(["新建任务", "取消完成", "从平面隐藏", "移动到"]);
      // 未完成任务的菜单元数据不因这个功能变化
      expect(
        buildTaskContextMenu({ task: task({}), goals: [], quadrant: 1, now: NOW }),
      ).not.toContainEqual(expect.objectContaining({ key: "toggle-plane-hidden" }));
    });

    it("手动隐藏且在 24h 窗口内：给出「重新显示在平面」", () => {
      const items = buildTaskContextMenu({
        task: task({ status: "done", completedAt: NOW - HOUR, planeHidden: true }),
        goals: [],
        quadrant: 1,
        now: NOW,
      });
      expect(findEntry(items, "toggle-plane-hidden")).toMatchObject({
        label: "重新显示在平面",
      });
    });

    it("完成已满 24h（自动隐藏）：不给恢复项（手动标记过的也不给）", () => {
      const autoHidden = buildTaskContextMenu({
        task: task({ status: "done", completedAt: NOW - DONE_PLANE_TTL_MS }),
        goals: [],
        quadrant: 1,
        now: NOW,
      });
      expect(findEntry(autoHidden, "toggle-plane-hidden")).toBeUndefined();

      const manualTooOld = buildTaskContextMenu({
        task: task({
          status: "done",
          completedAt: NOW - DONE_PLANE_TTL_MS - HOUR,
          planeHidden: true,
        }),
        goals: [],
        quadrant: 1,
        now: NOW,
      });
      expect(findEntry(manualTooOld, "toggle-plane-hidden")).toBeUndefined();
    });

    it("未完成 / 已放弃的任务：即使 planeHidden=true 也不给隐藏/恢复项", () => {
      for (const status of ["todo", "doing", "dropped"] as const) {
        const items = buildTaskContextMenu({
          task: task({ status, planeHidden: true, completedAt: NOW - HOUR }),
          goals: [],
          quadrant: 1,
          now: NOW,
        });
        expect(findEntry(items, "toggle-plane-hidden")).toBeUndefined();
      }
    });

    it("老数据没有 completedAt：按 updatedAt 判断；手动隐藏且未满 24h 可恢复", () => {
      const recent = buildTaskContextMenu({
        task: task({ status: "done", completedAt: null, updatedAt: NOW - HOUR }),
        goals: [],
        quadrant: 1,
        now: NOW,
      });
      expect(findEntry(recent, "toggle-plane-hidden")).toMatchObject({ label: "从平面隐藏" });

      const hiddenRecent = buildTaskContextMenu({
        task: task({
          status: "done",
          completedAt: null,
          updatedAt: NOW - HOUR,
          planeHidden: true,
        }),
        goals: [],
        quadrant: 1,
        now: NOW,
      });
      expect(findEntry(hiddenRecent, "toggle-plane-hidden")).toMatchObject({
        label: "重新显示在平面",
      });
    });

    it("不传 now 时按当前时间判断（默认参数不破坏旧调用）", () => {
      const oldDone = task({
        status: "done",
        completedAt: Date.now() - DONE_PLANE_TTL_MS - 60_000,
      });
      const items = buildTaskContextMenu({ task: oldDone, goals: [], quadrant: 1 });
      expect(findEntry(items, "toggle-plane-hidden")).toBeUndefined();
    });
  });
});

describe("buildCellContextMenu", () => {
  it("空白格只提供「在此新建任务」", () => {
    const items = buildCellContextMenu();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "item", key: "new", label: "在此新建任务" });
  });
});

describe("buildMotionContextMenu：预测路线上的右键菜单", () => {
  it("没有中止点时只提供「在此设置中止点…」", () => {
    const items = buildMotionContextMenu({ task: task({ velocityStopAt: null }) });
    expect(items).toEqual([{ type: "item", key: "motion-stop", label: "在此设置中止点…" }]);
  });

  it("已有中止点时追加「取消中止点」", () => {
    const items = buildMotionContextMenu({ task: task({ velocityStopAt: 1_800_000_000_000 }) });
    expect(items).toEqual([
      { type: "item", key: "motion-stop", label: "在此设置中止点…" },
      { type: "item", key: "motion-release-stop", label: "取消中止点" },
    ]);
  });

  it("任务普通右键菜单不受影响：仍然不含运动项", () => {
    const items = buildTaskContextMenu({ task: task({}), goals: [], quadrant: 1 });
    expect(findEntry(items, "motion-stop")).toBeUndefined();
    expect(findEntry(items, "motion-release-stop")).toBeUndefined();
  });
});
