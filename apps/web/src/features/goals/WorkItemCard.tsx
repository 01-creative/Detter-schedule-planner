import type { Course, Goal, Task } from "@detter/shared";
import { QUADRANT_META } from "@detter/shared";
import { Menu, Popover, cn } from "@detter/ui";
import { Check, Eye, EyeOff, MoreHorizontal, RotateCcw, Target, Trash2 } from "lucide-react";
import { formatShortDate } from "@/lib/format";
import { resolveTaskColor } from "@/lib/task-color";
import { taskNumber } from "@/lib/task-label";
import { quadrantFromPosition, resolveTaskPoint } from "@/features/quadrant/geometry";
import { GOAL_COLORS } from "./goal-visuals";
import { axisReadout, getPlaneVisibility, isOverdue, planeVisibilityAction } from "./work-items";

/**
 * 右栏的一张「工作项」卡。
 *
 * 一张卡承载一个点在平面上的全部可编辑信息：
 * - 左侧圆点：任务自己的颜色（点击改色，null = 跟随目标）；
 * - 标题：点击打开任务详情；
 * - 数值行：紧急 0.72 · 重要 0.80（点击打开精确坐标对话框）；
 * - 日期行：截止 12-28 · 创建 11-20（没有截止就只写创建）；
 * - 右下角菜单：完成 / 关联目标 / 删除；已完成任务还多一项「从平面隐藏 / 重新显示在平面」，
 *   被隐藏（手动或满 24h 自动）的卡上会标出「已从平面隐藏 / 已自动隐藏」；
 * - 最左侧 2px 竖条用象限色 —— 一眼区分 Q1..Q4，和圆点颜色互不抢戏。
 *
 * 所有写操作都由父组件转交给命令层（task.update / task.complete / task.delete），
 * 这张卡只负责「发出意图」，不碰数据库。
 */
export interface WorkItemCardProps {
  task: Task;
  /** 显示位置（运动点用当前有效位置；不传则用库里的锚点） */
  point?: { x: number; y: number };
  goal: Goal | null;
  course: Course | null;
  onOpen: (task: Task) => void;
  onOpenCoordinates: (task: Task) => void;
  onSetColor: (task: Task, color: string | null) => void;
  onToggleDone: (task: Task) => void;
  onDelete: (task: Task) => void;
  onLinkGoal: (task: Task) => void;
  /** 已完成任务：从平面隐藏 / 重新显示在平面（由 WorkItemRail 调 patchTask + toast） */
  onTogglePlaneHidden?: (task: Task) => void;
  /** 当前时刻：判断已完成任务是否已隐藏 / 是否还在 24h 可恢复窗口（默认 Date.now()） */
  now?: number;
}

export function WorkItemCard({
  task,
  point: pointOverride,
  goal,
  course,
  onOpen,
  onOpenCoordinates,
  onSetColor,
  onToggleDone,
  onDelete,
  onLinkGoal,
  onTogglePlaneHidden,
  now: nowProp,
}: WorkItemCardProps) {
  const point = pointOverride ?? resolveTaskPoint(task);
  const quadrant = quadrantFromPosition(point.x, point.y);
  const color = resolveTaskColor(task, goal, course);
  const done = task.status === "done";
  const dropped = task.status === "dropped";
  const due = typeof task.dueAt === "number" ? task.dueAt : null;
  const overdue = isOverdue(task);
  const now = nowProp ?? Date.now();
  const visibility = getPlaneVisibility(task, now);
  const hiddenFromPlane = visibility.hidden;
  const planeVisibility = planeVisibilityAction(task, now);
  const planeHiddenBadge =
    visibility.reason === "manual"
      ? "已从平面隐藏"
      : visibility.reason === "done-ttl"
        ? "已自动隐藏"
        : visibility.reason === "before-show"
          ? "未到显示时间"
          : visibility.reason === "after-hide"
            ? "已过隐藏时间"
            : "已从平面隐藏";

  return (
    <li
      data-work-item={task.id}
      data-quadrant={quadrant}
      data-plane-hidden={hiddenFromPlane ? "true" : undefined}
      className={cn(
        // 不能加 overflow-hidden：色板是卡片内绝对定位弹层，会被裁掉；
        // 「更多操作」菜单已 portal 到 body（见 @detter/ui 的 Menu/Popover）
        "group/work relative rounded-lg border border-border bg-surface-solid shadow-1",
        "transition-[border-color,box-shadow] duration-[var(--dur-1)] hover:border-border-strong",
        (done || dropped) && "opacity-75",
      )}
    >
      {/* 象限色竖条：只表达「属于哪一格」，不参与改色 */}
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 w-[2px] rounded-full"
        style={{ backgroundColor: `var(--q${quadrant}-accent)` }}
      />
      <span className="sr-only">
        Q{quadrant} {QUADRANT_META[quadrant].name}
      </span>

      <div className="flex items-start gap-2 py-1.5 pr-1 pl-2.5">
        <Popover
          align="start"
          role="dialog"
          label={`「${task.title}」的颜色`}
          className="w-[182px]"
          trigger={
            <button
              type="button"
              aria-label={`设置「${task.title}」的颜色`}
              aria-haspopup="dialog"
              className={cn(
                "mt-1 inline-flex size-3.5 shrink-0 items-center justify-center rounded-full",
                "ring-1 ring-black/10 transition-transform duration-[var(--dur-1)] hover:scale-110",
                "focus-visible:outline-2 focus-visible:outline-accent/50",
              )}
              style={{ backgroundColor: color }}
            />
          }
        >
          {(close) => (
            <div>
              <p className="px-1 pb-1 text-micro text-ink-500">颜色</p>
              <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="任务颜色">
                {GOAL_COLORS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-label={`颜色 ${value}`}
                    aria-pressed={task.color === value}
                    onClick={() => {
                      onSetColor(task, value);
                      close();
                    }}
                    className={cn(
                      "size-6 rounded-full transition-transform duration-[var(--dur-1)] hover:scale-110",
                      task.color === value &&
                        "ring-2 ring-ink-300 ring-offset-2 ring-offset-surface-solid",
                    )}
                    style={{ backgroundColor: value }}
                  />
                ))}
              </div>
              <button
                type="button"
                aria-pressed={task.color === null}
                onClick={() => {
                  onSetColor(task, null);
                  close();
                }}
                className={cn(
                  "mt-1.5 flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-micro",
                  "transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken",
                  task.color === null ? "text-accent" : "text-ink-500",
                )}
              >
                <span
                  aria-hidden="true"
                  className="size-3 shrink-0 rounded-full border border-border-strong"
                  style={{ backgroundColor: goal?.color ?? "transparent" }}
                />
                跟随目标
                {!goal && <span className="text-ink-300">（默认灰）</span>}
              </button>
            </div>
          )}
        </Popover>

        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => onOpen(task)}
            title={task.title}
            className={cn(
              "block w-full truncate text-left text-caption leading-5 font-strong text-ink-900",
              "transition-colors duration-[var(--dur-1)] hover:text-accent",
              (done || dropped) && "text-ink-300 line-through",
            )}
          >
            {Number(task.seq ?? 0) > 0 && (
              <span className="tabular mr-1 text-micro font-normal text-ink-400">
                {taskNumber(task)}
              </span>
            )}
            {task.title}
          </button>

          <button
            type="button"
            onClick={() => onOpenCoordinates(task)}
            aria-label={`设置「${task.title}」的精确坐标`}
            className={cn(
              "tabular mt-0.5 block text-left text-micro text-ink-500",
              "transition-colors duration-[var(--dur-1)] hover:text-accent",
            )}
          >
            {axisReadout(point.x, point.y)}
          </button>

          {hiddenFromPlane && (
            <p
              className="mt-1 inline-flex items-center gap-1 rounded-full bg-surface-sunken px-1.5 py-0.5 text-[10.5px] leading-4 text-ink-500"
              data-plane-hidden-badge=""
            >
              <EyeOff className="size-3 shrink-0" aria-hidden="true" />
              {planeHiddenBadge}
            </p>
          )}

          <p className="mt-0.5 truncate text-micro text-ink-300">
            {due !== null && (
              <>
                <span className={cn("tabular", overdue && "text-danger-ink")}>
                  截止 {formatShortDate(due)}
                </span>
                <span aria-hidden="true"> · </span>
              </>
            )}
            <span className="tabular">创建 {formatShortDate(task.createdAt)}</span>
            {goal && <span className="ml-1 text-ink-300">@{goal.title}</span>}
          </p>
        </div>

        <Menu
          align="end"
          label={`「${task.title}」操作`}
          trigger={
            <button
              type="button"
              aria-label={`「${task.title}」更多操作`}
              className={cn(
                "mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-ink-300",
                "transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-700",
                "opacity-70 focus-visible:opacity-100 group-hover/work:opacity-100",
              )}
            >
              <MoreHorizontal className="size-3.5" aria-hidden="true" />
            </button>
          }
          items={[
            {
              key: "toggle-done",
              label: done ? "取消完成" : "完成",
              icon: done ? (
                <RotateCcw className="size-3.5" aria-hidden="true" />
              ) : (
                <Check className="size-3.5" aria-hidden="true" />
              ),
              onSelect: () => onToggleDone(task),
            },
            ...(planeVisibility
              ? [
                  {
                    key: "toggle-plane-hidden",
                    label: planeVisibility === "hide" ? "从平面隐藏" : "重新显示在平面",
                    icon:
                      planeVisibility === "hide" ? (
                        <EyeOff className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Eye className="size-3.5" aria-hidden="true" />
                      ),
                    onSelect: () => onTogglePlaneHidden?.(task),
                  },
                ]
              : []),
            {
              key: "link-goal",
              label: task.goalId ? "更换目标…" : "关联目标…",
              icon: <Target className="size-3.5" aria-hidden="true" />,
              onSelect: () => onLinkGoal(task),
            },
            {
              key: "delete",
              label: "删除",
              icon: <Trash2 className="size-3.5" aria-hidden="true" />,
              danger: true,
              onSelect: () => onDelete(task),
            },
          ]}
        />
      </div>
    </li>
  );
}

export default WorkItemCard;
