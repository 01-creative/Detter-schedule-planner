import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import type { Course, Goal, Quadrant, Task } from "@detter/shared";
import { QUADRANT_META, hasMotion, setMotion, type MotionPatch } from "@detter/shared";
import { cn } from "@detter/ui";
import { formatWhen } from "@/lib/format";
import { courseIdFromTags, resolveTaskColor } from "@/lib/task-color";
import { taskNumber } from "@/lib/task-label";
import { PlaneAxes, PlaneBackdrop, PlaneQuadrantHeaders } from "./PlaneChrome";
import { PlaneTaskMarker } from "./PlaneTaskMarker";
import { InlineComposer } from "./InlineComposer";
import { PlaneMotionLayer } from "./PlaneMotionLayer";
import type { BoardStats } from "./stats";
import type { PlaneLabelLayout } from "./types";
import {
  DEFAULT_PLANE_POSITION,
  clampPlanePoint,
  coordinateReadout,
  layoutPlaneLabels,
  nextFreePlanePosition,
  quadrantFromPosition,
  unitFromPoint,
  type PlanePoint,
} from "./geometry";
import { useMediaQuery } from "./useMediaQuery";
import {
  buildPlaneMotionScene,
  currentPointOf,
  emptyVectorLocks,
  isVectorDragActive,
  motionStatusLine,
  planeDirectionOf,
  resolveVectorDrag,
  toggleVectorLock,
  vectorLockActionForKey,
  type PlaneDirection,
  type VectorLockState,
} from "./motion-view";

/**
 * 一张连续的坐标系平面（不是四个格子）。
 *
 * 数据 → 坐标 → 圆点；象限只是坐标的函数，绘制时按 `quadrantFromPosition` 得到角标区域。
 * 拖动使用自己的指针会话：移动过程中只更新本地坐标（React state + rAF），
 * 松手才调用 onMoveTask 落库；因此中途刷新不会留下半截坐标。
 */
export interface QuadrantPlaneProps {
  tasks: Task[];
  /** 平面时钟：有运动任务时每秒刷新（见 use-plane-clock） */
  now: number;
  goalsById: Map<string, Goal>;
  coursesById: Map<string, Course>;
  stats: BoardStats;
  selectedId: string | null;
  overQuadrant: Quadrant | null;
  goalDragActive: boolean;
  composer: PlanePoint | null;
  preview: { taskId: string; posX: number; posY: number } | null;
  onSelect: (id: string | null) => void;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task) => void;
  onContextMenu: (task: Task, event: ReactMouseEvent<HTMLElement>) => void;
  onLongPress: (task: Task, x: number, y: number) => void;
  onBlankContextMenu: (point: PlanePoint, event: ReactMouseEvent<HTMLElement>) => void;
  onBlankDoubleClick: (point: PlanePoint) => void;
  onMoveTask: (task: Task, point: PlanePoint) => Promise<void>;
  /** 矢量拖拽松手：patch 由 setMotion 算好（锚点 / 速度 / 清中止点） */
  onSetMotion: (task: Task, patch: MotionPatch) => Promise<void>;
  /** 预测路线右键：由板子打开「运动」菜单（设/取消中止点） */
  onMotionContextMenu: (taskId: string, point: PlanePoint, event: ReactMouseEvent<Element>) => void;
  onComposerSubmit: (title: string) => void;
  onComposerCancel: () => void;
}

interface DragVisual {
  taskId: string;
  x: number;
  y: number;
}

interface DragSession {
  task: Task;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  rect: DOMRect;
  active: boolean;
  latest: PlanePoint;
  raf: number;
  longPress: number;
  longPressFired: boolean;
}

/** 矢量拖拽的预览状态（松手后保留到落库完成，避免闪回） */
interface VectorVisual {
  taskId: string;
  origin: PlanePoint;
  pointerPx: { x: number; y: number };
  locks: VectorLockState;
  lastDirection: PlaneDirection | null;
  committing: boolean;
}

interface VectorSession {
  task: Task;
  pointerId: number;
  rect: DOMRect;
  origin: PlanePoint;
  pointerPx: { x: number; y: number };
  locks: VectorLockState;
  lastDirection: PlaneDirection | null;
  raf: number;
  cleanup: (() => void) | null;
}

const MOUSE_THRESHOLD = 3;
const TOUCH_THRESHOLD = 6;
const LONG_PRESS_MS = 460;
const CLICK_SUPPRESS_MS = 380;
const DOT_INSET = 0.012;

/** 悬停卡片的出现延迟：要比双击间隔（~300ms）短，比"扫过"停留的时间长。 */
const HOVER_SHOW_DELAY_MS = 140;

function isInteractive(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        "[data-plane-task], [data-plane-label], [data-plane-hover-card], [data-plane-composer], [data-plane-peek], [role='menu'], input, textarea, button, [data-motion-hit]",
      ),
    )
  );
}

function eventPoint(event: { clientX: number; clientY: number }, rect: DOMRect): PlanePoint {
  return clampPlanePoint(
    unitFromPoint(event.clientX, event.clientY, {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    }),
    DOT_INSET,
  );
}

function roundPoint(point: PlanePoint): PlanePoint {
  return {
    x: Math.round(point.x * 1000) / 1000,
    y: Math.round(point.y * 1000) / 1000,
  };
}

export function QuadrantPlane({
  tasks,
  now,
  goalsById,
  coursesById,
  stats,
  selectedId,
  overQuadrant,
  goalDragActive,
  composer,
  preview,
  onSelect,
  onOpen,
  onToggleDone,
  onContextMenu,
  onLongPress,
  onBlankContextMenu,
  onBlankDoubleClick,
  onMoveTask,
  onSetMotion,
  onMotionContextMenu,
  onComposerSubmit,
  onComposerCancel,
}: QuadrantPlaneProps) {
  /** 任务绑定的课程（标签 `course:<id>`）；平面圆点、悬停卡、右栏共用这一条规则 */
  const courseOf = useCallback(
    (task: Task): Course | null => {
      const id = courseIdFromTags(task.tags);
      return id ? (coursesById.get(id) ?? null) : null;
    },
    [coursesById],
  );

  const phone = useMediaQuery("(max-width: 640px)");
  const planeRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [peekId, setPeekId] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragVisual | null>(null);
  const [vectorVisual, setVectorVisual] = useState<VectorVisual | null>(null);
  /** 按住 Shift：显示所有运动点的矢量与关键节点 */
  const [showAllVectors, setShowAllVectors] = useState(false);
  const hoverTimer = useRef<number | null>(null);
  const hoverShowTimer = useRef<number | null>(null);
  const hoveredRef = useRef<string | null>(null);
  const suppressClickUntil = useRef(0);
  const sessionRef = useRef<DragSession | null>(null);
  const vectorSessionRef = useRef<VectorSession | null>(null);
  const touchTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const lastTouchDoubleRef = useRef(0);

  /* ------------------------------- 尺寸测量 ------------------------------- */

  useLayoutEffect(() => {
    const element = planeRef.current;
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setSize((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(
    () => () => {
      if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
      if (hoverShowTimer.current) window.clearTimeout(hoverShowTimer.current);
      const session = sessionRef.current;
      if (session?.raf) cancelAnimationFrame(session.raf);
      if (session?.longPress) window.clearTimeout(session.longPress);
      const vectorSession = vectorSessionRef.current;
      if (vectorSession) {
        if (vectorSession.raf) cancelAnimationFrame(vectorSession.raf);
        vectorSession.cleanup?.();
        vectorSessionRef.current = null;
      }
    },
    [],
  );

  /**
   * 按住 Shift 查看所有点的矢量。
   *
   * 只监听 Shift 的按下/松开；松开任意键时只要 shiftKey 已为 false 也退出，
   * 避免在别的窗口松开 Shift 导致状态卡住。窗口失焦时一并清理。
   * 不改动任何既有 Shift+点击 行为（平面目前没有，其他组件不受影响）。
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Shift" || event.shiftKey) setShowAllVectors(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Shift" || !event.shiftKey) setShowAllVectors(false);
    };
    const onBlur = () => setShowAllVectors(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  /* ------------------------------- 基础数据 ------------------------------- */

  /**
   * 每个任务此刻在平面上的坐标：
   * 静止点 = resolveTaskPoint（兼容旧坐标），运动点 = effectivePosition(task, now)。
   * 注意这里传入的任务始终是**原始任务**（锚点语义），不能把派生坐标再传给 motion.ts。
   */
  const basePoints = useMemo(() => {
    const map = new Map<string, PlanePoint>();
    for (const task of tasks) map.set(task.id, currentPointOf(task, now));
    return map;
  }, [tasks, now]);

  /**
   * 重合的点自动散开。
   *
   * 批量生成的任务（课表导入的作业、AI 一次性写进来的几条）都会落在同一个默认坐标上，
   * 不散开就会叠成一个点、标签挤成一列——看起来像渲染坏了。
   * 这里用与「新建任务」相同的黄金角螺旋做一次确定性摊开：
   * 只影响显示，不改库；用户把点拖走后，落库的就是真实坐标。
   *
   * 运动点不参与散开：它必须画在有效位置上，否则预测轨迹会和圆点脱节；
   * 静止点则绕着运动点（以及彼此）错开。
   */
  const shownPoints = useMemo(() => {
    const placed: PlanePoint[] = [];
    const map = new Map<string, PlanePoint>();
    const ordered = [...tasks].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    const moving = ordered.filter((task) => hasMotion(task));
    const still = ordered.filter((task) => !hasMotion(task));
    for (const task of moving) {
      const base = basePoints.get(task.id) ?? DEFAULT_PLANE_POSITION;
      map.set(task.id, base);
      placed.push(base);
    }
    for (const task of still) {
      const base = basePoints.get(task.id) ?? DEFAULT_PLANE_POSITION;
      const point = nextFreePlanePosition(placed, base);
      map.set(task.id, point);
      placed.push(point);
    }
    return map;
  }, [basePoints, tasks]);

  const markers = useMemo(
    () =>
      tasks.map((task) => {
        const base = shownPoints.get(task.id) ?? { x: 0.44, y: 0.44 };
        const dragPoint = drag && drag.taskId === task.id ? drag : null;
        const previewPoint =
          preview && preview.taskId === task.id ? { x: preview.posX, y: preview.posY } : null;
        const point = dragPoint
          ? { x: dragPoint.x, y: dragPoint.y }
          : previewPoint
            ? clampPlanePoint(previewPoint, DOT_INSET)
            : base;
        return {
          task,
          point,
          quadrant: quadrantFromPosition(point.x, point.y),
        };
      }),
    [tasks, shownPoints, drag, preview],
  );

  const labels = useMemo(() => {
    if (phone || size.width === 0 || size.height === 0) {
      return new Map<string, PlaneLabelLayout>();
    }
    const layouts = layoutPlaneLabels(
      markers.map((marker) => ({
        id: marker.task.id,
        x: marker.point.x,
        y: marker.point.y,
        title: marker.task.title,
      })),
      { width: size.width, height: size.height },
    );
    return new Map(layouts.map((layout) => [layout.id, layout]));
  }, [markers, phone, size.height, size.width]);

  const hoverCard = useMemo(() => {
    if (!hoveredId || size.width === 0) return null;
    const marker = markers.find((entry) => entry.task.id === hoveredId);
    if (!marker) return null;
    const dotX = marker.point.x * size.width;
    const dotY = marker.point.y * size.height;
    const cardWidth = 236;
    const left =
      dotX + 14 + cardWidth <= size.width - 8 ? dotX + 14 : Math.max(8, dotX - 14 - cardWidth);
    // 卡片可能多一行「运动中」提示，底部预留从 86 放宽到 106
    const top = Math.min(Math.max(8, dotY - 32), Math.max(8, size.height - 106));
    return { left, top };
  }, [hoveredId, markers, size.height, size.width]);

  const peek = useMemo(() => {
    if (!peekId || size.width === 0) return null;
    const marker = markers.find((entry) => entry.task.id === peekId);
    if (!marker) return null;
    const dotX = marker.point.x * size.width;
    const dotY = marker.point.y * size.height;
    const width = 248;
    const motionLine = motionStatusLine(marker.task, now);
    const cardHeight = motionLine ? 140 : 116;
    const left = Math.min(Math.max(10, dotX - 24), Math.max(10, size.width - width - 10));
    // 下半屏优先往上弹，避免盖住 Q3/Q4 的标题和底部轴标签
    const below = dotY + 16;
    const top =
      below + cardHeight > size.height - 10 ? Math.max(10, dotY - cardHeight - 16) : below;
    return { marker, left, top, motionLine };
  }, [markers, now, peekId, size.height, size.width]);

  /* ----------------------------- 运动图层数据 ----------------------------- */

  /**
   * 普通拖动 / 坐标预览期间，这个点的旧轨迹先藏起来：
   * 点已经被拖到别处了，旧轨迹还留在原地会让人以为松手后会弹回去。
   * 矢量拖拽预览由 buildPlaneMotionScene 自己处理（同一任务只画预览）。
   */
  const suppressedMotionIds = useMemo(() => {
    const ids = new Set<string>();
    if (drag) ids.add(drag.taskId);
    if (preview) ids.add(preview.taskId);
    return ids;
  }, [drag, preview]);

  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const motionColorOf = useCallback(
    (taskId: string): string => {
      const task = tasksById.get(taskId);
      if (!task) return "var(--accent)";
      return resolveTaskColor(
        task,
        task.goalId ? (goalsById.get(task.goalId) ?? null) : null,
        courseOf(task),
      );
    },
    [courseOf, goalsById, tasksById],
  );

  const motionScene = useMemo(
    () =>
      buildPlaneMotionScene({
        tasks,
        now,
        size,
        selectedId,
        showAll: showAllVectors && !vectorVisual,
        suppressedTaskIds: suppressedMotionIds,
        vectorPreview: vectorVisual
          ? {
              taskId: vectorVisual.taskId,
              origin: vectorVisual.origin,
              pointerPx: vectorVisual.pointerPx,
              locks: vectorVisual.locks,
              lastDirection: vectorVisual.lastDirection,
            }
          : null,
      }),
    [tasks, now, size, selectedId, showAllVectors, vectorVisual, suppressedMotionIds],
  );

  /* -------------------------------- 悬停 --------------------------------- */

  /**
   * 悬停要「延迟出现、立即消失」：
   * 卡片一出场就占住一块可点击区域，如果它跟着指针瞬间出现，
   * 用户双击空白新建时第二下会落在卡片上（isInteractive 为真），双击就失效了。
   * 已经在悬停状态时切换任务则不打延迟，避免扫过一排圆点时一顿一顿的。
   */
  const handleHover = useCallback((task: Task | null) => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    if (hoverShowTimer.current) {
      window.clearTimeout(hoverShowTimer.current);
      hoverShowTimer.current = null;
    }
    if (task) {
      if (hoveredRef.current) {
        setHoveredId(task.id);
        return;
      }
      hoverShowTimer.current = window.setTimeout(() => {
        hoverShowTimer.current = null;
        setHoveredId(task.id);
      }, HOVER_SHOW_DELAY_MS);
      return;
    }
    // 从圆点移到标签/卡片时会短暂 leave，留 100ms 让指针接上
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null;
      setHoveredId(null);
    }, 100);
  }, []);

  useEffect(() => {
    hoveredRef.current = hoveredId;
  }, [hoveredId]);

  /* -------------------------------- 拖动 --------------------------------- */

  const cleanupSession = useCallback(
    (options: { commit?: boolean; point?: PlanePoint } = {}) => {
      const session = sessionRef.current;
      if (!session) return;
      if (session.raf) cancelAnimationFrame(session.raf);
      if (session.longPress) window.clearTimeout(session.longPress);
      sessionRef.current = null;

      if (options.commit && options.point) {
        const point = roundPoint(options.point);
        // 保持拖动中的视觉位置，等 liveQuery 回来再撤掉，避免闪回旧坐标
        setDrag({ taskId: session.task.id, x: point.x, y: point.y });
        suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;
        void onMoveTask(session.task, point).finally(() => {
          setDrag(null);
        });
      } else {
        setDrag(null);
        if (session.active) suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;
      }
    },
    [onMoveTask],
  );

  /**
   * Ctrl / Cmd + 左键拖动：从圆点拖出速度矢量。
   *
   * 与普通拖动的区别：
   * - 圆点不动，鼠标位置决定「方向 + 大小」（指数 → 线性 → 对数 → 240px 封顶）；
   * - 拖动中按 M 锁长度 / N 锁方向（只持续本次拖动，可同时锁，重复按键忽略）；
   * - 拖动中实时画矢量线、读数、虚线预测轨迹与未来节点（由 motionScene 计算）；
   * - 松手才落库；有效长度 < 2px 视为 Ctrl+点击，取消且不改变原矢量；
   * - Esc / 指针取消 / 窗口失焦都会取消本次拖拽；
   * - 落库完成前保留预览，避免圆点闪回旧轨道。
   * - 预览与落库共用 resolveVectorDrag，保证「所画即所存」。
   */
  const beginVectorDrag = useCallback(
    (task: Task, event: ReactPointerEvent<HTMLElement>, plane: HTMLDivElement) => {
      if (vectorSessionRef.current || sessionRef.current) return;
      const rect = plane.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      // 起点用圆点「显示位置」：静止点可能在重合时被散开过，锚在显示位置才不会一松手就跳
      const origin =
        shownPoints.get(task.id) ?? basePoints.get(task.id) ?? currentPointOf(task, Date.now());
      onSelect(task.id);
      setPeekId(null);
      setHoveredId(null);
      suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;

      const session: VectorSession = {
        task,
        pointerId: event.pointerId,
        rect,
        origin,
        pointerPx: { x: event.clientX - rect.left, y: event.clientY - rect.top },
        locks: emptyVectorLocks(),
        lastDirection: null,
        raf: 0,
        cleanup: null,
      };
      vectorSessionRef.current = session;

      const originPx = { x: origin.x * rect.width, y: origin.y * rect.height };
      const planeSize = { width: rect.width, height: rect.height };
      /** 当前指针的平面方向；指针在原点附近时返回 null（保留上一次有效方向） */
      const rawDirectionOf = (pointerPx: { x: number; y: number }) =>
        planeDirectionOf(pointerPx.x - originPx.x, pointerPx.y - originPx.y, planeSize);
      /** 预览与落库共用的有效矢量（锁 / 封顶 / 方向回退都在纯函数里） */
      const resolveAt = (
        pointerPx: { x: number; y: number },
        locks: VectorLockState,
        lastDirection: PlaneDirection | null,
      ) =>
        resolveVectorDrag({
          originPx,
          pointerPx,
          size: planeSize,
          locks,
          lastDirection,
        });
      /** 把当前指针位置同步到预览（未达 2px 阈值时收起预览） */
      const syncPreview = (committing = false) => {
        const resolved = resolveAt(session.pointerPx, session.locks, session.lastDirection);
        if (committing || isVectorDragActive(resolved.lengthPx)) {
          setVectorVisual({
            taskId: task.id,
            origin,
            pointerPx: session.pointerPx,
            locks: session.locks,
            lastDirection: session.lastDirection,
            committing,
          });
        } else {
          setVectorVisual(null);
        }
      };

      const schedule = (clientX: number, clientY: number) => {
        session.pointerPx = { x: clientX - rect.left, y: clientY - rect.top };
        if (session.raf) return;
        session.raf = requestAnimationFrame(() => {
          session.raf = 0;
          const direction = rawDirectionOf(session.pointerPx);
          if (direction) session.lastDirection = direction;
          syncPreview();
        });
      };

      const cleanupListeners = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("blur", onBlur);
        if (session.cleanup === cleanupListeners) session.cleanup = null;
      };

      const stopSession = () => {
        cleanupListeners();
        if (session.raf) {
          cancelAnimationFrame(session.raf);
          session.raf = 0;
        }
        if (vectorSessionRef.current === session) vectorSessionRef.current = null;
      };

      const onMove = (moveEvent: PointerEvent) => {
        const current = vectorSessionRef.current;
        if (!current || moveEvent.pointerId !== current.pointerId) return;
        if (moveEvent.cancelable) moveEvent.preventDefault();
        schedule(moveEvent.clientX, moveEvent.clientY);
      };

      const onUp = (upEvent: PointerEvent) => {
        const current = vectorSessionRef.current;
        if (!current || upEvent.pointerId !== current.pointerId) return;
        const pointerPx = {
          x: upEvent.clientX - rect.left,
          y: upEvent.clientY - rect.top,
        };
        const direction = rawDirectionOf(pointerPx);
        if (direction) current.lastDirection = direction;
        // 松手这一刻也走同一个纯函数：预览、锁定、封顶与落库值完全一致
        const resolved = resolveAt(pointerPx, current.locks, current.lastDirection);
        stopSession();
        suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;
        if (!isVectorDragActive(resolved.lengthPx) || !(resolved.speed > 0)) {
          setVectorVisual(null);
          return;
        }
        // 先保留预览（线 + 轨迹 + 节点），等 liveQuery 回来再由任务自己的轨迹接管
        setVectorVisual({
          taskId: task.id,
          origin,
          pointerPx,
          locks: current.locks,
          lastDirection: current.lastDirection,
          committing: true,
        });
        const releaseNow = Date.now();
        /*
         * 静止点：锚点用它的显示位置（可能被散开过），保证圆点不跳；
         * 运动点：setMotion 会按此刻有效位置重锚，新速度从当前位置出发。
         */
        const anchorTask: Task = hasMotion(task)
          ? task
          : {
              ...task,
              posX: origin.x,
              posY: origin.y,
              velocityX: 0,
              velocityY: 0,
              velocityAt: null,
              velocityStopAt: null,
            };
        const patch = setMotion(
          anchorTask,
          { velocityX: resolved.velocityX, velocityY: resolved.velocityY },
          releaseNow,
        );
        void onSetMotion(task, patch).finally(() => {
          setVectorVisual((currentVisual) =>
            currentVisual && currentVisual.taskId === task.id && currentVisual.committing
              ? null
              : currentVisual,
          );
        });
      };

      const onCancel = (cancelEvent: PointerEvent) => {
        const current = vectorSessionRef.current;
        if (!current || cancelEvent.pointerId !== current.pointerId) return;
        stopSession();
        setVectorVisual(null);
        suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;
      };

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape") {
          keyEvent.preventDefault();
          stopSession();
          setVectorVisual(null);
          suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;
          return;
        }
        // M / N 锁长度 / 方向（只持续本次拖动；event.repeat 忽略，大小写都认）
        const action = vectorLockActionForKey(keyEvent.key, keyEvent.repeat);
        if (!action) return;
        const current = vectorSessionRef.current;
        if (!current) return;
        keyEvent.preventDefault();
        const direction = rawDirectionOf(current.pointerPx);
        if (direction) current.lastDirection = direction;
        const rawDistancePx = Math.hypot(
          current.pointerPx.x - originPx.x,
          current.pointerPx.y - originPx.y,
        );
        current.locks = toggleVectorLock(current.locks, action, {
          rawDistancePx,
          rawDirection: direction,
          lastDirection: current.lastDirection,
        });
        syncPreview();
      };

      const onBlur = () => {
        if (!vectorSessionRef.current) return;
        stopSession();
        setVectorVisual(null);
        suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;
      };

      session.cleanup = cleanupListeners;
      window.addEventListener("pointermove", onMove, { passive: false });
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("blur", onBlur);
    },
    [basePoints, onSelect, onSetMotion, shownPoints],
  );

  const beginDrag = useCallback(
    (task: Task, event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const plane = planeRef.current;
      if (!plane || sessionRef.current || vectorSessionRef.current) return;
      if ((event.ctrlKey || event.metaKey) && event.pointerType !== "touch") {
        // Ctrl / Cmd + 左键 = 拖速度矢量；拦掉浏览器文本选择 / 原生拖拽手势
        event.preventDefault();
        event.stopPropagation();
        beginVectorDrag(task, event, plane);
        return;
      }
      const rect = plane.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      onSelect(task.id);
      setPeekId(null);
      setHoveredId(null);

      const start = clampPlanePoint(
        shownPoints.get(task.id) ?? currentPointOf(task, Date.now()),
        DOT_INSET,
      );
      const session: DragSession = {
        task,
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        startX: event.clientX,
        startY: event.clientY,
        rect,
        active: false,
        latest: start,
        raf: 0,
        longPress: 0,
        longPressFired: false,
      };
      sessionRef.current = session;

      const schedule = (point: PlanePoint) => {
        session.latest = point;
        if (session.raf) return;
        session.raf = requestAnimationFrame(() => {
          session.raf = 0;
          setDrag({ taskId: task.id, x: session.latest.x, y: session.latest.y });
        });
      };

      const cleanupListeners = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown);
      };

      const onMove = (moveEvent: PointerEvent) => {
        const current = sessionRef.current;
        if (!current || moveEvent.pointerId !== current.pointerId) return;
        const distance = Math.hypot(
          moveEvent.clientX - current.startX,
          moveEvent.clientY - current.startY,
        );
        if (!current.active) {
          if (distance <= (current.pointerType === "touch" ? TOUCH_THRESHOLD : MOUSE_THRESHOLD)) {
            return;
          }
          current.active = true;
          if (current.longPress) {
            window.clearTimeout(current.longPress);
            current.longPress = 0;
          }
        }
        if (moveEvent.cancelable) moveEvent.preventDefault();
        schedule(eventPoint(moveEvent, current.rect));
      };

      const onUp = (upEvent: PointerEvent) => {
        const current = sessionRef.current;
        if (!current || upEvent.pointerId !== current.pointerId) return;
        cleanupListeners();
        if (current.active) {
          cleanupSession({ commit: true, point: eventPoint(upEvent, current.rect) });
          return;
        }
        const longPressed = current.longPressFired;
        cleanupSession();
        if (longPressed) {
          // 在松手时才真正弹菜单：长按期间菜单若已经出现在手指下方，
          // 抬手产生的 click 会直接点到第一个菜单项（例如「新建任务」）。
          onLongPress(task, upEvent.clientX, upEvent.clientY);
        }
      };

      const onCancel = (cancelEvent: PointerEvent) => {
        const current = sessionRef.current;
        if (!current || cancelEvent.pointerId !== current.pointerId) return;
        cleanupListeners();
        cleanupSession();
      };

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== "Escape") return;
        keyEvent.preventDefault();
        cleanupListeners();
        cleanupSession();
      };

      if (event.pointerType === "touch") {
        session.longPress = window.setTimeout(() => {
          const current = sessionRef.current;
          if (!current || current.active) return;
          current.longPressFired = true;
          // 先压掉抬手后那一下 click；真正的菜单在 pointerup 时打开
          suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS + LONG_PRESS_MS;
        }, LONG_PRESS_MS);
      }

      window.addEventListener("pointermove", onMove, { passive: false });
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown);
    },
    [beginVectorDrag, cleanupSession, onLongPress, onSelect, shownPoints],
  );

  /* ------------------------------ 空白交互 ------------------------------- */

  const pointFromMouse = useCallback((event: ReactMouseEvent<HTMLElement>): PlanePoint | null => {
    const plane = planeRef.current;
    if (!plane) return null;
    const rect = plane.getBoundingClientRect();
    return eventPoint(event, rect);
  }, []);

  /**
   * 右键命中预测路线（透明 hit path）：把点击处换算成平面坐标（0..1，不内缩——
   * 路线可能贴边），交给板子打开「运动」菜单。
   */
  const handleMotionHitContextMenu = useCallback(
    (taskId: string, event: ReactMouseEvent<SVGPathElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const plane = planeRef.current;
      if (!plane) return;
      const rect = plane.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const point = unitFromPoint(event.clientX, event.clientY, {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      });
      onMotionContextMenu(taskId, point, event);
    },
    [onMotionContextMenu],
  );

  const handlePlanePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (isInteractive(event.target)) return;
      if (peekId) setPeekId(null);
      if (hoveredId) setHoveredId(null);
      onSelect(null);
    },
    [hoveredId, onSelect, peekId],
  );

  const handlePlaneContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (isInteractive(event.target)) return;
      event.preventDefault();
      const point = pointFromMouse(event);
      if (point) onBlankContextMenu(point, event);
    },
    [onBlankContextMenu, pointFromMouse],
  );

  const handlePlaneDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (isInteractive(event.target)) return;
      event.preventDefault();
      if (Date.now() - lastTouchDoubleRef.current < 500) return;
      const point = pointFromMouse(event);
      if (point) onBlankDoubleClick(point);
    },
    [onBlankDoubleClick, pointFromMouse],
  );

  const handlePlanePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType !== "touch") return;
      if (Date.now() < suppressClickUntil.current) return;
      if (isInteractive(event.target)) return;
      const plane = planeRef.current;
      if (!plane) return;
      const point = eventPoint(event, plane.getBoundingClientRect());
      const now = Date.now();
      const previous = touchTapRef.current;
      if (
        previous &&
        now - previous.at < 320 &&
        Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 28
      ) {
        touchTapRef.current = null;
        lastTouchDoubleRef.current = now;
        onBlankDoubleClick(point);
        return;
      }
      touchTapRef.current = { at: now, x: event.clientX, y: event.clientY };
    },
    [onBlankDoubleClick],
  );

  const handleMarkerClick = useCallback(
    (task: Task) => {
      if (Date.now() < suppressClickUntil.current) return;
      if (phone) {
        setPeekId((current) => (current === task.id ? null : task.id));
        return;
      }
      onOpen(task);
    },
    [onOpen, phone],
  );

  const handleFollowUp = useCallback(
    (task: Task) => {
      setPeekId(null);
      onOpen(task);
    },
    [onOpen],
  );

  /* -------------------------------- 渲染 --------------------------------- */

  const dragMarker = drag ? markers.find((marker) => marker.task.id === drag.taskId) : null;
  const showEmpty = tasks.length === 0 && !composer;

  return (
    <div
      ref={planeRef}
      data-plane=""
      data-goal-drag={goalDragActive ? "true" : undefined}
      className={cn("plane-frame h-[560px] w-full select-none md:h-auto md:flex-1")}
      onPointerDown={handlePlanePointerDown}
      onPointerUp={handlePlanePointerUp}
      onContextMenu={handlePlaneContextMenu}
      onDoubleClick={handlePlaneDoubleClick}
      role="group"
      aria-label="四象限平面：横轴紧急度，纵轴重要度"
    >
      <PlaneBackdrop overQuadrant={overQuadrant} />
      <PlaneAxes />
      <PlaneQuadrantHeaders counts={stats.quadrants} />

      {showEmpty && (
        <p className="plane-empty-copy">
          双击平面任意位置，写下第一件事
          <br />
          <span className="text-ink-500">右键空白 = 在该坐标新建</span>
          <br />
          横轴越靠右越紧急，纵轴越靠上越重要
        </p>
      )}

      {/* 引线画在标签下面：只有标签被错开时才出现 */}
      <svg className="plane-leader" aria-hidden="true">
        {[...labels.values()].map((layout) => {
          if (Math.abs(layout.leader.y2 - layout.leader.y1) <= 2.5) return null;
          const offset = layout.side === "right" ? 5 : -5;
          return (
            <line
              key={layout.id}
              x1={layout.leader.x1 + offset}
              y1={layout.leader.y1}
              x2={layout.leader.x2}
              y2={layout.leader.y2}
            />
          );
        })}
      </svg>

      <PlaneMotionLayer
        scene={motionScene}
        size={size}
        colorOf={motionColorOf}
        onHitContextMenu={handleMotionHitContextMenu}
      />

      {markers.map(({ task, point, quadrant }) => (
        <PlaneTaskMarker
          key={task.id}
          task={task}
          goal={task.goalId ? (goalsById.get(task.goalId) ?? null) : null}
          course={courseOf(task)}
          point={point}
          quadrant={quadrant}
          selected={selectedId === task.id}
          dragging={drag?.taskId === task.id || vectorVisual?.taskId === task.id}
          phone={phone}
          label={labels.get(task.id) ?? null}
          hovered={hoveredId === task.id}
          hoverCard={hoveredId === task.id ? hoverCard : null}
          onClick={handleMarkerClick}
          onDoubleClickDone={onToggleDone}
          onContextMenu={onContextMenu}
          onPointerDown={beginDrag}
          onHover={handleHover}
        />
      ))}

      {composer && size.width > 0 && (
        <div
          data-plane-composer=""
          className="absolute z-[55] w-[248px]"
          style={{
            left: Math.min(
              Math.max(8, composer.x * size.width - 18),
              Math.max(8, size.width - 256),
            ),
            top: Math.min(
              Math.max(8, composer.y * size.height - 24),
              Math.max(8, size.height - 108),
            ),
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <InlineComposer
            label="在平面新建任务"
            placeholder="写下要做的事，Enter 保存"
            onSubmit={onComposerSubmit}
            onCancel={onComposerCancel}
          />
        </div>
      )}

      {dragMarker && drag && (
        <span
          className="plane-readout"
          style={
            phone
              ? { left: "50%", bottom: 18, top: "auto", transform: "translateX(-50%)" }
              : {
                  left: `${drag.x * 100}%`,
                  top: `${drag.y * 100}%`,
                  transform: `translate(-50%, ${drag.y < 0.08 ? "16px" : "calc(-100% - 15px)"})`,
                }
          }
          role="status"
          aria-live="polite"
        >
          {coordinateReadout(drag.x, drag.y)}
        </span>
      )}

      {vectorVisual && motionScene.vector && !vectorVisual.committing && (
        <div
          className="plane-vector-readout"
          data-vector-readout=""
          data-vector-task={motionScene.vector.taskId}
          data-vector-speed={motionScene.vector.speed.toFixed(4)}
          data-vector-scale={motionScene.vector.scale}
          data-vector-distance={Math.round(motionScene.vector.rawDistancePx)}
          data-vector-length={Math.round(motionScene.vector.lengthPx)}
          data-vector-length-locked={motionScene.vector.lengthLocked ? "true" : "false"}
          data-vector-direction-locked={motionScene.vector.directionLocked ? "true" : "false"}
          style={{
            left: motionScene.vector.readout.left,
            top: motionScene.vector.readout.top,
            width: motionScene.vector.readout.width,
          }}
          role="status"
          aria-live="polite"
        >
          <span className="plane-vector-readout-main">{motionScene.vector.speedText}</span>
          <span className="plane-vector-scale-badge" data-vector-scale-badge="">
            {motionScene.vector.scaleText}
          </span>
          {motionScene.vector.lengthLocked && (
            <span className="plane-vector-lock-badge" data-vector-lock-badge="length">
              长度已锁定 (M)
            </span>
          )}
          {motionScene.vector.directionLocked && (
            <span className="plane-vector-lock-badge" data-vector-lock-badge="direction">
              方向已锁定 (N)
            </span>
          )}
          {motionScene.vector.lockHint && (
            <span className="plane-vector-lock-hint" data-vector-lock-hint="">
              {motionScene.vector.lockHint}
            </span>
          )}
        </div>
      )}

      {showAllVectors && !vectorVisual && (
        <div className="plane-vector-hint" data-vector-hint="" role="status">
          已显示全部矢量（松开 Shift 退出）
        </div>
      )}

      {peek && phone && (
        <div
          className="plane-peek"
          data-plane-peek=""
          role="dialog"
          aria-label={`${peek.marker.task.title} 摘要`}
          style={{ left: peek.left, top: peek.top }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <span
            aria-hidden="true"
            className="plane-hover-card-bar"
            style={{
              backgroundColor: resolveTaskColor(
                peek.marker.task,
                peek.marker.task.goalId ? (goalsById.get(peek.marker.task.goalId) ?? null) : null,
              ),
            }}
          />
          <p className="plane-peek-title">
            {taskNumber(peek.marker.task)} {peek.marker.task.title}
          </p>
          <p className="plane-peek-meta">
            {formatWhen(peek.marker.task)} · Q{peek.marker.quadrant}{" "}
            {QUADRANT_META[peek.marker.quadrant].short}
          </p>
          {peek.motionLine && (
            <p className="plane-peek-motion" data-peek-motion="">
              {peek.motionLine}
            </p>
          )}
          <button
            type="button"
            onClick={() => handleFollowUp(peek.marker.task)}
            className="mt-2 inline-flex h-8 items-center rounded-md bg-accent-soft px-3 text-caption font-strong text-accent"
          >
            查看详情
          </button>
        </div>
      )}
    </div>
  );
}

export default QuadrantPlane;
