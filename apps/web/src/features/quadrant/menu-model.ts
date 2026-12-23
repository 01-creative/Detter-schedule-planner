import { QUADRANT_META, QUADRANT_ORDER } from "@detter/shared";
import type { Goal, Quadrant, Task } from "@detter/shared";
import { hasPlaneWindow, planeVisibilityAction } from "@/features/goals/work-items";

/**
 * 右键菜单的「模型」。
 *
 * 和渲染拆开的原因：菜单里哪些项该出现、哪些该禁用、哪一项当前激活，
 * 是最容易被改坏又最难手点的地方。做成纯函数后可以直接断言（见单测）。
 * 菜单组件只负责画出来和键盘焦点，不参与业务判断。
 */

export type MenuEntry =
  | {
      type: "item";
      key: string;
      label: string;
      danger?: boolean;
      disabled?: boolean;
      active?: boolean;
      shortcut?: string;
    }
  | { type: "submenu"; key: string; label: string; items: MenuEntry[] }
  | { type: "separator"; key: string };

export interface TaskMenuContext {
  task: Task;
  goals: readonly Goal[];
  /** 卡片当前所在象限（菜单里的「移动到」用它标出当前位置） */
  quadrant: Quadrant;
  /** 当前时刻：判断已完成任务是否在 24h 窗口内 / 是否已自动隐藏（默认 Date.now()） */
  now?: number;
}

/** 空白色右键：只需要「在此新建任务」，别把整张任务菜单搬过来。 */
export function buildCellContextMenu(): MenuEntry[] {
  return [{ type: "item", key: "new", label: "在此新建任务" }];
}

/**
 * 预测路线上的右键菜单。
 *
 * 只做两件事：在点击位置设中止点；已有中止点时取消它。
 * 命中区域是轨迹的透明 hit path，所以菜单里不出现「新建 / 删除」这类任务操作，
 * 避免用户以为右键的是任务本身。
 */
export function buildMotionContextMenu({
  task,
}: {
  task: Pick<Task, "velocityStopAt">;
}): MenuEntry[] {
  const hasStop = typeof task.velocityStopAt === "number" && Number.isFinite(task.velocityStopAt);
  return [
    { type: "item", key: "motion-stop", label: "在此设置中止点…" },
    ...(hasStop
      ? [{ type: "item" as const, key: "motion-release-stop", label: "取消中止点" }]
      : []),
  ];
}

export function buildTaskContextMenu({
  task,
  goals,
  quadrant,
  now = Date.now(),
}: TaskMenuContext): MenuEntry[] {
  const done = task.status === "done";
  /*
   * 已完成任务的「平面可见性」入口：
   * 在平面上 → 从平面隐藏；手动隐藏且未满 24h → 重新显示；满 24h 自动隐藏 → 不给假入口。
   */
  const planeVisibility = planeVisibilityAction(task, now);
  const planeVisibilityItems: MenuEntry[] = planeVisibility
    ? [
        {
          type: "item",
          key: "toggle-plane-hidden",
          label: planeVisibility === "hide" ? "从平面隐藏" : "重新显示在平面",
        },
      ]
    : [];
  const hasDate =
    typeof task.startAt === "number" ||
    typeof task.dueAt === "number" ||
    (typeof task.rrule === "string" && task.rrule.length > 0);
  const planeWindowItems: MenuEntry[] = [
    ...(hasDate ? [{ type: "item" as const, key: "plane-day-show", label: "当天显示" }] : []),
    ...(hasPlaneWindow(task)
      ? [{ type: "item" as const, key: "plane-window-clear", label: "清除显示时间" }]
      : []),
  ];

  return [
    { type: "item", key: "new", label: "新建任务" },
    { type: "separator", key: "sep-1" },
    {
      type: "item",
      key: "toggle-done",
      label: done ? "取消完成" : "完成",
      shortcut: "Space",
    },
    ...planeVisibilityItems,
    ...planeWindowItems,
    {
      type: "submenu",
      key: "move",
      label: "移动到",
      items: QUADRANT_ORDER.map((target) => ({
        type: "item" as const,
        key: `move:${target}`,
        label: `Q${target} ${QUADRANT_META[target].short}`,
        active: target === quadrant,
      })),
    },
    { type: "item", key: "coords", label: "设置精确坐标…" },
    {
      type: "submenu",
      key: "goal",
      label: "关联目标",
      items: [
        ...goals
          .filter((goal) => goal.status === "active")
          .map((goal) => ({
            type: "item" as const,
            key: `goal:${goal.id}`,
            label: goal.title,
            active: goal.id === task.goalId,
          })),
        ...(goals.some((goal) => goal.status === "active")
          ? []
          : [
              {
                type: "item" as const,
                key: "goal:none",
                label: "还没有进行中的目标",
                disabled: true,
              },
            ]),
        { type: "separator" as const, key: "goal-sep" },
        {
          type: "item" as const,
          key: task.goalId ? "goal:clear" : "goal:new",
          label: task.goalId ? "取消关联" : "新建目标…",
        },
      ],
    },
    { type: "separator", key: "sep-2" },
    { type: "item", key: "copy", label: "复制标题" },
    { type: "item", key: "delete", label: "删除", danger: true, shortcut: "Del" },
  ];
}
