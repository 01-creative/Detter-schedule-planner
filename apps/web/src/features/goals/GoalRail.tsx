import { useCallback, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Plus, X } from "lucide-react";
import type { Goal, GoalKind, Quadrant, Task } from "@detter/shared";
import { QUADRANT_META } from "@detter/shared";
import { Button, Tabs, cn, useToast } from "@detter/ui";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { useQuadrantDrag } from "@/features/quadrant/DragProvider";
import { setTaskDone } from "@/features/quadrant/task-actions";
import { useBoardGoals, useBoardTasks } from "@/features/quadrant/queries";
import { TemplateDialog } from "./TemplateDialog";
import { GoalCard } from "./GoalCard";
import {
  deleteGoalKeepTasks,
  expandTemplate,
  saveGoalOrder,
  toggleGoalMilestone,
} from "./goal-actions";
import { useGoalDialogStore } from "./goal-dialog";
import {
  goalsOfKind,
  groupTasksByGoal,
  reorderGoals,
  summarizeGoalTasks,
} from "./rules";

/**
 * 「目标面板」：右栏顶部「目标」按钮打开的抽屉内容。
 *
 * 这里放的是**原来那一栏目标的全部功能**（分类 tab、进度环、拖到象限建任务、
 * 上下重排、铺开模板、里程碑、删除目标但保留任务），一个都没丢。
 *
 * 它不再是平面右侧的常驻栏：常驻位置让给了「工作项」逐点卡片，
 * 因为用户每天真正要动的是点，而目标是低频的整理动作。
 *
 * 注意抽屉是**非模态**的：没有背板遮罩，所以「从抽屉里把目标拖到平面上」仍然可行
 * （落点判定靠 elementFromPoint，遮罩会挡住它）。
 */
export interface GoalRailProps {
  /** 关闭抽屉；不传则不渲染关闭按钮（用于将来嵌入别处） */
  onClose?: () => void;
  className?: string;
}

const TAB_ITEMS = [
  { value: "once", label: "一次性" },
  { value: "recurring", label: "周期" },
  { value: "template", label: "模板" },
] as const;

const EMPTY_HINT: Record<GoalKind, string> = {
  once: "还没有一次性目标。写下一个有截止日的结果。",
  recurring: "还没有周期目标。把想长期坚持的事放进来。",
  template: "还没有模板。把重复发生的一套流程存成模板。",
};

export function GoalRail({ onClose, className }: GoalRailProps) {
  const goals = useBoardGoals();
  const { data: tasks } = useBoardTasks();
  const { startGoalDrag, isClickSuppressed } = useQuadrantDrag();
  const { toast } = useToast();
  const openDialog = useGoalDialogStore((state) => state.openDialog);

  const [tab, setTab] = useState<GoalKind>("once");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [reorderId, setReorderId] = useState<string | null>(null);
  const [templateGoal, setTemplateGoal] = useState<Goal | null>(null);
  /** 待确认删除的目标 */
  const [deleteTarget, setDeleteTarget] = useState<Goal | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const tasksByGoal = useMemo(() => groupTasksByGoal(tasks), [tasks]);
  const visible = useMemo(() => goalsOfKind(goals, tab), [goals, tab]);
  const tabCounts = useMemo(
    () => ({
      once: goals.filter((goal) => goal.kind === "once").length,
      recurring: goals.filter((goal) => goal.kind === "recurring").length,
      template: goals.filter((goal) => goal.kind === "template").length,
    }),
    [goals],
  );

  const toggleExpand = useCallback(
    (goal: Goal) => {
      if (isClickSuppressed()) return;
      setExpandedId((current) => (current === goal.id ? null : goal.id));
    },
    [isClickSuppressed],
  );

  /* 上下拖动重排：只量一次卡片中线，松手时提交一次 sortIndex 序列 */
  const startReorder = useCallback(
    (goal: Goal, event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const list = goalsOfKind(goals, tab);
      const from = list.findIndex((item) => item.id === goal.id);
      if (from < 0) return;
      setReorderId(goal.id);

      const cleanup = () => {
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        setReorderId(null);
      };
      const onCancel = () => cleanup();
      const onUp = (upEvent: PointerEvent) => {
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        setReorderId(null);

        const cards = Array.from(
          listRef.current?.querySelectorAll<HTMLElement>("[data-goal-id]") ?? [],
        );
        let insertion = cards.length;
        for (let index = 0; index < cards.length; index += 1) {
          const node = cards[index];
          if (!node) continue;
          const rect = node.getBoundingClientRect();
          if (upEvent.clientY < rect.top + rect.height / 2) {
            insertion = index;
            break;
          }
        }
        const to = Math.max(0, Math.min(list.length - 1, insertion > from ? insertion - 1 : insertion));
        if (to === from) return;
        void saveGoalOrder(reorderGoals(list, from, to));
      };

      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [goals, tab],
  );

  const reorderByKey = useCallback(
    (goal: Goal, delta: -1 | 1) => {
      const list = goalsOfKind(goals, tab);
      const from = list.findIndex((item) => item.id === goal.id);
      if (from < 0) return;
      const to = Math.max(0, Math.min(list.length - 1, from + delta));
      if (to === from) return;
      void saveGoalOrder(reorderGoals(list, from, to));
    },
    [goals, tab],
  );

  const handleTemplateConfirm = useCallback(
    async (goal: Goal, titles: string[], quadrant: Quadrant) => {
      const created = await expandTemplate(goal, titles, quadrant);
      setTemplateGoal(null);
      toast({
        title: `已铺开 ${created.length} 条任务`,
        description: `放进 Q${quadrant} · ${QUADRANT_META[quadrant].name}`,
        tone: "success",
      });
    },
    [toast],
  );

  const handleToggleTask = useCallback((task: Task) => {
    void setTaskDone(task, task.status !== "done");
  }, []);

  return (
    <div className={cn("flex h-full min-h-0 flex-col gap-2", className)}>
      <div className="flex shrink-0 items-center gap-2">
        <h2 className="text-h2 text-ink-900">目标</h2>
        <span className="tabular rounded-full bg-surface-sunken px-1.5 text-micro text-ink-500">
          {goals.length}
        </span>
        <p className="ml-1 min-w-0 flex-1 truncate text-micro text-ink-300">拖到象限即建任务</p>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭目标面板"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-300 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-700"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>

      <Tabs
        ariaLabel="目标分类"
        className="shrink-0"
        value={tab}
        onValueChange={(value) => setTab(value as GoalKind)}
        items={TAB_ITEMS.map((item) => ({
          value: item.value,
          label: item.label,
          count: tabCounts[item.value],
        }))}
      />

      <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
        <ul ref={listRef} className="space-y-1.5">
          {visible.map((goal) => {
            const goalTasks = tasksByGoal.get(goal.id) ?? [];
            return (
              <GoalCard
                key={goal.id}
                goal={goal}
                tasks={goalTasks}
                stats={summarizeGoalTasks(goalTasks)}
                expanded={expandedId === goal.id}
                reordering={reorderId === goal.id}
                showExpand
                onToggleExpand={toggleExpand}
                onStartDrag={(item, event) => startGoalDrag(item, event)}
                onStartReorder={startReorder}
                onReorderKey={reorderByKey}
                onExpandTemplate={(item) => setTemplateGoal(item)}
                onToggleTask={handleToggleTask}
                onToggleMilestone={(item, milestoneId) => {
                  void toggleGoalMilestone(item, milestoneId);
                }}
                onDelete={(item) => setDeleteTarget(item)}
              />
            );
          })}
        </ul>

        {visible.length === 0 && (
          <div className="mt-1 rounded-lg border border-dashed border-border-strong px-3 py-5 text-center">
            <p className="text-micro text-ink-500">{EMPTY_HINT[tab]}</p>
          </div>
        )}
      </div>

      <div className="mt-1 shrink-0 border-t border-border pt-2">
        <Button
          variant="secondary"
          size="sm"
          className="w-full"
          leftIcon={<Plus className="size-3.5" aria-hidden="true" />}
          onClick={() => openDialog()}
        >
          新建目标
        </Button>
      </div>

      <TemplateDialog
        goal={templateGoal}
        onClose={() => setTemplateGoal(null)}
        onConfirm={handleTemplateConfirm}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={deleteTarget ? `删除目标「${deleteTarget.title}」？` : "删除目标？"}
        description="目标下的任务会保留，只是不再关联它；它们仍会以自己的卡片出现在「工作项」里。"
        confirmLabel="删除"
        tone="danger"
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (!target) return;
          void deleteGoalKeepTasks(target).then((count) => {
            toast({
              title: "目标已删除",
              description: count > 0 ? `${count} 个任务已解除关联` : undefined,
              tone: "success",
            });
          });
        }}
      />
    </div>
  );
}

export default GoalRail;
