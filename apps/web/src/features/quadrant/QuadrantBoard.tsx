import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { FocusEvent as ReactFocusEvent, MouseEvent as ReactMouseEvent } from "react";
import type { Goal, Quadrant, Task } from "@detter/shared";
import {
  QUADRANT_META,
  arrivalMsForPoint,
  effectivePosition,
  hasMotion,
  reanchorAfterDrag,
  releaseStop,
  type MotionPatch,
} from "@detter/shared";
import { useToast } from "@detter/ui";
import { useUIStore } from "@/stores/ui";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { db } from "@/db";
import { createTaskFromGoal } from "@/features/goals/goal-actions";
import { openGoalDialog } from "@/features/goals/goal-dialog";
import { useQuadrantDrag } from "./DragProvider";
import { hasPlaneWindow, isHiddenFromPlane } from "@/features/goals/work-items";
import { useAllCourses, useAllGoals, useBoardTasks } from "./queries";
import { useIsMobile } from "./useMediaQuery";
import { computeBoardStats } from "./stats";
import {
  moveQuadrant,
  nextFreePlanePosition,
  relocateToQuadrant,
  resolveTaskPoint,
  type MoveDirection,
  type PlanePoint,
} from "./geometry";
import { useCoordinateMigration } from "./coord-migration";
import {
  buildCellContextMenu,
  buildMotionContextMenu,
  buildTaskContextMenu,
  type MenuEntry,
} from "./menu-model";
import type { DragPayload, DropTarget } from "./types";
import { BoardStatsBar } from "./BoardStatsBar";
import { QuadrantPlane } from "./QuadrantPlane";
import { ContextMenu } from "./ContextMenu";
import { CoordinateDialog } from "./CoordinateDialog";
import { StopAtPointDialog } from "./StopAtPointDialog";
import { TaskDetailPanel } from "./TaskDetailPanel";
import { UndoBar, type UndoState } from "./UndoBar";
import { usePlaneClock } from "./use-plane-clock";
import {
  applyEffectivePoints,
  currentPointOf,
  defaultStopTimeMs,
  effectiveQuadrantOf,
} from "./motion-view";
import {
  createTask,
  moveTask,
  patchTask,
  placeTask,
  removeTask,
  restoreTask,
  setTaskGoal,
  setTaskPosition,
  toggleTaskDone,
} from "./task-actions";

/**
 * 四象限首页：一张连续的坐标系平面。
 *
 * 这一层只做三件事：把数据分好、把交互（新建/拖动/右键/键盘/撤销）串起来、
 * 把浮层挂上去。视觉与坐标几何分别在 QuadrantPlane / PlaneChrome / geometry 里。
 *
 * 关于 quadrant：它仍然写库（筛选/统计/接口都用它），但每次坐标变化都由
 * task-actions 的 patchTask 重新推导，组件不手动维护第二份事实。
 */

interface MenuState {
  x: number;
  y: number;
  taskId: string | null;
  point: PlanePoint;
  kind: "task" | "blank" | "motion";
}

/** 移动类操作的撤销快照：静止点只记坐标；运动点额外记住速度、锚点与中止点。 */
type MoveSnapshot = Pick<Task, "posX" | "posY" | "quadrant"> &
  Partial<Pick<Task, "velocityX" | "velocityY" | "velocityAt" | "velocityStopAt">>;

class StaleRedoError extends Error {}

function snapshotBeforeMove(task: Task): MoveSnapshot {
  const base: MoveSnapshot = { posX: task.posX, posY: task.posY, quadrant: task.quadrant };
  if (!hasMotion(task)) return base;
  return {
    ...base,
    velocityX: task.velocityX,
    velocityY: task.velocityY,
    velocityAt: task.velocityAt,
    velocityStopAt: task.velocityStopAt,
  };
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

/** 任务数据指纹：撤销后如果又发生编辑/新建，重做前先拦下来。 */
async function taskDataSignature(): Promise<string> {
  const rows = await db.tasks.toArray();
  return rows
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(
      (task) =>
        `${task.id}:${task.updatedAt}:${task.deletedAt ?? ""}:${task.quadrant}:${task.posX}:${task.posY}`,
    )
    .join("|");
}

/**
 * 键盘事件的 target 不一定是 Element：从 window 派发的合成事件（自动化测试、
 * 部分输入法/扩展）会给出 Window，那里没有 closest。统一在这里收口。
 */
function eventElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null;
}

function fallbackCopy(text: string): boolean {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function QuadrantBoard() {
  const { data: tasks, loading } = useBoardTasks();
  /**
   * 平面时钟：有运动任务时每秒走一次（圆点才跟得上时间），没有时回到 30 秒一次
   * （只用来让完成超 24 小时的点从平面消失）。静止任务不依赖这个时钟的细粒度。
   */
  const hasMovingTasks = useMemo(() => tasks.some((task) => hasMotion(task)), [tasks]);
  const now = usePlaneClock(hasMovingTasks);
  const planeTasks = useMemo(
    () => tasks.filter((task) => !isHiddenFromPlane(task, now)),
    [tasks, now],
  );
  /** 未完成、有开始时间且没有截止时间的日程点里还没设置显示时间的：批量「当天显示」只改这些。 */
  const dayShowCandidates = useMemo(
    () =>
      tasks.filter(
        (task) =>
          task.status !== "done" &&
          task.status !== "dropped" &&
          typeof task.startAt === "number" &&
          task.dueAt == null &&
          !hasPlaneWindow(task),
      ),
    [tasks],
  );
  const goals = useAllGoals();
  const courses = useAllCourses();
  const { draggingKind, overQuadrant, isClickSuppressed, setDropHandlers } = useQuadrantDrag();
  const { toast } = useToast();
  const isMobile = useIsMobile();
  const { ready: coordsReady } = useCoordinateMigration();

  const goalRailCollapsed = useUIStore((state) => state.goalRailCollapsed);
  const toggleGoalRail = useUIStore((state) => state.toggleGoalRailCollapsed);
  const setGoalRailDrawerOpen = useUIStore((state) => state.setGoalRailDrawerOpen);

  /**
   * 「当前打开的任务详情 / 精确坐标」放在 UI store 里：
   * 右栏（工作项卡）与平面是两个兄弟组件，两边都要能打开同一个面板。
   */
  const detailId = useUIStore((state) => state.detailTaskId);
  const setDetailId = useUIStore((state) => state.setDetailTaskId);
  const coordId = useUIStore((state) => state.coordTaskId);
  const setCoordId = useUIStore((state) => state.setCoordTaskId);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inline, setInline] = useState<PlanePoint | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [preview, setPreview] = useState<{ taskId: string; posX: number; posY: number } | null>(
    null,
  );
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Task | null>(null);
  const [dayShowConfirmOpen, setDayShowConfirmOpen] = useState(false);
  /** 「在此设置中止点…」对话框：记录点击的任务、坐标与默认到达时间 */
  const [stopDialog, setStopDialog] = useState<{
    taskId: string;
    point: PlanePoint;
    defaultAtMs: number;
  } | null>(null);

  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const goalsByIdRef = useRef<Map<string, Goal>>(new Map());
  const pendingClick = useRef<{ id: string; timer: number } | null>(null);
  const undoTimer = useRef<number | null>(null);
  const undoActionRef = useRef<(() => Promise<void>) | null>(null);
  const redoTimer = useRef<number | null>(null);
  const redoActionRef = useRef<(() => Promise<void>) | null>(null);
  const redoNextRef = useRef<(() => Promise<void>) | null>(null);

  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const goalsById = useMemo(() => new Map(goals.map((goal) => [goal.id, goal])), [goals]);
  const coursesById = useMemo(
    () => new Map(courses.map((course) => [course.id, course])),
    [courses],
  );
  goalsByIdRef.current = goalsById;

  /**
   * 统计（象限计数 / Q2 占比）看的是「此刻的有效位置」：
   * 带速度的点跨过中轴后，角标数字要跟着变，而不是停在锚点所在象限。
   */
  const statsTasks = useMemo(() => applyEffectivePoints(planeTasks, now), [planeTasks, now]);
  const stats = useMemo(() => computeBoardStats(statsTasks, now), [statsTasks, now]);

  const detailTask = detailId ? (tasksById.get(detailId) ?? null) : null;
  const coordTask = coordId ? (tasksById.get(coordId) ?? null) : null;
  const stopTask = stopDialog ? (tasksById.get(stopDialog.taskId) ?? null) : null;

  /**
   * 从系统通知点进来时，URL 上带 `?task=<id>`（提醒的 payload 就是这么拼的）。
   * 这里直接打开该任务详情，并把参数从地址栏抹掉——否则用户关掉面板后刷新会又弹一次。
   */
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const taskId = searchParams.get("task");
    if (!taskId) return;
    setDetailId(taskId);
    const next = new URLSearchParams(searchParams);
    next.delete("task");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  useEffect(
    () => () => {
      if (pendingClick.current) window.clearTimeout(pendingClick.current.timer);
      if (undoTimer.current) window.clearTimeout(undoTimer.current);
      if (redoTimer.current) window.clearTimeout(redoTimer.current);
    },
    [],
  );

  /* 离开首页时把这两个「跨组件打开」的状态收回，避免下次进来凭空弹面板 */
  useEffect(
    () => () => {
      setDetailId(null);
      setCoordId(null);
    },
    [setDetailId, setCoordId],
  );

  const clearPendingClick = useCallback(() => {
    if (pendingClick.current) {
      window.clearTimeout(pendingClick.current.timer);
      pendingClick.current = null;
    }
  }, []);

  const focusTask = useCallback((id: string) => {
    window.setTimeout(() => {
      document
        .querySelector<HTMLElement>(`[data-plane-task="${id}"]`)
        ?.focus({ preventScroll: true });
    }, 80);
  }, []);

  /* ------------------------------- 打开详情 ------------------------------- */

  const openDetailNow = useCallback((id: string) => {
    setDetailId(id);
  }, []);

  /**
   * 单击打开详情，但要让位给双击完成：
   * 第一下先挂起 220ms，若第二下落在同一个圆点上就取消打开（交给 dblclick 切换完成）。
   * 点了另一个圆点则立刻把上一个打开，不会「什么都没发生」。
   */
  const handleOpen = useCallback(
    (task: Task) => {
      if (isClickSuppressed()) return;
      const pending = pendingClick.current;
      if (pending && pending.id === task.id) {
        clearPendingClick();
        return;
      }
      if (pending) {
        clearPendingClick();
        openDetailNow(pending.id);
      }
      const timer = window.setTimeout(() => {
        pendingClick.current = null;
        openDetailNow(task.id);
      }, 220);
      pendingClick.current = { id: task.id, timer };
    },
    [clearPendingClick, isClickSuppressed, openDetailNow],
  );

  const handleToggleDone = useCallback(
    (task: Task) => {
      if (isClickSuppressed()) return;
      clearPendingClick();
      void toggleTaskDone(task);
    },
    [clearPendingClick, isClickSuppressed],
  );

  /* ------------------------------- 撤销条 -------------------------------- */

  const showUndo = useCallback(
    (
      state: Omit<UndoState, "expiresAt">,
      action: () => Promise<void>,
      redo?: () => Promise<void>,
    ) => {
      if (undoTimer.current) window.clearTimeout(undoTimer.current);
      if (redoTimer.current) window.clearTimeout(redoTimer.current);
      redoTimer.current = null;
      redoActionRef.current = null;
      redoNextRef.current = redo ?? null;
      undoActionRef.current = action;
      setUndo({ ...state, expiresAt: Date.now() + 5000 });
      undoTimer.current = window.setTimeout(() => {
        undoTimer.current = null;
        undoActionRef.current = null;
        setUndo(null);
      }, 5000);
    },
    [],
  );

  const handleUndo = useCallback(async () => {
    if (undoTimer.current) {
      window.clearTimeout(undoTimer.current);
      undoTimer.current = null;
    }
    const action = undoActionRef.current;
    undoActionRef.current = null;
    const redo = redoNextRef.current;
    redoNextRef.current = null;
    setUndo(null);
    if (!action) return;
    try {
      await action();
      if (redo) {
        const baseline = await taskDataSignature().catch(() => null);
        redoActionRef.current = async () => {
          if (baseline !== null) {
            const current = await taskDataSignature().catch(() => null);
            if (current !== baseline) {
              throw new StaleRedoError();
            }
          }
          await redo();
        };
        if (redoTimer.current) window.clearTimeout(redoTimer.current);
        redoTimer.current = window.setTimeout(() => {
          redoTimer.current = null;
          redoActionRef.current = null;
        }, 6000);
        toast({ title: "已撤销", description: "按 Ctrl+Y 可重做", tone: "success" });
      } else {
        toast({ title: "已撤销", tone: "success" });
      }
    } catch {
      toast({ title: "撤销失败", description: "请刷新后再试", tone: "danger" });
    }
  }, [toast]);

  const handleRedo = useCallback(async () => {
    if (redoTimer.current) {
      window.clearTimeout(redoTimer.current);
      redoTimer.current = null;
    }
    const action = redoActionRef.current;
    redoActionRef.current = null;
    if (!action) return;
    try {
      await action();
      toast({ title: "已重做", tone: "success" });
    } catch (error) {
      if (error instanceof StaleRedoError) {
        toast({ title: "任务已经变化，无法重做", tone: "danger" });
      } else {
        toast({ title: "重做失败", description: "请刷新后再试", tone: "danger" });
      }
    }
  }, [toast]);

  const dismissUndo = useCallback(() => {
    if (undoTimer.current) window.clearTimeout(undoTimer.current);
    undoTimer.current = null;
    undoActionRef.current = null;
    setUndo(null);
  }, []);

  const rememberMove = useCallback(
    (task: Task, before: MoveSnapshot, message: string) => {
      const after = snapshotBeforeMove(task);
      const patchFromSnapshot = (snapshot: MoveSnapshot): Partial<Task> => {
        const restore: Partial<Task> = {
          posX: snapshot.posX,
          posY: snapshot.posY,
          quadrant: snapshot.quadrant,
        };
        /*
         * 运动点：撤销 / 重做必须把速度、锚点与中止点一起还原。
         * 只还原坐标会把新锚点留在原地、旧速度继续跑，点会从错误的位置出发。
         */
        if (snapshot.velocityAt !== undefined) {
          restore.velocityX = snapshot.velocityX ?? 0;
          restore.velocityY = snapshot.velocityY ?? 0;
          restore.velocityAt = snapshot.velocityAt ?? null;
          restore.velocityStopAt = snapshot.velocityStopAt ?? null;
        }
        return restore;
      };
      showUndo(
        { title: task.title, kind: "move", message },
        async () => {
          const current = tasksRef.current.find((entry) => entry.id === task.id);
          if (!current) return;
          await patchTask(current, patchFromSnapshot(before));
          focusTask(task.id);
        },
        async () => {
          const current = tasksRef.current.find((entry) => entry.id === task.id);
          if (!current) return;
          await patchTask(current, patchFromSnapshot(after));
          focusTask(task.id);
        },
      );
    },
    [focusTask, showUndo],
  );

  /* ------------------------------- 删除 / 撤销 ----------------------------- */

  const deleteWithUndo = useCallback(
    async (task: Task) => {
      showUndo(
        {
          title: task.title,
          kind: "delete",
          message: `已删除「${task.title}」`,
        },
        async () => {
          await restoreTask(task);
          focusTask(task.id);
        },
        async () => {
          await removeTask(task);
        },
      );
      await removeTask(task);
    },
    [focusTask, showUndo],
  );

  /* --------------------------------- 新建 --------------------------------- */

  /* 新建任务的落点避让按有效位置算：别把新点放到运动点「现在」所在的位置上 */
  const allPoints = useMemo(() => statsTasks.map((task) => resolveTaskPoint(task)), [statsTasks]);

  const openInline = useCallback(
    (point?: PlanePoint) => {
      setInline(point ? { x: point.x, y: point.y } : nextFreePlanePosition(allPoints));
    },
    [allPoints],
  );

  const submitInline = useCallback(
    async (title: string) => {
      const composer = inline;
      if (!composer) return;
      const task = await createTask({
        title,
        posX: composer.x,
        posY: composer.y,
        source: "manual",
      });
      setInline(null);
      setSelectedId(task.id);
      focusTask(task.id);
    },
    [focusTask, inline],
  );

  const cancelInline = useCallback(() => setInline(null), []);

  /**
   * 内联新建的「点别处 / 右键别处」取消。
   *
   * 只靠输入框里的 Esc 不够：输入框一失焦、或者用户顺手去点别的任务，输入框就悬在
   * 平面上等人按 Esc，不符合操作习惯。这里统一：
   * - 左键点在输入框外（平面 / 卡片 / 侧栏 / 空白）→ 取消；
   * - 右键点在输入框外 → 取消，同时吃掉这次 contextmenu，不再弹任务/空白菜单；
   * - Esc → 无论焦点在哪都取消（输入框自己的 Esc 处理仍保留）。
   * 右键的 pointerdown 不在这里处理，交给随后的 contextmenu 一起吞掉，避免
   * 先取消后 re-render 把监听卸掉、右键菜单又弹出来。
   */
  useEffect(() => {
    if (!inline) return;
    const insideComposer = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest("[data-plane-composer]"));
    const onPointerDown = (event: PointerEvent) => {
      if (event.button === 2) return;
      if (insideComposer(event.target)) return;
      cancelInline();
    };
    const onContextMenu = (event: MouseEvent) => {
      if (insideComposer(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      cancelInline();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancelInline();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("contextmenu", onContextMenu, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [inline, cancelInline]);

  /* ------------------------------- 右键菜单 ------------------------------- */

  const handleTaskContextMenu = useCallback((task: Task, event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    setMenu({
      x: event.clientX,
      y: event.clientY,
      taskId: task.id,
      // 运动点用此刻的位置；右键菜单里的「新建任务」会落在这里
      point: currentPointOf(task, Date.now()),
      kind: "task",
    });
  }, []);

  const handleLongPress = useCallback((task: Task, x: number, y: number) => {
    setMenu({ x, y, taskId: task.id, point: currentPointOf(task, Date.now()), kind: "task" });
  }, []);

  const handleBlankContextMenu = useCallback(
    (point: PlanePoint, event: ReactMouseEvent<HTMLElement>) => {
      setMenu({
        x: event.clientX,
        y: event.clientY,
        taskId: null,
        point,
        kind: "blank",
      });
    },
    [],
  );

  /**
   * 在预测路线上右键：只打开「运动」菜单（设/取消中止点），不混入任务操作。
   * 同时选中该任务，让它的轨迹与停止标记保持可见。
   */
  const handleMotionContextMenu = useCallback(
    (taskId: string, point: PlanePoint, event: ReactMouseEvent<Element>) => {
      event.preventDefault();
      setSelectedId(taskId);
      setMenu({
        x: event.clientX,
        y: event.clientY,
        taskId,
        point,
        kind: "motion",
      });
    },
    [],
  );

  const handleBlankDoubleClick = useCallback(
    (point: PlanePoint) => {
      openInline(point);
    },
    [openInline],
  );

  const menuItems: MenuEntry[] = useMemo(() => {
    if (!menu) return [];
    const task = menu.taskId ? tasksById.get(menu.taskId) : undefined;
    if (!task) return buildCellContextMenu();
    if (menu.kind === "motion") return buildMotionContextMenu({ task });
    return buildTaskContextMenu({
      task,
      goals,
      quadrant: effectiveQuadrantOf(task, now),
      now,
    });
  }, [menu, tasksById, goals, now]);

  const copyTitle = useCallback(
    async (task: Task) => {
      try {
        await navigator.clipboard.writeText(task.title);
        toast({ title: "已复制标题" });
      } catch {
        if (fallbackCopy(task.title)) toast({ title: "已复制标题" });
        else toast({ title: "复制失败", description: "浏览器不允许访问剪贴板", tone: "danger" });
      }
    },
    [toast],
  );

  const handleMoveTo = useCallback(
    async (task: Task, quadrant: Quadrant) => {
      if (hasMotion(task)) {
        const nowMs = Date.now();
        if (effectiveQuadrantOf(task, nowMs) === quadrant) return;
        const before = snapshotBeforeMove(task);
        const current = effectivePosition(task, nowMs);
        const next = relocateToQuadrant(current.x, current.y, quadrant);
        // 运动点：从「此刻的位置」搬到目标象限，并把锚点重设到现在，速度保留
        const updated = await patchTask(task, reanchorAfterDrag(task, next, nowMs));
        rememberMove(updated, before, `已移到 Q${quadrant} ${QUADRANT_META[quadrant].name}`);
        focusTask(task.id);
        return;
      }
      if (task.quadrant === quadrant) return;
      const before = snapshotBeforeMove(task);
      const updated = await moveTask(task, quadrant);
      rememberMove(updated, before, `已移到 Q${quadrant} ${QUADRANT_META[quadrant].name}`);
      focusTask(task.id);
    },
    [focusTask, rememberMove],
  );

  const handleMenuSelect = useCallback(
    (key: string) => {
      const current = menu;
      const task = current?.taskId ? tasksById.get(current.taskId) : undefined;

      if (key === "new") {
        openInline(current?.point);
        return;
      }
      if (!task) return;

      if (current && current.kind === "motion") {
        if (key === "motion-stop") {
          const nowMs = Date.now();
          const arrival = arrivalMsForPoint(task, current.point, nowMs);
          setSelectedId(task.id);
          setStopDialog({
            taskId: task.id,
            point: current.point,
            defaultAtMs: defaultStopTimeMs(arrival, nowMs),
          });
          return;
        }
        if (key === "motion-release-stop") {
          void patchTask(task, releaseStop(task, Date.now()))
            .then(() => {
              toast({
                title: "已取消中止点",
                description: "点会继续按当前速度移动",
                tone: "success",
              });
            })
            .catch(() => {
              toast({ title: "取消中止点失败", description: "请刷新后再试", tone: "danger" });
            });
          return;
        }
        return;
      }

      if (key === "toggle-done") {
        clearPendingClick();
        void toggleTaskDone(task);
        return;
      }
      if (key === "toggle-plane-hidden") {
        /*
         * 已完成任务手动从平面隐藏 / 恢复：只改 planeHidden 一个字段。
         * 隐藏成功且当前选中的正是它时清掉选中，避免出现「看不见的选中态」。
         * 任务未完成时命令层会自动清掉这个标记；这里只对菜单给出的 done 任务生效。
         */
        const nextHidden = !task.planeHidden;
        void patchTask(task, { planeHidden: nextHidden })
          .then(() => {
            if (nextHidden && selectedId === task.id) setSelectedId(null);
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
        return;
      }
      if (key === "plane-day-show") {
        void patchTask(task, {
          planeShowFrom: null,
          planeShowRule: { anchor: "occurrence", offsetDays: 0 },
          planeHideAt: null,
          planeHideRule: { anchor: "occurrence", offsetDays: 0 },
        })
          .then(() => {
            if (selectedId === task.id) setSelectedId(null);
            toast({
              title: "已设为当天显示",
              description: "开始/截止当天显示，当天结束后隐藏；右栏仍保留",
              tone: "success",
            });
          })
          .catch(() => toast({ title: "设置显示时间失败", tone: "danger" }));
        return;
      }
      if (key === "plane-window-clear") {
        void patchTask(task, {
          planeShowFrom: null,
          planeShowRule: null,
          planeHideAt: null,
          planeHideRule: null,
        })
          .then(() => toast({ title: "已清除显示时间", tone: "success" }))
          .catch(() => toast({ title: "清除显示时间失败", tone: "danger" }));
        return;
      }
      if (key.startsWith("move:")) {
        const quadrant = Number(key.slice(5));
        if (quadrant === 1 || quadrant === 2 || quadrant === 3 || quadrant === 4) {
          void handleMoveTo(task, quadrant);
        }
        return;
      }
      if (key === "coords") {
        setCoordId(task.id);
        return;
      }
      if (key.startsWith("goal:")) {
        const value = key.slice(5);
        if (value === "new") {
          openGoalDialog({
            title: task.title.slice(0, 60),
            onCreated: (goal) => {
              void setTaskGoal(task, goal.id).then(() => {
                toast({ title: "已关联目标", description: goal.title, tone: "success" });
              });
            },
          });
        } else if (value === "clear") {
          void setTaskGoal(task, null);
        } else if (value !== "none") {
          void setTaskGoal(task, value);
        }
        return;
      }
      if (key === "copy") {
        void copyTitle(task);
        return;
      }
      if (key === "delete") {
        if (detailId === task.id) setDetailId(null);
        clearPendingClick();
        void deleteWithUndo(task);
      }
    },
    [
      clearPendingClick,
      copyTitle,
      deleteWithUndo,
      detailId,
      handleMoveTo,
      menu,
      openInline,
      selectedId,
      tasksById,
      toast,
    ],
  );

  /* --------------------------------- 拖拽 --------------------------------- */

  const handleMoveTask = useCallback(
    async (task: Task, point: PlanePoint) => {
      const nowMs = Date.now();
      if (hasMotion(task)) {
        /*
         * 运动点：落点即新锚点（velocityAt = now），速度保留，所以松手后不会跳回旧轨道。
         * 中止点若还在未来则保留；已经过去的作废（reanchorAfterDrag 负责）。
         */
        const current = effectivePosition(task, nowMs);
        if (Math.abs(current.x - point.x) < 0.001 && Math.abs(current.y - point.y) < 0.001) {
          return;
        }
        const before = snapshotBeforeMove(task);
        const updated = await patchTask(task, reanchorAfterDrag(task, point, nowMs));
        rememberMove(updated, before, `已移动「${task.title}」`);
        setSelectedId(task.id);
        return;
      }
      const before = snapshotBeforeMove(task);
      if (Math.abs(before.posX - point.x) < 0.001 && Math.abs(before.posY - point.y) < 0.001) {
        return;
      }
      const updated = await placeTask(task, point.x, point.y);
      rememberMove(updated, before, `已移动「${task.title}」`);
      setSelectedId(task.id);
    },
    [rememberMove],
  );

  /* ------------------------------ 运动矢量 ------------------------------- */

  const handleSetMotion = useCallback(
    async (task: Task, patch: MotionPatch) => {
      try {
        await patchTask(task, patch);
        setSelectedId(task.id);
      } catch {
        toast({ title: "设置运动矢量失败", description: "请刷新后再试", tone: "danger" });
      }
    },
    [toast],
  );

  /** 中止点对话框确认：patch 已由 stopAtPoint 算好（见 StopAtPointDialog） */
  const handleStopConfirm = useCallback(
    async (task: Task, patch: MotionPatch) => {
      await patchTask(task, patch);
      setStopDialog(null);
      setSelectedId(task.id);
      toast({ title: "已设置中止点", description: "到点后会停在点击的位置", tone: "success" });
    },
    [toast],
  );

  const handleDrop = useCallback(
    async (payload: DragPayload, target: DropTarget) => {
      if (payload.kind === "goal") {
        const created = await createTaskFromGoal(payload.goal, {
          quadrant: target.quadrant,
          posX: target.posX,
          posY: target.posY,
        });
        toast({
          title: "已把目标变成任务",
          description: `${payload.goal.title} · Q${target.quadrant}`,
          tone: "success",
        });
        setSelectedId(created.id);
        focusTask(created.id);
      }
    },
    [focusTask, toast],
  );

  useEffect(() => {
    setDropHandlers({ drop: handleDrop });
    return () => setDropHandlers({});
  }, [handleDrop, setDropHandlers]);

  /* --------------------------------- 键盘 --------------------------------- */

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = eventElement(event.target);
      // 弹层里的键盘行为由弹层自己处理（Esc、方向键、输入）
      if (target?.closest("[role='dialog']")) return;

      if (event.key === "Escape") {
        if (menu) {
          setMenu(null);
          return;
        }
        if (inline) setInline(null);
        return;
      }
      // 输入中一律放行：Delete / Ctrl+Z / 方向键都不该被板子劫持
      if (isTyping(event.target)) return;

      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && key === "z" && !event.shiftKey) {
        if (!undoActionRef.current) return;
        event.preventDefault();
        void handleUndo();
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        (key === "y" || (key === "z" && event.shiftKey))
      ) {
        if (!redoActionRef.current) return;
        event.preventDefault();
        void handleRedo();
        return;
      }
      if (event.altKey || event.shiftKey) return;

      const selected = selectedId ? tasksById.get(selectedId) : undefined;

      if ((event.metaKey || event.ctrlKey) && event.key.startsWith("Arrow")) {
        if (!selected) return;
        const direction = event.key.replace("Arrow", "").toLowerCase();
        if (
          direction !== "left" &&
          direction !== "right" &&
          direction !== "up" &&
          direction !== "down"
        ) {
          return;
        }
        event.preventDefault();
        // 运动点用此刻所在象限；否则跨过中轴后方向键会从旧象限起算
        const currentQuadrant = effectiveQuadrantOf(selected, Date.now());
        const next = moveQuadrant(currentQuadrant, direction as MoveDirection);
        if (next !== currentQuadrant) void handleMoveTo(selected, next);
        return;
      }

      if (event.key === "Delete" || event.key === "Backspace") {
        if (!selected) return;
        event.preventDefault();
        void deleteWithUndo(selected);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteWithUndo, handleMoveTo, handleRedo, handleUndo, inline, menu, selectedId, tasksById]);

  const handleFocusCapture = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const id = eventElement(event.target)
      ?.closest("[data-plane-task]")
      ?.getAttribute("data-plane-task");
    if (id) setSelectedId(id);
  }, []);

  /* ------------------------------- 坐标面板 ------------------------------- */

  const handleCoordinateConfirm = useCallback(
    async (task: Task, posX: number, posY: number) => {
      setPreview(null);
      if (hasMotion(task)) {
        /*
         * 运动点设置精确坐标：新坐标成为新锚点（velocityAt = now），
         * 速度保留、锚点重设到现在——否则下一次 tick 会按旧锚点把点拽回去。
         */
        await patchTask(task, reanchorAfterDrag(task, { x: posX, y: posY }, Date.now()));
      } else {
        await setTaskPosition(task, posX, posY);
      }
      setCoordId(null);
      focusTask(task.id);
    },
    [focusTask],
  );

  const openGoalRail = useCallback(() => setGoalRailDrawerOpen(true), [setGoalRailDrawerOpen]);

  const applyDayShowToEvents = useCallback(async () => {
    const candidates = dayShowCandidates;
    if (candidates.length === 0) {
      toast({ title: "没有需要设置的未完成日程", tone: "neutral" });
      return;
    }
    try {
      await Promise.all(
        candidates.map((task) =>
          patchTask(task, {
            planeShowFrom: null,
            planeShowRule: { anchor: "occurrence", offsetDays: 0 },
            planeHideAt: null,
            planeHideRule: { anchor: "occurrence", offsetDays: 0 },
          }),
        ),
      );
      if (selectedId && candidates.some((task) => task.id === selectedId)) setSelectedId(null);
      toast({
        title: `已设置 ${candidates.length} 个日程`,
        description: "开始当天显示，当天结束后隐藏；右栏仍保留",
        tone: "success",
      });
    } catch {
      toast({ title: "设置失败", description: "请刷新后再试", tone: "danger" });
    }
  }, [dayShowCandidates, selectedId, toast]);

  if (loading || !coordsReady) return <BoardSkeleton />;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" onFocusCapture={handleFocusCapture}>
      <BoardStatsBar
        stats={stats}
        onNewTask={() => openInline()}
        onOpenGoalRail={openGoalRail}
        onToggleGoalRail={toggleGoalRail}
        goalRailCollapsed={goalRailCollapsed}
        dayShowCount={dayShowCandidates.length}
        onDayShowEvents={() => setDayShowConfirmOpen(true)}
      />

      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <QuadrantPlane
          tasks={planeTasks}
          now={now}
          goalsById={goalsById}
          coursesById={coursesById}
          stats={stats}
          selectedId={selectedId}
          overQuadrant={overQuadrant}
          goalDragActive={draggingKind === "goal"}
          composer={inline}
          preview={preview}
          onSelect={setSelectedId}
          onOpen={handleOpen}
          onToggleDone={handleToggleDone}
          onContextMenu={handleTaskContextMenu}
          onLongPress={handleLongPress}
          onBlankContextMenu={handleBlankContextMenu}
          onBlankDoubleClick={handleBlankDoubleClick}
          onMoveTask={handleMoveTask}
          onSetMotion={handleSetMotion}
          onMotionContextMenu={handleMotionContextMenu}
          onComposerSubmit={submitInline}
          onComposerCancel={cancelInline}
        />

        {/*
         * 平面底部提示条：右键新建是这条产品的成熟入口，但只藏在右键里等于没有。
         * 这里常驻一条极轻的说明，空态时平面中央还会再说一次（QuadrantPlane）。
         */}
        <p
          data-plane-hint=""
          className="mt-2 flex shrink-0 flex-wrap items-center justify-center gap-x-2.5 gap-y-1 text-center text-micro text-ink-300"
        >
          <span>双击空白 = 新建</span>
          <span aria-hidden="true">·</span>
          <span className="text-ink-500">右键空白 = 在该坐标新建</span>
          <span aria-hidden="true">·</span>
          <span>拖动圆点 = 调整坐标</span>
          {/* 运动矢量是桌面指针交互（Ctrl 拖 / Shift / 右键），窄屏不往提示条里塞 */}
          <span className="hidden sm:contents">
            <span aria-hidden="true">·</span>
            <span className="text-ink-500">Ctrl 拖圆点 = 设运动矢量（M 锁长度 / N 锁方向）</span>
            <span aria-hidden="true">·</span>
            <span>Shift 看全部</span>
            <span aria-hidden="true">·</span>
            <span className="text-ink-500">预测线上右键 = 设中止点</span>
          </span>
        </p>
      </div>

      <ContextMenu
        open={Boolean(menu)}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={menuItems}
        label={menu?.kind === "motion" ? "运动预测" : menu?.taskId ? "任务操作" : "平面操作"}
        onSelect={handleMenuSelect}
        onClose={() => setMenu(null)}
      />

      {coordTask && (
        <CoordinateDialog
          task={coordTask}
          onClose={() => {
            setCoordId(null);
            setPreview(null);
          }}
          onPreview={setPreview}
          onConfirm={(task, posX, posY) => {
            void handleCoordinateConfirm(task, posX, posY);
          }}
        />
      )}

      {stopDialog && stopTask && (
        <StopAtPointDialog
          key={`${stopDialog.taskId}:${stopDialog.defaultAtMs}`}
          task={stopTask}
          point={stopDialog.point}
          defaultAtMs={stopDialog.defaultAtMs}
          onClose={() => setStopDialog(null)}
          onConfirm={handleStopConfirm}
        />
      )}

      <TaskDetailPanel
        task={detailTask}
        goals={goals}
        courses={courses}
        side={isMobile ? "bottom" : "right"}
        now={now}
        effectiveQuadrant={detailTask ? effectiveQuadrantOf(detailTask, now) : null}
        onClose={() => setDetailId(null)}
        onPatch={(task, patch) => {
          void patchTask(task, patch);
        }}
        onToggleDone={(task) => {
          void toggleTaskDone(task);
        }}
        onMoveQuadrant={(task, quadrant) => {
          void handleMoveTo(task, quadrant);
        }}
        onRequestDelete={(task) => setDeleteTarget(task)}
      />

      <UndoBar undo={undo} onUndo={() => void handleUndo()} onDismiss={dismissUndo} />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="删除这条任务？"
        description={
          deleteTarget ? `「${deleteTarget.title}」会从平面上消失，5 秒内可以撤销。` : undefined
        }
        confirmLabel="删除"
        tone="danger"
        onConfirm={() => {
          const target = deleteTarget;
          if (!target) return;
          setDetailId(null);
          void deleteWithUndo(target);
        }}
      />

      <ConfirmDialog
        open={dayShowConfirmOpen}
        onOpenChange={setDayShowConfirmOpen}
        title={`把 ${dayShowCandidates.length} 个日程设为当天显示？`}
        description="未完成日程会改成：当天 00:00 显示，当天结束后隐藏；已有自定义显示时间的日程会跳过。右栏仍保留这些卡。"
        confirmLabel="设为当天显示"
        onConfirm={() => {
          void applyDayShowToEvents();
        }}
      />
    </div>
  );
}

function BoardSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3">
        <div className="h-5 w-24 animate-pulse rounded bg-surface-sunken" />
        <div className="h-3 w-40 animate-pulse rounded bg-surface-sunken" />
      </div>
      <div className="mt-3 h-[560px] animate-pulse rounded-3xl border border-border bg-surface md:h-auto md:flex-1" />
    </div>
  );
}

export default QuadrantBoard;
