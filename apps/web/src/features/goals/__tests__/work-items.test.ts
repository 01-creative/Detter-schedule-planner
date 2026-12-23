import { describe, expect, it } from "vitest";
import { TaskSchema, endOfDay, startOfDay } from "@detter/shared";
import type { Task } from "@detter/shared";
import { resolveTaskColor, DEFAULT_TASK_COLOR } from "@/lib/task-color";
import {
  axisReadout,
  DONE_PLANE_TTL_MS,
  getPlaneVisibility,
  hasPlaneWindow,
  isFinished,
  isHiddenFromPlane,
  isOverdue,
  planeVisibilityAction,
  sortWorkItems,
} from "../work-items";

/**
 * 右栏「工作项」的纯规则。
 *
 * 这些断言对应用户提的两条硬要求：
 * - 排序：有截止的按截止升序 → 无截止的按创建时间倒序；
 * - 取色：任务自己的颜色 → 所属目标 → 默认灰（没目标也必须能上色）。
 */

function makeTask(overrides: Record<string, unknown> = {}): Task {
  return TaskSchema.parse({
    id: "t1",
    title: "交高数作业",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  });
}

describe("sortWorkItems", () => {
  it("有截止的排在无截止的前面，并按截止时间升序", () => {
    const late = makeTask({ id: "late", dueAt: 5_000 });
    const early = makeTask({ id: "early", dueAt: 3_000 });
    const none = makeTask({ id: "none" });

    expect(sortWorkItems([none, late, early]).map((task) => task.id)).toEqual([
      "early",
      "late",
      "none",
    ]);
  });

  it("已完成 / 已放弃的沉到最下面，按完成时间倒序", () => {
    const active = makeTask({ id: "active", dueAt: 9_000 });
    const doneOld = makeTask({ id: "doneOld", status: "done", completedAt: 1_000 });
    const doneNew = makeTask({ id: "doneNew", status: "done", completedAt: 5_000 });
    const dropped = makeTask({ id: "dropped", status: "dropped", completedAt: 3_000 });

    expect(sortWorkItems([doneOld, active, dropped, doneNew]).map((task) => task.id)).toEqual([
      "active",
      "doneNew",
      "dropped",
      "doneOld",
    ]);
  });

  it("无截止的按创建时间倒序（刚记的排前面）", () => {
    const older = makeTask({ id: "older", createdAt: 100 });
    const newer = makeTask({ id: "newer", createdAt: 900 });

    expect(sortWorkItems([older, newer]).map((task) => task.id)).toEqual(["newer", "older"]);
  });

  it("排序稳定：同截止同创建时按 id 兜底，不随输入顺序抖动", () => {
    const a = makeTask({ id: "a", dueAt: 5_000, createdAt: 1 });
    const b = makeTask({ id: "b", dueAt: 5_000, createdAt: 1 });

    expect(sortWorkItems([b, a]).map((task) => task.id)).toEqual(["a", "b"]);
    expect(sortWorkItems([a, b]).map((task) => task.id)).toEqual(["a", "b"]);
  });

  it("不修改入参数组", () => {
    const tasks = [makeTask({ id: "b", dueAt: 2 }), makeTask({ id: "a", dueAt: 1 })];
    const snapshot = tasks.map((task) => task.id);
    sortWorkItems(tasks);
    expect(tasks.map((task) => task.id)).toEqual(snapshot);
  });
});

describe("isOverdue", () => {
  it("过了截止点且未完成才算逾期", () => {
    const task = makeTask({ dueAt: 1_000 });
    expect(isOverdue(task, 2_000)).toBe(true);
    expect(isOverdue(task, 500)).toBe(false);
    expect(isOverdue({ ...task, status: "done" }, 2_000)).toBe(false);
    expect(isOverdue({ ...task, status: "dropped" }, 2_000)).toBe(false);
    expect(isOverdue(makeTask(), 2_000)).toBe(false);
  });
});

describe("axisReadout", () => {
  it("把坐标读成人话：紧急取 posX，重要取 1 - posY", () => {
    expect(axisReadout(0.72, 0.2)).toBe("紧急 0.72 · 重要 0.80");
  });
});

describe("resolveTaskColor", () => {
  it("任务自己的颜色优先于目标颜色", () => {
    const task = makeTask({ color: "#E11D48", goalId: "g1" });
    expect(resolveTaskColor(task, { color: "#10B981" })).toBe("#E11D48");
  });

  it("没有自己的颜色时跟随目标", () => {
    const task = makeTask({ goalId: "g1" });
    expect(resolveTaskColor(task, { color: "#10B981" })).toBe("#10B981");
  });

  it("既没有颜色也没有目标时回落到默认灰（右键新建的点就是这种情况）", () => {
    const task = makeTask({ goalId: null });
    expect(resolveTaskColor(task, null)).toBe(DEFAULT_TASK_COLOR);
  });

  it("空串与纯空格不算颜色，不能盖住目标色", () => {
    const task = makeTask({ color: "   " });
    expect(resolveTaskColor(task, { color: "#0EA5E9" })).toBe("#0EA5E9");
  });
});

describe("已完成任务在平面上的 24 小时窗口", () => {
  const NOW = 100 * DONE_PLANE_TTL_MS;

  it("isFinished：done / dropped 算完成态，其余不算", () => {
    expect(isFinished(makeTask({ status: "done" }))).toBe(true);
    expect(isFinished(makeTask({ status: "dropped" }))).toBe(true);
    expect(isFinished(makeTask({ status: "todo" }))).toBe(false);
    expect(isFinished(makeTask({ status: "doing" }))).toBe(false);
  });

  it("完成不足 24 小时：仍留在平面上", () => {
    const justDone = makeTask({ status: "done", completedAt: NOW - 23 * 60 * 60 * 1000 });
    expect(isHiddenFromPlane(justDone, NOW)).toBe(false);
  });

  it("完成满 24 小时：从平面消失（数据本身还在，右栏照常显示）", () => {
    const oldDone = makeTask({ status: "done", completedAt: NOW - DONE_PLANE_TTL_MS });
    expect(isHiddenFromPlane(oldDone, NOW)).toBe(true);
    expect(isHiddenFromPlane(oldDone, NOW - 1)).toBe(false);
  });

  it("未完成的任务永远不会被隐藏（哪怕很早以前创建）", () => {
    const oldOpen = makeTask({ status: "todo", createdAt: 1, updatedAt: 1 });
    expect(isHiddenFromPlane(oldOpen, NOW)).toBe(false);
  });

  it("已放弃的任务不隐藏：保留痕迹，只淡化", () => {
    const dropped = makeTask({ status: "dropped", completedAt: 1 });
    expect(isHiddenFromPlane(dropped, NOW)).toBe(false);
  });

  it("老数据没有 completedAt 时退回 updatedAt 判断", () => {
    const legacyDone = makeTask({
      status: "done",
      completedAt: null,
      updatedAt: NOW - DONE_PLANE_TTL_MS,
    });
    expect(isHiddenFromPlane(legacyDone, NOW)).toBe(true);
  });

  it("已完成任务可手动提前隐藏：planeHidden=true 时立刻隐藏（未满 24h 也一样）", () => {
    const justDone = makeTask({
      status: "done",
      completedAt: NOW - 60_000,
      planeHidden: true,
    });
    expect(isHiddenFromPlane(justDone, NOW)).toBe(true);
    expect(isHiddenFromPlane(makeTask({ status: "done", completedAt: NOW - 60_000 }), NOW)).toBe(
      false,
    );
  });

  it("手动隐藏只对 done 生效：todo / doing / dropped 即使 planeHidden=true 也强制显示", () => {
    for (const status of ["todo", "doing", "dropped"] as const) {
      const task = makeTask({
        status,
        completedAt: NOW - 60_000,
        planeHidden: true,
      });
      expect(isHiddenFromPlane(task, NOW), `${status} 不得因 planeHidden 隐藏`).toBe(false);
    }
  });

  it("恢复显示：planeHidden 清回 false 后，未满 24h 的任务重新出现在平面", () => {
    const hidden = makeTask({
      status: "done",
      completedAt: NOW - 60_000,
      planeHidden: true,
    });
    expect(isHiddenFromPlane(hidden, NOW)).toBe(true);
    expect(isHiddenFromPlane({ ...hidden, planeHidden: false }, NOW)).toBe(false);
  });

  it("手动隐藏叠加 24h：即使 planeHidden=false，完成满 24h 仍自动隐藏", () => {
    const oldDone = makeTask({
      status: "done",
      completedAt: NOW - DONE_PLANE_TTL_MS,
      planeHidden: false,
    });
    expect(isHiddenFromPlane(oldDone, NOW)).toBe(true);
    // 手动隐藏后满 24h：仍隐藏，且不再可恢复
    expect(isHiddenFromPlane({ ...oldDone, planeHidden: true }, NOW)).toBe(true);
  });
});

describe("planeVisibilityAction：菜单里能隐藏还是恢复", () => {
  const NOW = 100 * DONE_PLANE_TTL_MS;
  const HOUR = 60 * 60 * 1000;

  it("done 且在平面上 → hide；手动隐藏且未满 24h → restore", () => {
    expect(planeVisibilityAction(makeTask({ status: "done", completedAt: NOW - HOUR }), NOW)).toBe(
      "hide",
    );
    expect(
      planeVisibilityAction(
        makeTask({ status: "done", completedAt: NOW - HOUR, planeHidden: true }),
        NOW,
      ),
    ).toBe("restore");
    // 老数据没有 completedAt，按 updatedAt 判断
    expect(
      planeVisibilityAction(
        makeTask({
          status: "done",
          completedAt: null,
          updatedAt: NOW - HOUR,
          planeHidden: true,
        }),
        NOW,
      ),
    ).toBe("restore");
  });

  it("已满 24h 自动隐藏 → 不给恢复项（不管是否手动标记过）", () => {
    const autoHidden = makeTask({ status: "done", completedAt: NOW - DONE_PLANE_TTL_MS });
    expect(planeVisibilityAction(autoHidden, NOW)).toBeNull();
    expect(planeVisibilityAction({ ...autoHidden, planeHidden: true }, NOW)).toBeNull();
    // 距离 24h 还差 1ms：仍是手动可恢复窗口
    expect(
      planeVisibilityAction(
        makeTask({
          status: "done",
          completedAt: NOW - DONE_PLANE_TTL_MS + 1,
          planeHidden: true,
        }),
        NOW,
      ),
    ).toBe("restore");
  });

  it("未完成 / 已放弃永远不给平面可见性操作（planeHidden=true 也不行）", () => {
    for (const status of ["todo", "doing", "dropped"] as const) {
      expect(
        planeVisibilityAction(makeTask({ status, planeHidden: true }), NOW),
        status,
      ).toBeNull();
    }
  });
});

describe("四象限显示时间窗口", () => {
  it("绝对时间：早于显示起点隐藏，到达隐藏起点隐藏", () => {
    const task = makeTask({ planeShowFrom: 1_000, planeHideAt: 5_000 });
    expect(hasPlaneWindow(task)).toBe(true);
    expect(isHiddenFromPlane(task, 999)).toBe(true);
    expect(getPlaneVisibility(task, 999).reason).toBe("before-show");
    expect(isHiddenFromPlane(task, 1_000)).toBe(false);
    expect(isHiddenFromPlane(task, 4_999)).toBe(false);
    expect(isHiddenFromPlane(task, 5_000)).toBe(true);
    expect(getPlaneVisibility(task, 5_000).reason).toBe("after-hide");
  });

  it("相对开始时间：提前 1 天显示、开始当天结束后隐藏", () => {
    const start = new Date(2026, 11, 25, 15, 0, 0, 0).getTime();
    const day = 24 * 60 * 60 * 1000;
    const task = makeTask({
      startAt: start,
      planeShowRule: { anchor: "start", offsetDays: -1 },
      planeHideRule: { anchor: "start", offsetDays: 0 },
    });
    expect(isHiddenFromPlane(task, startOfDay(start) - day - 1)).toBe(true);
    expect(isHiddenFromPlane(task, startOfDay(start) - day)).toBe(false);
    expect(isHiddenFromPlane(task, startOfDay(start))).toBe(false);
    expect(isHiddenFromPlane(task, endOfDay(start))).toBe(false);
    expect(isHiddenFromPlane(task, endOfDay(start) + 1)).toBe(true);
  });

  it("occurrence 锚点：非重复任务默认当天 00:00 到当天结束", () => {
    const start = new Date(2026, 11, 25, 15, 0, 0, 0).getTime();
    const task = makeTask({
      startAt: start,
      planeShowRule: { anchor: "occurrence", offsetDays: 0 },
      planeHideRule: { anchor: "occurrence", offsetDays: 0 },
    });
    expect(isHiddenFromPlane(task, startOfDay(start) - 1)).toBe(true);
    expect(isHiddenFromPlane(task, startOfDay(start))).toBe(false);
    expect(isHiddenFromPlane(task, endOfDay(start))).toBe(false);
    expect(isHiddenFromPlane(task, endOfDay(start) + 1)).toBe(true);
  });

  it("重复日程：只在每次发生当天显示，间隔日隐藏", () => {
    const start = new Date(2026, 11, 2, 10, 0, 0, 0).getTime();
    const task = makeTask({
      startAt: start,
      rrule: "FREQ=WEEKLY;BYDAY=WE;COUNT=5",
      planeShowRule: { anchor: "occurrence", offsetDays: 0 },
      planeHideRule: { anchor: "occurrence", offsetDays: 0 },
    });
    const dec23 = new Date(2026, 11, 23, 12, 0, 0, 0).getTime();
    const dec24 = new Date(2026, 11, 24, 12, 0, 0, 0).getTime();
    const dec22 = new Date(2026, 11, 22, 12, 0, 0, 0).getTime();
    expect(isHiddenFromPlane(task, dec22)).toBe(true);
    expect(getPlaneVisibility(task, dec22).reason).toBe("before-show");
    expect(isHiddenFromPlane(task, dec23)).toBe(false);
    expect(isHiddenFromPlane(task, dec24)).toBe(true);
    expect(getPlaneVisibility(task, dec24).reason).toBe("before-show");
  });

  it("没有窗口时保持旧行为；手动隐藏仍然优先", () => {
    const task = makeTask({ status: "todo", startAt: 1_000 });
    expect(hasPlaneWindow(task)).toBe(false);
    expect(isHiddenFromPlane(task, 999_999)).toBe(false);

    const done = makeTask({
      status: "done",
      completedAt: 1_000,
      planeHidden: true,
      planeShowFrom: 0,
    });
    expect(getPlaneVisibility(done, 2_000).reason).toBe("manual");
  });
});
