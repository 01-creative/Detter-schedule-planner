import { Fragment, useCallback, useMemo, useState } from "react";
import { Layers, Plus, Target } from "lucide-react";
import { effectivePosition, hasMotion, type Goal, type Task } from "@detter/shared";
import { Button, Dialog, Input, cn, useToast } from "@detter/ui";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { useUIStore } from "@/stores/ui";
import { courseIdFromTags } from "@/lib/task-color";
import { useAllCourses, useBoardGoals, useBoardTasks } from "@/features/quadrant/queries";
import { nextFreePlanePosition, resolveTaskPoint } from "@/features/quadrant/geometry";
import {
  createTask,
  patchTask,
  removeTask,
  setTaskDone,
  setTaskGoal,
} from "@/features/quadrant/task-actions";
import { WorkItemCard } from "./WorkItemCard";
import { isFinished, sortWorkItems } from "./work-items";
import { useNow } from "@/lib/use-now";

/**
 * 右侧「工作项」栏。
 *
 * 这一栏取代了旧的「目标卡 + 未关联目标折叠块」两段式：
 * **平面上的每个点都在这里有一张完整可交互的卡**，不分局内还是局外，
 * 也不分「有目标」还是「没目标」——右键新建的点同样能改颜色、看坐标、看日期。
 *
 * 目标没有消失：它退到顶部「目标」按钮打开的抽屉里（GoalPanel），
 * 拖目标到平面建任务的能力原样保留。
 *
 * 所有写操作都走命令层（task.create / task.update / task.complete / task.delete），
 * 这一层只负责把用户意图翻译成命令，绝不直接 saveEntity。
 */
export interface WorkItemRailProps {
  onCollapse?: () => void;
  embedded?: boolean;
  className?: string;
}

export function WorkItemRail({ onCollapse, embedded = false, className }: WorkItemRailProps) {
  const { data: tasks, loading } = useBoardTasks();
  const goals = useBoardGoals();
  const courses = useAllCourses();
  const { toast } = useToast();
  const coursesById = useMemo(() => new Map(courses.map((c) => [c.id, c])), [courses]);
  const courseOf = useCallback(
    (task: Task) => {
      const id = courseIdFromTags(task.tags);
      return id ? (coursesById.get(id) ?? null) : null;
    },
    [coursesById],
  );

  const setGoalPanelOpen = useUIStore((state) => state.setGoalPanelOpen);
  const setRailDrawerOpen = useUIStore((state) => state.setGoalRailDrawerOpen);
  const setDetailTaskId = useUIStore((state) => state.setDetailTaskId);
  const setCoordTaskId = useUIStore((state) => state.setCoordTaskId);

  const [newOpen, setNewOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [goalTarget, setGoalTarget] = useState<Task | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Task | null>(null);

  const goalsById = useMemo(() => new Map(goals.map((goal) => [goal.id, goal])), [goals]);
  const ordered = useMemo(() => sortWorkItems(tasks), [tasks]);
  /** 有运动点时让右栏的读数跟着走（无运动点时仍是 30 秒一跳，避免无谓重算） */
  const hasMovingTask = useMemo(() => tasks.some((task) => hasMotion(task)), [tasks]);
  const now = useNow(hasMovingTask ? 1000 : 30_000);
  const pointNow = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const task of tasks) map.set(task.id, effectivePosition(task, now));
    return map;
  }, [tasks, now]);
  const allPoints = useMemo(
    () => tasks.map((task) => pointNow.get(task.id) ?? resolveTaskPoint(task)),
    [tasks, pointNow],
  );

  /* --------------------------------- 打开 --------------------------------- */

  const openTaskDetail = useCallback((task: Task) => setDetailTaskId(task.id), [setDetailTaskId]);

  const openCoordinateDialog = useCallback(
    (task: Task) => setCoordTaskId(task.id),
    [setCoordTaskId],
  );

  const openGoalPanel = useCallback(() => {
    // 平板上这一栏本身是个抽屉：先收起它，目标面板才不会被压在下面
    if (embedded) setRailDrawerOpen(false);
    setGoalPanelOpen(true);
  }, [embedded, setGoalPanelOpen, setRailDrawerOpen]);

  /* --------------------------------- 写入 --------------------------------- */

  const changeColor = useCallback(
    (task: Task, color: string | null) => {
      void patchTask(task, { color }).catch(() => {
        toast({ title: "改颜色失败", description: "任务可能已被删除，刷新后再试", tone: "danger" });
      });
    },
    [toast],
  );

  const toggleDone = useCallback((task: Task) => {
    void setTaskDone(task, task.status !== "done");
  }, []);

  /**
   * 已完成任务：从平面隐藏 / 重新显示在平面。
   * 只改 planeHidden（未完成时命令层会自动清掉），成功后 toast 文案与平面右键菜单一致。
   */
  const togglePlaneHidden = useCallback(
    (task: Task) => {
      const nextHidden = !task.planeHidden;
      void patchTask(task, { planeHidden: nextHidden })
        .then(() => {
          toast({
            title: nextHidden ? "已从平面隐藏" : "已重新显示在平面",
            description: nextHidden
              ? "右栏仍保留这张卡，可随时重新显示"
              : "点已回到平面（位置按当前时刻）",
            tone: "success",
          });
        })
        .catch(() => {
          toast({
            title: nextHidden ? "隐藏失败" : "恢复失败",
            description: "请刷新后再试",
            tone: "danger",
          });
        });
    },
    [toast],
  );

  const linkGoal = useCallback(
    (task: Task, goalId: string | null) => {
      void setTaskGoal(task, goalId)
        .then(() => {
          toast({
            title: goalId ? "已关联目标" : "已解除关联",
            description: goalId ? goalsById.get(goalId)?.title : undefined,
            tone: "success",
          });
        })
        .catch(() => {
          toast({ title: "关联失败", description: "请刷新后再试", tone: "danger" });
        });
    },
    [goalsById, toast],
  );

  const confirmDelete = useCallback(
    (task: Task) => {
      void removeTask(task)
        .then(() => toast({ title: "已删除", description: task.title, tone: "success" }))
        .catch(() => {
          toast({ title: "删除失败", description: "请刷新后再试", tone: "danger" });
        });
    },
    [toast],
  );

  const submitNew = useCallback(() => {
    const title = newTitle.trim();
    if (!title) return;
    const point = nextFreePlanePosition(allPoints);
    void createTask({ title, posX: point.x, posY: point.y, source: "manual" })
      .then(() => {
        setNewTitle("");
        setNewOpen(false);
        toast({
          title: "已新建工作项",
          description: "它已经出现在平面上，可以拖到想要的位置",
          tone: "success",
        });
      })
      .catch(() => {
        toast({ title: "新建失败", description: "请刷新后再试", tone: "danger" });
      });
  }, [allPoints, newTitle, toast]);

  /* --------------------------------- 渲染 --------------------------------- */

  const activeGoals = goals.filter((goal) => goal.status === "active");
  const linkTargetGoal = goalTarget?.goalId ? (goalsById.get(goalTarget.goalId) ?? null) : null;

  return (
    <div
      className={cn(
        "flex min-h-0 flex-col",
        embedded ? "gap-2" : "h-full rounded-xl border border-border bg-surface p-3 shadow-1",
        className,
      )}
    >
      <div className="flex shrink-0 items-center gap-2">
        {embedded ? (
          // 抽屉自己的标题已经是「工作项」，这里只留计数，避免同一个词出现两遍
          <span className="tabular text-caption text-ink-500">共 {tasks.length} 项</span>
        ) : (
          <>
            <h2 className="text-h2 text-ink-900">工作项</h2>
            <span className="tabular rounded-full bg-surface-sunken px-1.5 text-micro text-ink-500">
              {tasks.length}
            </span>
          </>
        )}
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="sm"
            variant="primary"
            leftIcon={<Plus className="size-3.5" aria-hidden="true" />}
            onClick={() => setNewOpen(true)}
          >
            新建
          </Button>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<Target className="size-3.5" aria-hidden="true" />}
            onClick={openGoalPanel}
          >
            目标
          </Button>
          {onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              aria-label="收起工作项栏"
              className="inline-flex size-7 items-center justify-center rounded-md text-ink-300 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-700"
            >
              <Layers className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div
        data-work-item-list=""
        className={cn(
          "mt-1 min-h-0 pr-0.5",
          embedded ? "max-h-[54dvh] flex-none overflow-y-auto" : "flex-1 overflow-y-auto",
        )}
      >
        <ul aria-label="工作项列表" className="space-y-1.5 pb-40">
          {ordered.map((task, index) => {
            // 已完成/已放弃统一沉底（见 sortWorkItems），在第一条完成项前加一条分隔
            const startsFinished =
              isFinished(task) && (index === 0 || !isFinished(ordered[index - 1]!));
            return (
              <Fragment key={task.id}>
                {startsFinished && (
                  <li
                    role="separator"
                    aria-label="已完成"
                    className="flex items-center gap-2 pt-2 pb-0.5 text-micro text-ink-300"
                  >
                    <span className="h-px flex-1 bg-border" aria-hidden="true" />
                    已完成
                    <span className="h-px flex-1 bg-border" aria-hidden="true" />
                  </li>
                )}
                <WorkItemCard
                  task={task}
                  point={pointNow.get(task.id)}
                  goal={task.goalId ? (goalsById.get(task.goalId) ?? null) : null}
                  course={courseOf(task)}
                  onOpen={openTaskDetail}
                  onOpenCoordinates={openCoordinateDialog}
                  onSetColor={changeColor}
                  onToggleDone={toggleDone}
                  onDelete={setDeleteTarget}
                  onLinkGoal={setGoalTarget}
                  onTogglePlaneHidden={togglePlaneHidden}
                  now={now}
                />
              </Fragment>
            );
          })}
        </ul>

        {!loading && ordered.length === 0 && (
          <div className="rounded-lg border border-dashed border-border-strong px-3 py-6 text-center">
            <p className="text-micro text-ink-500">还没有工作项。</p>
            <p className="mt-1 text-micro text-ink-300">
              双击平面空白，或 <span className="text-ink-500">右键空白 = 在该坐标新建</span>
            </p>
          </div>
        )}
      </div>

      {/* 新建：不先设目标也能建——这是这一栏存在的意义 */}
      <Dialog
        open={newOpen}
        onOpenChange={(open) => {
          setNewOpen(open);
          if (!open) setNewTitle("");
        }}
        title="新建工作项"
        description="默认落在 Q2 靠近中心处；不给象限也行，之后拖动即可。"
        size="sm"
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setNewOpen(false)}>
              取消
            </Button>
            <Button size="sm" onClick={submitNew} disabled={newTitle.trim().length === 0}>
              创建
            </Button>
          </>
        }
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitNew();
          }}
        >
          <Input
            autoFocus
            value={newTitle}
            aria-label="新工作项标题"
            placeholder="写下要做的事…"
            maxLength={500}
            onChange={(event) => setNewTitle(event.target.value)}
          />
        </form>
      </Dialog>

      {/* 关联目标：列表里选一个，立刻落库 */}
      <Dialog
        open={goalTarget !== null}
        onOpenChange={(open) => {
          if (!open) setGoalTarget(null);
        }}
        title="关联目标"
        description={
          goalTarget ? `把「${goalTarget.title}」挂到一个目标上；也可以就地解除关联。` : undefined
        }
        size="sm"
        footer={
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const target = goalTarget;
              setGoalTarget(null);
              if (target) linkGoal(target, null);
            }}
          >
            不关联
          </Button>
        }
      >
        {activeGoals.length === 0 ? (
          <p className="text-caption text-ink-500">
            还没有目标。先点这一栏顶部的「目标」→「新建目标」。
          </p>
        ) : (
          <ul className="space-y-1">
            {activeGoals.map((goal: Goal) => {
              const active = linkTargetGoal?.id === goal.id;
              return (
                <li key={goal.id}>
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      const target = goalTarget;
                      setGoalTarget(null);
                      if (target) linkGoal(target, goal.id);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body",
                      "transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken",
                      active ? "bg-accent-soft text-accent" : "text-ink-700",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: goal.color }}
                    />
                    <span className="min-w-0 flex-1 truncate">{goal.title}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={deleteTarget ? `删除「${deleteTarget.title}」？` : "删除工作项？"}
        description="它会被软删除，从平面和这一栏一起消失。关联的目标不会被删掉。"
        confirmLabel="删除"
        tone="danger"
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target) confirmDelete(target);
        }}
      />
    </div>
  );
}

export default WorkItemRail;
