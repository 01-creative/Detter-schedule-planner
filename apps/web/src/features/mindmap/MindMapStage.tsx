import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronLeft, CornerDownRight, MousePointerClick, Undo2, X } from "lucide-react";
import type { Goal, MindMap, MindNode, Task } from "@detter/shared";
import { cn, useToast } from "@detter/ui";
import { db } from "@/db";
import { hasVisibleOverlay } from "@/lib/overlay";
import {
  cameraCenter,
  cameraFromCenter,
  clampZoom,
  fitCamera,
  gridStep,
  isPointVisible,
  panBy,
  worldToScreen,
  zoomAtPoint,
  zoomStep,
  type Camera,
  type ViewportSize,
} from "./camera";
import { cullLayout, edgePath, layoutMindMap, type LayoutNode, type MindLayout } from "./layout";
import {
  findNodeAt,
  midpoint,
  movedBeyondThreshold,
  pinchCamera,
  toLocalPoint,
  toScreenRect,
  wheelZoomFactor,
  worldDelta,
  distanceBetween,
  type PinchStart,
  type Point,
  type ScreenRect,
} from "./interaction";
import {
  GRID_SIZE,
  dragGroupIds,
  mergeSelection,
  nodesInRect,
  normalizeRect,
  planDragMoves,
  planTidyMoves,
  snapDragDelta,
  toggleSelected,
  translateNodes,
  type DragMode,
  type PlannedMove,
  type SelectionRect,
} from "./drag-plan";
import {
  alignChildrenToParent,
  createNode,
  DEFAULT_ROOT_TEXT,
  deleteNodes,
  deleteSubtree,
  NEW_NODE_TEXT,
  patchNode,
  renameNode,
  setLinkedTaskDone,
  setNodeCollapsed,
  setNodeColor,
  convertNodeToTask,
  moveNodes,
  restoreNodes,
  resolveGoalId,
  saveViewport,
  type NodeMove,
} from "./mindmap-actions";
import { canReparent, nextSortIndex, subtreeIds } from "./tree";
import { horizontalTargetId } from "./navigation";
import { planNewNodePlacement } from "./placement";
import { CanvasControls } from "./CanvasControls";
import { MindEdges } from "./MindEdges";
import { MindNodeCard, type EditIntent } from "./MindNodeCard";
import { MindToolbar } from "./MindToolbar";
import { NodeDetailsDialog } from "./NodeDetailsDialog";
import { NodeToolbar, TOOLBAR_HEIGHT, TOOLBAR_WIDTH } from "./NodeToolbar";
import { useSnapToGrid } from "./useMindmapSettings";

/** 导图节点数据指纹：重做前确认撤销后没有新的编辑/新建节点。 */
async function mindmapNodesSignature(mapId: string): Promise<string> {
  const rows = await db.mindNodes.where("mapId").equals(mapId).toArray();
  return rows
    .filter((node) => !node.deletedAt)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((node) =>
      JSON.stringify([
        node.id,
        node.updatedAt,
        node.parentId,
        node.text,
        node.x,
        node.y,
        node.pinned,
        node.locked,
        node.offsetX,
        node.offsetY,
        node.side,
        node.notes,
        node.estimateMin,
      ]),
    )
    .join("|");
}

/**
 * 把「侧翻」从只改锚点扩展到整棵子树。
 *
 * 页面上的 side 是向下继承的：只改锚点的 side，子节点虽然理论上继承，但它们还带着
 * 旧侧的软偏移（以及迁移前的 pinned 绝对坐标），画面会断线或只翻一级。这里用
 * 「锚点最终落点」反推锚点偏移，再让所有后代继承新侧、统一使用同一偏移；子树内的
 * 手动偏移会被这次翻侧重整（翻侧本来就是要整支换边）。locked 节点及其子树保持不动。
 */
function expandSideFlips(
  layout: MindLayout,
  moves: readonly NodeMove[],
  sideOverrides: ReadonlyMap<string, 1 | -1>,
): NodeMove[] {
  const moveById = new Map<string, NodeMove>(moves.map((move) => [move.id, move]));

  for (const [anchorId, side] of sideOverrides) {
    const anchorMove = moveById.get(anchorId);
    const anchorLayout = layout.byId.get(anchorId);
    if (!anchorMove || !anchorLayout) continue;
    if (anchorLayout.locked) {
      moveById.set(anchorId, { ...anchorMove, side });
      continue;
    }

    const subtree = subtreeIds(layout.tree, anchorId);
    const subtreeSet = new Set(subtree);
    const skipped = new Set<string>();
    const skipSubtree = (startId: string): void => {
      const stack = [startId];
      while (stack.length > 0) {
        const currentId = stack.pop() as string;
        if (skipped.has(currentId)) continue;
        skipped.add(currentId);
        for (const childId of layout.tree.childrenOf.get(currentId) ?? []) {
          stack.push(childId);
        }
      }
    };
    for (const id of subtree) {
      if (layout.tree.byId.get(id)?.locked) skipSubtree(id);
    }

    // 先应用这次拖动里的结构变化（重挂 / sortIndex / side），再清掉子树后代的显式 side。
    const structural = new Map(moves.map((move) => [move.id, move]));
    const modified = layout.nodes.map((layoutNode) => {
      const move = structural.get(layoutNode.id);
      let node = layoutNode.node;
      if (move) {
        node = {
          ...node,
          ...(move.side !== undefined ? { side: move.side } : {}),
          ...(move.parentId !== undefined ? { parentId: move.parentId } : {}),
          ...(move.sortIndex !== undefined ? { sortIndex: move.sortIndex } : {}),
        };
      }
      if (!subtreeSet.has(layoutNode.id) || skipped.has(layoutNode.id)) return node;
      if (layoutNode.id === anchorId) return { ...node, side };
      return { ...node, side: null };
    });
    const flipLayout = layoutMindMap(modified, { structuralOnly: true });
    const anchorBase = flipLayout.byId.get(anchorId);
    if (!anchorBase) continue;
    const offsetX = anchorMove.x - anchorBase.baseX;
    const offsetY = anchorMove.y - anchorBase.baseY;
    moveById.set(anchorId, { ...anchorMove, side });

    for (const id of subtree) {
      if (id === anchorId || skipped.has(id)) continue;
      const node = layout.tree.byId.get(id);
      const baseNode = flipLayout.byId.get(id);
      if (!node || !baseNode || node.locked) continue;
      moveById.set(id, {
        id,
        x: baseNode.baseX + offsetX,
        y: baseNode.baseY + offsetY,
        pinned: false,
        side: null,
      });
    }
  }

  return [...moveById.values()];
}

/**
 * 画布层。
 *
 * 交互全部在这里收口，节点卡片只负责「长什么样」：
 *
 * | 操作 | 语义 |
 * | ---- | ---- |
 * | 左键拖节点 | 只动这个节点；子节点原地不动；只写软偏移，不固定；跨过父节点中轴时整支递归换边 |
 * | Shift + 拖节点 | 整棵子树一起平移，相对位置不变（与「以前拖没拖过」无关） |
 * | 左键拖背景 | 框选；Shift 加选；点空白取消选择 |
 * | 拖已多选的任一节点 | 整组（各选中节点的子树并集）一起平移 |
 * | 左键拖空白 | 平移画布 |
 * | Shift + 左键拖空白 | 框选，选中多个节点后一起拖动 |
 * | 右键拖背景 | 兼容保留（Edge 的鼠标手势会抢走，见 beginButtonPan 注释） |
 * | 空格 + 拖 / 双指 / 滚轮 | 平移 / 缩放（沿用旧行为） |
 *
 * 拖动期间只改 DOM 的 `style.transform`（不触发 React 渲染），松手才落库；
 * 落库统一走命令 `mindmap.move-nodes`（一次拖动 = 一个事务）。
 */

export interface MindMapStageProps {
  map: MindMap;
  nodes: readonly MindNode[];
  goals: readonly Goal[];
  tasks: readonly Task[];
  /** 节点是否已经从本地库读回来了：没读回来之前不要定相机，否则会按「空图」居中 */
  nodesReady?: boolean;
  /** 新建的节点 id；用来在导图刚建好时把根节点带进编辑态 */
  autoEditId?: string | null;
  className?: string;
}

/**
 * 拖动期间要跟着动的连线。
 *
 * 节点拖拽刻意不进 state（直接改 transform，避免每次 pointermove 都重排整棵树），
 * 代价是 SVG 里的连线还停在旧位置。这里把「与可能移动的节点相邻的边」缓存下来，
 * 在同一个 rAF 里用 edgePath 重算 d，松手后由 React 用新布局覆盖回去。
 */
interface DragEdge {
  el: SVGPathElement | null;
  fromId: string;
  toId: string;
  /** 原始 d，用于取消拖动时复原 */
  path: string;
}

interface DragSession {
  id: string;
  pointerId: number;
  startClient: Point;
  /** 锚点节点的布局坐标 */
  origin: Point;
  /** 最近一次生效的位移（已含格点吸附） */
  delta: Point;
  moved: boolean;
  targetId: string | null;
  /** 不能作为落点目标的 id（自己和自己的子树） */
  exclude: Set<string>;
  /** group = 多选平移；self = 只动自己；subtree = Shift 整棵子树 */
  mode: DragMode;
  /** 多选拖动时「整组」的成员来源 */
  selection: string[];
  /** 本次拖动是否吸附格点（按下时快照，中途不随开关变化） */
  snap: boolean;
  /** 按下时按着 Shift（子树语义；没拖动时则是一次加选/取消） */
  shift: boolean;
  /** 按下时这个节点已经在选择集里 */
  wasSelected: boolean;
  edges: DragEdge[];
  /** 已经被临时摆到新位置的节点，用于模式切换/取消时复原 */
  painted: Set<string>;
}

interface PanSession {
  pointerId: number;
  startClient: Point;
  startCamera: Camera;
  moved: boolean;
}

interface MarqueeSession {
  pointerId: number;
  startLocal: Point;
  additive: boolean;
  moved: boolean;
}

interface PinchSessionState extends PinchStart {
  pointers: Map<number, Point>;
}

interface UndoState {
  snapshots: MindNode[];
  text: string;
}

interface TidyUndoState {
  snapshots: PlannedMove[];
  /** 整理后的落点：撤销后按 Ctrl+Y 重做时重新应用 */
  moves: PlannedMove[];
  expiresAt: number;
}

const DEFAULT_CAMERA: Camera = { x: 0, y: 0, zoom: 1 };
const CULL_MARGIN = 400;
const VIEWPORT_PADDING = 72;
/** 「撤销整理」的存在时长：与 quadrant/UndoBar 的 5 秒一致 */
const TIDY_UNDO_MS = 5_000;

function hasSavedViewport(map: MindMap): boolean {
  return map.viewportX !== 0 || map.viewportY !== 0 || map.viewportZoom !== 1;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, a, [role='menuitem'], [role='menu'], [role='dialog']"));
}

export function MindMapStage({
  map,
  nodes,
  goals,
  tasks,
  nodesReady = true,
  autoEditId = null,
  className,
}: MindMapStageProps) {
  const { toast } = useToast();
  const navigate = useNavigate();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const dragRef = useRef<DragSession | null>(null);
  const panRef = useRef<PanSession | null>(null);
  const marqueeRef = useRef<MarqueeSession | null>(null);
  const pinchRef = useRef<PinchSessionState | null>(null);
  const pointersRef = useRef(new Map<number, Point>());
  const cameraRef = useRef<Camera>(DEFAULT_CAMERA);
  const viewportRef = useRef<ViewportSize>({ width: 0, height: 0 });
  const mapRef = useRef(map);
  mapRef.current = map;
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tidyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const redoRunRef = useRef<(() => Promise<void>) | null>(null);
  const redoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 右键拖动结束后要吃掉紧随其后的 contextmenu（拖动平移不该弹菜单） */
  const suppressMenuRef = useRef(false);

  const [camera, setCamera] = useState<Camera>(DEFAULT_CAMERA);
  const [viewport, setViewport] = useState<ViewportSize>({ width: 0, height: 0 });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(autoEditId);
  const [draggingIds, setDraggingIds] = useState<string[]>([]);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [marquee, setMarquee] = useState<SelectionRect | null>(null);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [tidyUndo, setTidyUndo] = useState<TidyUndoState | null>(null);
  const [converting, setConverting] = useState(false);
  const [detailsNodeId, setDetailsNodeId] = useState<string | null>(null);
  const [snapToGrid, setSnapToGrid] = useSnapToGrid();

  const selectedIdsRef = useRef<string[]>(selectedIds);
  selectedIdsRef.current = selectedIds;
  const snapRef = useRef(snapToGrid);
  snapRef.current = snapToGrid;

  cameraRef.current = camera;
  viewportRef.current = viewport;

  /* ------------------------------------------------------------------ */
  /*                              结构与派生                              */
  /* ------------------------------------------------------------------ */

  const layout = useMemo(() => layoutMindMap(nodes), [nodes]);
  const culled = useMemo(
    () => cullLayout(layout, camera, viewport, CULL_MARGIN),
    [layout, camera, viewport],
  );
  // 签名不变就复用同一份数组：平移时不让连线层无谓重渲染
  // （依赖故意只写 signature：数组本身每次裁剪都是新引用，但那不是内容变化）
  const edges = useMemo(() => culled.edges, [culled.signature]);

  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const goalById = useMemo(() => new Map(goals.map((goal) => [goal.id, goal])), [goals]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const draggingSet = useMemo(() => new Set(draggingIds), [draggingIds]);
  const selectedNode = selectedIds.length === 1 ? (layout.byId.get(selectedIds[0]!) ?? null) : null;
  const selectedId = selectedNode?.id ?? null;

  /* 节点被删掉/折叠掉后，选择集里不能留下幽灵 */
  useEffect(() => {
    setSelectedIds((current) => {
      const next = current.filter((id) => layout.byId.has(id));
      return next.length === current.length ? current : next;
    });
  }, [layout]);

  /* ------------------------------------------------------------------ */
  /*                                相机                                 */
  /* ------------------------------------------------------------------ */

  const appliedViewportRef = useRef<string | null>(null);
  const userMovedCameraRef = useRef(false);
  const saveViewportNow = useCallback((next: Camera) => {
    const target = mapRef.current;
    const size = viewportRef.current;
    if (size.width === 0 || size.height === 0) return;
    // 存「世界中心 + 缩放」而不是像素偏移：换设备/换窗口宽度后仍能回到同一处
    const center = cameraCenter(next, size);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void saveViewport(target, {
        x: Math.round(center.x),
        y: Math.round(center.y),
        zoom: next.zoom,
      });
    }, 600);
  }, []);

  const setCameraAndPersist = useCallback(
    (next: Camera) => {
      userMovedCameraRef.current = true;
      cameraRef.current = next;
      setCamera(next);
      saveViewportNow(next);
    },
    [saveViewportNow],
  );

  /**
   * 相机初始化。
   *
   * 为什么不是「每张图只初始化一次」：同步会把同一张图的多条变更依次写进来
   * （先建图、后改视口），如果第一次写入时就锁死相机，第二次更新永远不生效，
   * 表现是「在另一台设备上明明缩放到了 144%，打开还是 100%」。
   * 所以改成：**用户还没动过相机之前**，视口每变一次就重新套用一次；
   * 用户一旦平移/缩放，就彻底交还给他，后续同步不再抢相机。
   */
  useEffect(() => {
    if (!nodesReady) return;
    if (viewport.width === 0 || viewport.height === 0) return;
    if (userMovedCameraRef.current) return;
    const signature = `${map.id}|${map.viewportX}|${map.viewportY}|${map.viewportZoom}`;
    if (appliedViewportRef.current === signature) return;
    appliedViewportRef.current = signature;

    // 上次的视口原样恢复：视口存的是**世界中心 + 缩放**，与窗口尺寸无关，
    // 换到更窄的窗口时根节点依然在屏幕中央（只是两侧分支会被裁掉，拖一下就能看到）。
    // 只有「从来没有保存过视口」的图才适应画布。
    const next = hasSavedViewport(map)
      ? cameraFromCenter(
          { x: map.viewportX, y: map.viewportY },
          clampZoom(map.viewportZoom),
          viewport,
        )
      : fitCamera(layout.bounds, viewport, VIEWPORT_PADDING);
    cameraRef.current = next;
    setCamera(next);
  }, [map.id, map.viewportX, map.viewportY, map.viewportZoom, viewport, layout.bounds, nodesReady]);

  /** 编辑中的节点不在视野里就把它带进来（新建孙节点时最常见） */
  useEffect(() => {
    if (!editingId || viewport.width === 0) return;
    const target = layout.byId.get(editingId);
    if (!target) return;
    const centerX = target.x + target.width / 2;
    const centerY = target.y + target.height / 2;
    const current = cameraRef.current;
    if (isPointVisible(current, viewport, centerX, centerY, 64)) return;
    setCameraAndPersist(cameraFromCenter({ x: centerX, y: centerY }, current.zoom, viewport));
  }, [editingId, layout, viewport, setCameraAndPersist]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => {
      setViewport({ width: element.clientWidth, height: element.clientHeight });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      if (tidyTimerRef.current) clearTimeout(tidyTimerRef.current);
      if (redoTimerRef.current) clearTimeout(redoTimerRef.current);
    };
  }, []);

  /* 刚建好的图：根节点直接进编辑态（由 shell 传 autoEditId） */
  const autoEditRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoEditId || autoEditRef.current === autoEditId) return;
    if (!layout.byId.has(autoEditId)) return;
    autoEditRef.current = autoEditId;
    setSelectedIds([autoEditId]);
    setEditingId(autoEditId);
  }, [autoEditId, layout]);

  /* ------------------------------------------------------------------ */
  /*                              工具函数                                */
  /* ------------------------------------------------------------------ */

  const registerCard = useCallback((id: string, element: HTMLElement | null) => {
    if (element) cardRefs.current.set(id, element);
    else cardRefs.current.delete(id);
  }, []);

  const zoomIn = useCallback(() => {
    if (viewport.width === 0) return;
    setCameraAndPersist(zoomStep(cameraRef.current, 1, viewport));
  }, [setCameraAndPersist, viewport]);

  const zoomOut = useCallback(() => {
    if (viewport.width === 0) return;
    setCameraAndPersist(zoomStep(cameraRef.current, -1, viewport));
  }, [setCameraAndPersist, viewport]);

  const fitToCanvas = useCallback(() => {
    if (viewport.width === 0) return;
    setCameraAndPersist(fitCamera(layout.bounds, viewport, VIEWPORT_PADDING));
  }, [layout.bounds, setCameraAndPersist, viewport]);

  /* 滚轮缩放必须用非 passive 原生监听：React 的 onWheel 在根节点上是 passive 的，
     preventDefault 会失效，表现为「滚轮同时缩放并滚动整页」。 */
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const point = toLocalPoint(rect, event.clientX, event.clientY);
      const current = cameraRef.current;
      if (event.altKey) {
        // Alt + 滚轮：平移（给习惯「滚轮滚页面」的人留一个出口）
        setCameraAndPersist(panBy(current, -event.deltaX, -event.deltaY));
        return;
      }
      setCameraAndPersist(
        zoomAtPoint(current, current.zoom * wheelZoomFactor(event.deltaY), point.x, point.y),
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [setCameraAndPersist]);

  /* ------------------------------------------------------------------ */
  /*                                拖动                                 */
  /* ------------------------------------------------------------------ */

  const screenRects = useCallback((): ScreenRect[] => {
    return culled.nodes.map((node) => toScreenRect(node.id, node, cameraRef.current));
  }, [culled.nodes]);

  const placeCard = useCallback((id: string, position: Point) => {
    const element = cardRefs.current.get(id);
    if (!element) return;
    element.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`;
  }, []);

  const restoreCard = useCallback(
    (id: string) => {
      const node = layout.byId.get(id);
      if (node) placeCard(id, { x: node.x, y: node.y });
    },
    [layout, placeCard],
  );

  /**
   * 拖动时同步连线：把「端点里至少有一个正在移动」的边按临时位置重算。
   * positions 传 null 表示复原成布局算出来的原始路径（取消拖动 / 拖到非法目标）。
   */
  const syncDragEdges = useCallback(
    (drag: DragSession, positions: Map<string, Point> | null) => {
      if (drag.edges.length === 0) return;
      for (const edge of drag.edges) {
        if (!edge.el) continue;
        if (!positions) {
          edge.el.setAttribute("d", edge.path);
          continue;
        }
        const from = layout.byId.get(edge.fromId);
        const to = layout.byId.get(edge.toId);
        if (!from || !to) continue;
        const fromPosition = positions.get(edge.fromId);
        const toPosition = positions.get(edge.toId);
        edge.el.setAttribute(
          "d",
          edgePath(
            fromPosition ? { ...from, x: fromPosition.x, y: fromPosition.y } : from,
            toPosition ? { ...to, x: toPosition.x, y: toPosition.y } : to,
          ),
        );
      }
    },
    [layout],
  );

  const finishDrag = useCallback(
    (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || (event.type !== "pointercancel" && event.pointerId !== drag.pointerId)) return;
      dragRef.current = null;
      setDraggingIds([]);
      setDropTargetId(null);

      if (!drag.moved) {
        /* 只是点了一下：Shift 点在「已选中」的节点上 = 把它从选择集里去掉 */
        if (drag.shift && drag.wasSelected) {
          setSelectedIds((current) => toggleSelected(current, drag.id));
        }
        return;
      }

      if (event.type === "pointercancel") {
        // 手势被系统打断：只回位，不落库
        for (const id of drag.painted) restoreCard(id);
        syncDragEdges(drag, null);
        return;
      }

      const node = layout.tree.byId.get(drag.id);
      if (!node) return;

      const targetId = drag.mode === "self" ? drag.targetId : null;

      if (targetId) {
        const check = canReparent(layout.tree, drag.id, targetId);
        if (check.ok) {
          const target = layout.tree.byId.get(targetId);
          const sortIndex = nextSortIndex(layout.tree, targetId);
          const targetNode = layout.byId.get(targetId);
          const currentLayoutNode = layout.byId.get(drag.id);
          const finalX = Math.round(node.x + drag.delta.x);
          const finalY = Math.round(node.y + drag.delta.y);
          const targetCenterX = targetNode
            ? targetNode.x + targetNode.width / 2
            : finalX + (layout.byId.get(drag.id)?.width ?? 0) / 2;
          const side: 1 | -1 =
            finalX + (layout.byId.get(drag.id)?.width ?? 0) / 2 < targetCenterX ? -1 : 1;

          // 整棵子树跟着被拖的节点走，避免重挂后子节点留在原地/乱飞
          const moves: NodeMove[] = [];
          const delta = { x: finalX - node.x, y: finalY - node.y };
          for (const id of subtreeIds(layout.tree, drag.id)) {
            const current = layout.byId.get(id);
            if (!current) continue;
            moves.push({
              id,
              x: Math.round(current.x + delta.x),
              y: Math.round(current.y + delta.y),
              pinned: current.locked,
              ...(id === drag.id ? { parentId: targetId, sortIndex, side } : {}),
            });
          }

          // 目标如果收起了，先展开，否则「挂上去了但看不见」
          const expand = target?.collapsed
            ? patchNode(target, { collapsed: false })
            : Promise.resolve();
          const finalMoves =
            currentLayoutNode && side !== currentLayoutNode.side
              ? expandSideFlips(layout, moves, new Map([[drag.id, side]]))
              : moves;
          void expand
            .then(() => moveNodes(mapRef.current.id, finalMoves))
            .then(() => {
              toast({
                title: "已挂到新节点下",
                description: target?.text ? `父节点：${target.text}` : undefined,
                tone: "success",
              });
            })
            .catch(() => toast({ title: "重挂失败，请重试", tone: "danger" }));
          return;
        }
        if (check.reason !== "same-parent") {
          // 拖进自己的子树 / 自己：不改结构，回到原位
          for (const id of drag.painted) restoreCard(id);
          syncDragEdges(drag, null);
          return;
        }
      }

      /* 落空 / 拖回原父节点 / 子树或多选：把这一批落点写进命令 */
      const moves = planDragMoves({
        tree: layout.tree,
        layout,
        anchorId: drag.id,
        delta: drag.delta,
        mode: drag.mode,
        selection: drag.selection,
        // 位移在拖动过程中已经吸附过了，这里再吸附一次没有意义
        snap: false,
      });
      if (moves.length === 0) return;

      const moveById = new Map(moves.map((move) => [move.id, move]));
      // 拖动跨过父节点的中轴 → 翻转这一支的左右侧，子节点自动跟着换边
      const sideOverrides = new Map<string, 1 | -1>();
      const withSide = moves.map((move) => {
        const current = layout.byId.get(move.id);
        if (!current?.parentId || moveById.has(current.parentId)) return move;
        const parent = layout.byId.get(current.parentId);
        if (!parent) return move;
        const parentMove = moveById.get(parent.id);
        const parentCenterX = parentMove
          ? parentMove.x + parent.width / 2
          : parent.x + parent.width / 2;
        const finalCenterX = move.x + current.width / 2;
        if (Math.abs(finalCenterX - parentCenterX) < 1) return move;
        const desired: 1 | -1 = finalCenterX < parentCenterX ? -1 : 1;
        if (desired === current.side) return move;
        sideOverrides.set(move.id, desired);
        return { ...move, side: desired };
      });
      const finalMoves = expandSideFlips(layout, withSide, sideOverrides);
      void moveNodes(mapRef.current.id, finalMoves).catch(() =>
        toast({ title: "保存位置失败，请重试", tone: "danger" }),
      );
    },
    [layout, restoreCard, syncDragEdges, toast],
  );

  const beginNodeDrag = useCallback(
    (layoutNode: LayoutNode, event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      event.stopPropagation();

      /* 选择集：Shift = 加选（点一下就是加选，拖起来就是整棵子树）；否则收敛到这一个 */
      const additive = event.shiftKey;
      const before = selectedIdsRef.current;
      const wasSelected = before.includes(layoutNode.id);
      /* 多选平移：按在「已被多选中的节点」上（且没按 Shift）→ 整组一起动，选择集保持不变 */
      const groupDrag = !additive && wasSelected && before.length > 1;
      let selection = before;
      if (additive) {
        if (!wasSelected) {
          selection = toggleSelected(before, layoutNode.id);
          setSelectedIds(selection);
        }
      } else if (!groupDrag) {
        selection = [layoutNode.id];
        setSelectedIds(selection);
      }

      // 空格按住时，拖节点也当成平移（与 Figma 的手感一致）
      if (spaceHeld) {
        const container = containerRef.current;
        if (!container) return;
        const local = toLocalPoint(container.getBoundingClientRect(), event.clientX, event.clientY);
        panRef.current = {
          pointerId: event.pointerId,
          startClient: local,
          startCamera: cameraRef.current,
          moved: false,
        };
        pinchRef.current = null;
        return;
      }
      if (editingId === layoutNode.id) return;

      /* 多选平移：拖的节点本来就在多选集里、且没按 Shift */
      const mode: DragMode = groupDrag ? "group" : additive ? "subtree" : "self";

      /* 先把「可能移动的节点」相关的边缓存下来：拖动过程中只更新它们，不整树重排 */
      const candidateIds = new Set<string>(subtreeIds(layout.tree, layoutNode.id));
      for (const id of selection) {
        for (const member of subtreeIds(layout.tree, id)) candidateIds.add(member);
      }
      const edgeLayer =
        containerRef.current?.querySelector('[data-testid="mindmap-edges"]') ?? null;
      const dragEdges: DragEdge[] = layout.edges
        .filter((edge) => candidateIds.has(edge.fromId) || candidateIds.has(edge.toId))
        .map((edge) => ({
          el: edgeLayer?.querySelector<SVGPathElement>(`[data-edge-id="${edge.id}"]`) ?? null,
          fromId: edge.fromId,
          toId: edge.toId,
          path: edge.path,
        }));

      const drag: DragSession = {
        id: layoutNode.id,
        pointerId: event.pointerId,
        startClient: { x: event.clientX, y: event.clientY },
        origin: { x: layoutNode.x, y: layoutNode.y },
        delta: { x: 0, y: 0 },
        moved: false,
        targetId: null,
        exclude: new Set(subtreeIds(layout.tree, layoutNode.id)),
        mode,
        selection: groupDrag ? selection : [],
        snap: snapRef.current,
        shift: additive,
        wasSelected,
        edges: dragEdges,
        painted: new Set<string>(),
      };
      dragRef.current = drag;

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== drag.pointerId) return;
        const dx = moveEvent.clientX - drag.startClient.x;
        const dy = moveEvent.clientY - drag.startClient.y;
        if (!drag.moved) {
          if (
            !movedBeyondThreshold(drag.startClient, { x: moveEvent.clientX, y: moveEvent.clientY })
          )
            return;
          drag.moved = true;
          setDraggingIds(
            drag.mode === "self"
              ? [drag.id]
              : dragGroupIds(layout.tree, drag.id, drag.mode, drag.selection),
          );
        }

        /* 多选拖动是「整组」语义，不随 Shift 中途切换；单节点拖动可以按住/松开 Shift 实时切换 */
        if (drag.mode !== "group") {
          drag.mode = moveEvent.shiftKey ? "subtree" : "self";
        }
        const world = worldDelta(dx, dy, cameraRef.current);
        const effective = snapDragDelta(drag.origin, world, drag.snap);
        drag.delta = effective;

        const group = dragGroupIds(layout.tree, drag.id, drag.mode, drag.selection);
        const groupSet = new Set(group);
        // 模式切换后，不再属于这一组的节点要回位（否则会停在上一帧的位置）
        for (const id of drag.painted) {
          if (!groupSet.has(id)) {
            restoreCard(id);
            drag.painted.delete(id);
          }
        }
        const positions = translateNodes(layout, group, effective);
        for (const [id, position] of positions) {
          placeCard(id, position);
          drag.painted.add(id);
        }
        syncDragEdges(drag, positions);

        const container = containerRef.current;
        if (!container) return;
        const local = toLocalPoint(
          container.getBoundingClientRect(),
          moveEvent.clientX,
          moveEvent.clientY,
        );
        // 改父级只对「拖单个节点」有意义：整棵子树/多选拖动不重挂结构
        const target = drag.mode === "self" ? findNodeAt(screenRects(), local, drag.exclude) : null;
        if (target !== drag.targetId) {
          drag.targetId = target;
          setDropTargetId(target);
        }
      };
      const onEnd = (endEvent: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        finishDrag(endEvent);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [editingId, finishDrag, layout, placeCard, restoreCard, screenRects, spaceHeld, syncDragEdges],
  );

  /* ------------------------------------------------------------------ */
  /*                         画布指针（框选 / 平移）                      */
  /* ------------------------------------------------------------------ */

  /**
   * 左键拖背景 = 框选。
   *
   * 用 window 监听而不是容器监听：从画布边缘拖出去时也要继续画框、正常结束，
   * 否则会留下一个「永远在框选」的悬空状态。
   */
  const beginMarquee = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const start = toLocalPoint(rect, event.clientX, event.clientY);
      const session: MarqueeSession = {
        pointerId: event.pointerId,
        startLocal: start,
        additive: event.shiftKey,
        moved: false,
      };
      marqueeRef.current = session;
      let latest: SelectionRect | null = null;

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== session.pointerId) return;
        const local = toLocalPoint(rect, moveEvent.clientX, moveEvent.clientY);
        if (!session.moved) {
          if (!movedBeyondThreshold(session.startLocal, local)) return;
          session.moved = true;
        }
        latest = normalizeRect(session.startLocal, local);
        setMarquee(latest);
      };
      const onEnd = (endEvent: PointerEvent) => {
        if (endEvent.type !== "pointercancel" && endEvent.pointerId !== session.pointerId) return;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        marqueeRef.current = null;
        setMarquee(null);
        if (!session.moved || !latest) {
          // 点了一下空白：取消选择（Shift 时保留，方便继续加选）
          if (!session.additive) setSelectedIds([]);
          return;
        }
        const hits = nodesInRect(screenRects(), latest);
        setSelectedIds(session.additive ? mergeSelection(selectedIdsRef.current, hits) : hits);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [screenRects],
  );

  /**
   * 平移画布。左键拖空白、中键拖、右键拖（未开浏览器手势时）都走这里。
   *
   * 关于右键：Edge 的「鼠标手势」把右键拖动抢成了前进/后退，那个手势在浏览器层
   * 处理，网页里 preventDefault 拦不住。所以主入口是**左键拖空白**，右键只是兼容；
   * 若真的收到了右键事件，仍然会从按下就封锁 contextmenu，避免菜单在中途弹出。
   *
   * 封锁 contextmenu 不能等「拖完再拦」：它的派发时机各平台不同（多数在 pointerup
   * 之后，Windows 触控板/部分 Linux 会在按下时就派发）。所以：
   *   1) `event.preventDefault()` 阻止默认动作（文字选择、原生拖拽、滚动）；
   *   2) 捕获阶段挂 contextmenu 监听，整个拖动期间直接拒绝；
   *   3) 拖过 → 监听器再留 400ms（覆盖「松手后才派发」的平台）；
   *   4) 没拖（只是点一下）→ 立刻撤掉，原生菜单照常出现。
   */
  const beginButtonPan = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const container = containerRef.current;
      if (!container) return;
      // 按下就阻止默认行为：否则触控板/系统可能把它解释成手势或文字选择
      event.preventDefault();
      event.stopPropagation();

      /** 左键点一下空白 = 取消选择（拖动则不改选择） */
      const isLeftClickOnly = event.button === 0;

      const rect = container.getBoundingClientRect();
      const start = toLocalPoint(rect, event.clientX, event.clientY);
      const session: PanSession = {
        pointerId: event.pointerId,
        startClient: start,
        startCamera: cameraRef.current,
        moved: false,
      };
      panRef.current = session;
      suppressMenuRef.current = true;

      /** 捕获阶段拦截 contextmenu：不管它在按下、拖动中还是松手后派发 */
      const blockMenu = (menuEvent: Event) => {
        menuEvent.preventDefault();
        menuEvent.stopPropagation();
      };
      window.addEventListener("contextmenu", blockMenu, true);

      const release = () => {
        /*
         * 拖动过：监听器先留着，400ms 后再撤。
         *
         * 不能立刻撤：`contextmenu` 往往在 pointerup 之后才派发，而且如果起手点
         * 落在节点卡片上，卡片自己的 onContextMenu 会 stopPropagation，容器上
         * 的 React 处理器根本收不到——只有这个捕获监听能在那一刻拦住它。
         * 没拖动（只是点一下）：立刻撤掉，系统菜单照常出现。
         */
        if (session.moved) {
          window.setTimeout(() => {
            window.removeEventListener("contextmenu", blockMenu, true);
            suppressMenuRef.current = false;
          }, 400);
        } else {
          window.removeEventListener("contextmenu", blockMenu, true);
          suppressMenuRef.current = false;
        }
      };

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== session.pointerId) return;
        const local = toLocalPoint(rect, moveEvent.clientX, moveEvent.clientY);
        if (!session.moved) {
          if (!movedBeyondThreshold(session.startClient, local)) return;
          session.moved = true;
        }
        const next = panBy(
          session.startCamera,
          local.x - session.startClient.x,
          local.y - session.startClient.y,
        );
        cameraRef.current = next;
        setCamera(next);
      };
      const onEnd = (endEvent: PointerEvent) => {
        if (endEvent.type !== "pointercancel" && endEvent.pointerId !== session.pointerId) return;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        if (panRef.current === session) panRef.current = null;
        release();
        if (session.moved) {
          saveViewportNow(cameraRef.current);
        } else if (isLeftClickOnly) {
          // 左键点一下空白：取消选择（与大多数画布工具一致）
          setSelectedIds([]);
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [saveViewportNow],
  );

  /**
   * 右键拖动在**整个画布**上生效，包括从节点卡片上起手。
   *
   * 为什么挂在捕获阶段：节点卡片自己的 pointerdown 会 stopPropagation，
   * 冒泡阶段收不到；若只认空白处，用户在节点上按住右键拖动就没有反应
   * （有的平台还会顺手弹出原生菜单，看起来就是"触发了手势"）。
   */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onPointerDownCapture = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerType !== "mouse") return;
      /*
       * 中键 + 右键都用来平移。
       *
       * 为什么必须有中键：Edge 的「鼠标手势」把「按住右键拖动」直接绑成了前进/后退，
       * 那个手势在浏览器层处理，网页里 preventDefault 拦不住（实测：事件根本到不了
       * 页面）。所以中键成为最可靠的一档；右键保留给关掉手势的人。
       */
      if (nativeEvent.button !== 1 && nativeEvent.button !== 2) return;
      beginButtonPan(nativeEvent as unknown as ReactPointerEvent<HTMLDivElement>);
    };
    container.addEventListener("pointerdown", onPointerDownCapture, true);

    /* 中键默认是「自动滚动」，要单独吃掉 auxclick，否则拖完会冒出滚动光圈 */
    const onAuxClick = (auxEvent: MouseEvent) => {
      if (auxEvent.button === 1) auxEvent.preventDefault();
    };
    container.addEventListener("auxclick", onAuxClick, true);

    return () => {
      container.removeEventListener("pointerdown", onPointerDownCapture, true);
      container.removeEventListener("auxclick", onAuxClick, true);
    };
  }, [beginButtonPan]);

  const handleContainerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // 只有点在空白处才走这里（节点卡片与浮层都会 stopPropagation）
      if (event.target !== event.currentTarget) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const container = containerRef.current;
      if (!container) return;
      const local = toLocalPoint(container.getBoundingClientRect(), event.clientX, event.clientY);

      pointersRef.current.set(event.pointerId, local);

      if (pointersRef.current.size >= 2) {
        // 双指：取消单指平移，进入缩放
        panRef.current = null;
        const points = [...pointersRef.current.values()];
        const first = points[0]!;
        const second = points[1]!;
        pinchRef.current = {
          camera: cameraRef.current,
          mid: midpoint(first, second),
          distance: distanceBetween(first, second),
          pointers: new Map(pointersRef.current),
        };
        return;
      }

      /*
       * 左键拖空白 = 平移画布（与大多数读图工具一致）；Shift + 左键拖 = 框选。
       *
       * 为什么改成这样：Edge 的「鼠标手势」把右键拖动抢成了前进/后退，
       * 而那个手势在浏览器层处理，网页里拦不住。左键是最不会和浏览器冲突的一档；
       * 框选退到 Shift 上，代价小、也不用记第二个鼠标键。
       */
      if (event.shiftKey) {
        beginMarquee(event);
        return;
      }
      beginButtonPan(event);
    },
    [beginMarquee, beginButtonPan],
  );

  const handleContainerPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container) return;
    const local = toLocalPoint(container.getBoundingClientRect(), event.clientX, event.clientY);
    if (pointersRef.current.has(event.pointerId)) pointersRef.current.set(event.pointerId, local);

    const pinch = pinchRef.current;
    if (pinch && pointersRef.current.size >= 2) {
      const points = [...pointersRef.current.values()];
      const first = points[0]!;
      const second = points[1]!;
      const result = pinchCamera(pinch, midpoint(first, second), distanceBetween(first, second));
      cameraRef.current = result.camera;
      setCamera(result.camera);
    }
  }, []);

  const handleContainerPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      pointersRef.current.delete(event.pointerId);
      if (pointersRef.current.size < 2) pinchRef.current = null;
      if (panRef.current?.pointerId === event.pointerId) panRef.current = null;
      // 平移/缩放结束后统一落库一次（拖动过程中不写）
      if (!dragRef.current && !marqueeRef.current) saveViewportNow(cameraRef.current);
    },
    [saveViewportNow],
  );

  const handleContainerPointerCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    pinchRef.current = null;
    if (panRef.current?.pointerId === event.pointerId) panRef.current = null;
  }, []);

  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    // 只有「右键拖动平移」结束后的那一次菜单要被吃掉；右键单击照旧弹原生菜单
    if (!suppressMenuRef.current) return;
    suppressMenuRef.current = false;
    event.preventDefault();
  }, []);

  /* ------------------------------------------------------------------ */
  /*                              整理 / 撤销                             */
  /* ------------------------------------------------------------------ */

  const clearTidyUndo = useCallback(() => {
    setTidyUndo(null);
    if (tidyTimerRef.current) {
      clearTimeout(tidyTimerRef.current);
      tidyTimerRef.current = null;
    }
  }, []);

  const clearRedo = useCallback(() => {
    if (redoTimerRef.current) {
      clearTimeout(redoTimerRef.current);
      redoTimerRef.current = null;
    }
    redoRunRef.current = null;
  }, []);

  const scheduleRedo = useCallback((run: () => Promise<void>) => {
    if (redoTimerRef.current) clearTimeout(redoTimerRef.current);
    redoRunRef.current = run;
    redoTimerRef.current = setTimeout(() => {
      redoTimerRef.current = null;
      redoRunRef.current = null;
    }, 6000);
  }, []);

  /**
   * 一键整理：把每个节点吸附到离它最近的格点。
   *
   * 不重排、不重算布局（用户：「就近调整 …不要出现对齐后差别特别巨大的情况」），
   * 位移上限是一个格点（24px）。软节点只更新偏移，硬固定节点更新绝对坐标；
   * 撤销时把 locked / 坐标一起写回去。
   */
  const tidyLayout = useCallback(() => {
    if (layout.nodes.length === 0) return;
    const moves = planTidyMoves(layout, { grid: GRID_SIZE });
    if (moves.length === 0) {
      toast({ title: "已经很整齐了", tone: "neutral" });
      return;
    }
    // 新操作覆盖旧撤销：避免 Ctrl+Z 去撤销更早的删除
    setUndo(null);
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    clearRedo();
    const snapshots: PlannedMove[] = moves.map((move) => {
      const node = layout.byId.get(move.id)!;
      return { id: move.id, x: Math.round(node.x), y: Math.round(node.y), pinned: node.locked };
    });
    void moveNodes(mapRef.current.id, moves)
      .then(() => {
        setTidyUndo({ snapshots, moves, expiresAt: Date.now() + TIDY_UNDO_MS });
        if (tidyTimerRef.current) clearTimeout(tidyTimerRef.current);
        tidyTimerRef.current = setTimeout(() => {
          tidyTimerRef.current = null;
          setTidyUndo(null);
        }, TIDY_UNDO_MS);
      })
      .catch(() => toast({ title: "整理失败，请重试", tone: "danger" }));
  }, [clearRedo, layout, toast]);

  const undoTidy = useCallback(() => {
    const current = tidyUndo;
    if (!current) return;
    clearTidyUndo();
    void moveNodes(mapRef.current.id, current.snapshots)
      .then(async () => {
        const baseline = await mindmapNodesSignature(mapRef.current.id).catch(() => null);
        scheduleRedo(async () => {
          if (baseline !== null) {
            const now = await mindmapNodesSignature(mapRef.current.id).catch(() => null);
            if (now !== baseline) {
              toast({ title: "节点已经变化，无法重做", tone: "danger" });
              return;
            }
          }
          await moveNodes(mapRef.current.id, current.moves).then(() => {
            toast({ title: "已重做整理", tone: "neutral" });
          });
        });
        toast({ title: "已撤销整理", description: "按 Ctrl+Y 可重做", tone: "neutral" });
      })
      .catch(() => toast({ title: "撤销失败，请重试", tone: "danger" }));
  }, [clearTidyUndo, scheduleRedo, tidyUndo, toast]);

  /* ------------------------------------------------------------------ */
  /*                              节点动作                                */
  /* ------------------------------------------------------------------ */

  const startEditing = useCallback((layoutNode: LayoutNode) => {
    if (dragRef.current) return;
    setSelectedIds([layoutNode.id]);
    setEditingId(layoutNode.id);
  }, []);

  const toggleLock = useCallback(
    (layoutNode: LayoutNode) => {
      const node = layoutNode.node;
      if (node.locked) {
        void patchNode(node, {
          locked: false,
          pinned: false,
          offsetX: Math.round(layoutNode.x - layoutNode.baseX),
          offsetY: Math.round(layoutNode.y - layoutNode.baseY),
        }).then(() => toast({ title: "已取消固定，节点会重新跟随自动布局", tone: "neutral" }));
      } else {
        void patchNode(node, {
          locked: true,
          pinned: true,
          x: Math.round(layoutNode.x),
          y: Math.round(layoutNode.y),
        }).then(() => toast({ title: "已固定位置（不参与自动布局）", tone: "neutral" }));
      }
    },
    [toast],
  );

  const addChildTo = useCallback(
    (parent: LayoutNode) => {
      const plan = planNewNodePlacement({
        mode: "child",
        layout,
        reference: parent,
      });
      const expand = parent.node.collapsed
        ? patchNode(parent.node, { collapsed: false })
        : Promise.resolve();
      void expand
        .then(() =>
          createNode({
            mapId: mapRef.current.id,
            parentId: parent.id,
            text: NEW_NODE_TEXT,
            sortIndex: plan.sortIndex,
            side: plan.side,
          }),
        )
        .then((node) => {
          setSelectedIds([node.id]);
          setEditingId(node.id);
          void alignChildrenToParent(mapRef.current.id, parent.id);
        });
    },
    [layout],
  );

  const handleEditEnd = useCallback(
    (layoutNode: LayoutNode, text: string | null, intent: EditIntent) => {
      setEditingId(null);
      if (intent === "cancel") return;
      if (text !== null && text !== layoutNode.node.text) {
        void renameNode(layoutNode.node, text);
      }
      if (intent === "child") {
        addChildTo(layoutNode);
      }
    },
    [addChildTo],
  );

  const createChildOf = useCallback(
    (parentId: string) => {
      const parent = layout.byId.get(parentId);
      if (!parent) return;
      addChildTo(parent);
    },
    [addChildTo, layout.byId],
  );

  /** 极端情况：节点被删光后重新起一棵树 */
  const createRootNode = useCallback(() => {
    void createNode({
      mapId: mapRef.current.id,
      parentId: null,
      text: DEFAULT_ROOT_TEXT,
      sortIndex: 0,
    }).then((node) => {
      setSelectedIds([node.id]);
      setEditingId(node.id);
    });
  }, []);

  const createSiblingOf = useCallback(
    (layoutNode: LayoutNode) => {
      const parentId = layoutNode.parentId;
      // 根节点没有兄弟：Enter 在根上等于「加一个子节点」
      if (!parentId) {
        createChildOf(layoutNode.id);
        return;
      }
      // 插在选中的那个后面：用 0.5 的步长，避免为了插入而重写整排兄弟
      const parent = layout.byId.get(parentId) ?? null;
      const plan = planNewNodePlacement({
        mode: "sibling",
        layout,
        reference: layoutNode,
        parent,
      });
      const expand = layoutNode.node.collapsed
        ? patchNode(layoutNode.node, { collapsed: false })
        : Promise.resolve();
      void expand
        .then(() =>
          createNode({
            mapId: mapRef.current.id,
            parentId,
            text: NEW_NODE_TEXT,
            sortIndex: plan.sortIndex,
            side: plan.side,
          }),
        )
        .then((node) => {
          setSelectedIds([node.id]);
          setEditingId(node.id);
          void alignChildrenToParent(mapRef.current.id, parentId);
        });
    },
    [createChildOf, layout],
  );

  const removeNode = useCallback(
    (layoutNode: LayoutNode) => {
      const affected = subtreeIds(layout.tree, layoutNode.id);
      clearTidyUndo();
      clearRedo();
      void deleteSubtree(layout.tree, layoutNode.id).then((snapshots) => {
        if (snapshots.length === 0) return;
        setSelectedIds((current) => current.filter((id) => !affected.includes(id)));
        setEditingId(null);
        setUndo({
          snapshots,
          text:
            snapshots.length > 1
              ? `已删除 ${snapshots.length} 个节点`
              : `已删除「${layoutNode.node.text || "未命名"}」`,
        });
        if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
        undoTimerRef.current = setTimeout(() => setUndo(null), 6000);
      });
    },
    [clearRedo, clearTidyUndo, layout.tree],
  );

  const undoDelete = useCallback(() => {
    if (!undo) return;
    const snapshots = undo.snapshots;
    setUndo(null);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    void restoreNodes(snapshots).then(async () => {
      const restored = snapshots.find((node) => node.parentId === null) ?? snapshots[0];
      if (restored) setSelectedIds([restored.id]);
      const baseline = await mindmapNodesSignature(mapRef.current.id).catch(() => null);
      scheduleRedo(async () => {
        if (baseline !== null) {
          const now = await mindmapNodesSignature(mapRef.current.id).catch(() => null);
          if (now !== baseline) {
            toast({ title: "节点已经变化，无法重做", tone: "danger" });
            return;
          }
        }
        await deleteNodes(snapshots.map((node) => node.id));
        setSelectedIds([]);
        toast({ title: "已重做删除", tone: "neutral" });
      });
      toast({ title: "已撤销删除", description: "按 Ctrl+Y 可重做", tone: "neutral" });
    });
  }, [scheduleRedo, toast, undo]);

  const handleRedo = useCallback(async () => {
    if (redoTimerRef.current) {
      clearTimeout(redoTimerRef.current);
      redoTimerRef.current = null;
    }
    const run = redoRunRef.current;
    redoRunRef.current = null;
    if (!run) return;
    try {
      await run();
    } catch {
      toast({ title: "重做失败，请重试", tone: "danger" });
    }
  }, [toast]);

  const toggleCollapse = useCallback((layoutNode: LayoutNode) => {
    void setNodeCollapsed(layoutNode.node, !layoutNode.node.collapsed);
  }, []);

  const linkedGoalIdOf = useCallback(
    (layoutNode: LayoutNode): string | null => {
      if (layoutNode.node.kind === "goal" && layoutNode.node.refId) return layoutNode.node.refId;
      const mapGoal = mapRef.current.goalId;
      if (mapGoal) return mapGoal;
      return resolveGoalId(layout.tree, layoutNode.id);
    },
    [layout.tree],
  );

  const convertToTask = useCallback(
    (layoutNode: LayoutNode) => {
      if (converting) return;
      setConverting(true);
      const goalId = linkedGoalIdOf(layoutNode);
      void convertNodeToTask(layoutNode.node, goalId)
        .then(() => {
          toast({
            title: "已转成任务",
            description: goalId ? "已放进 Q2，并关联到当前目标" : "已放进 Q2（重要不紧急）",
            tone: "success",
          });
        })
        .finally(() => setConverting(false));
    },
    [converting, linkedGoalIdOf, toast],
  );

  const toggleLinkedTask = useCallback(
    (layoutNode: LayoutNode) => {
      const taskId = layoutNode.node.refId;
      if (!taskId) return;
      const task = taskById.get(taskId);
      const done = task?.status === "done";
      void setLinkedTaskDone(taskId, !done).then((next) => {
        if (!next) {
          toast({ title: "关联的任务已经不在了", tone: "danger" });
          return;
        }
        toast({ title: next.status === "done" ? "任务已完成" : "已恢复为待办", tone: "neutral" });
      });
    },
    [taskById, toast],
  );

  /* ------------------------------------------------------------------ */
  /*                                 键盘                                 */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      if (hasVisibleOverlay()) return;
      if (event.metaKey || event.ctrlKey) {
        if (event.altKey) return;
        const key = event.key.toLowerCase();
        if (key === "z" && !event.shiftKey) {
          if (!undo && !tidyUndo) return;
          event.preventDefault();
          if (undo) undoDelete();
          else undoTidy();
          return;
        }
        if (key === "y" || (key === "z" && event.shiftKey)) {
          if (!redoRunRef.current) return;
          event.preventDefault();
          void handleRedo();
        }
        return;
      }
      if (event.altKey) return;
      if (event.key === " " && !isInteractiveTarget(event.target)) {
        event.preventDefault();
        setSpaceHeld(true);
        return;
      }
      if (isInteractiveTarget(event.target)) return;

      const selected = selectedId ? (layout.byId.get(selectedId) ?? null) : null;

      if (event.key === "Escape") {
        setSelectedIds([]);
        return;
      }
      if (!selected) return;

      if (event.key === "Tab") {
        event.preventDefault();
        createChildOf(selected.id);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        createSiblingOf(selected);
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        removeNode(selected);
        return;
      }
      if (event.key === "F2") {
        event.preventDefault();
        setEditingId(selected.id);
        return;
      }

      const siblingIds = layout.tree.childrenOf.get(selected.parentId) ?? [];
      const siblingIndex = siblingIds.indexOf(selected.id);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (siblingIds.length < 2) return;
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex = (siblingIndex + delta + siblingIds.length) % siblingIds.length;
        const nextId = siblingIds[nextIndex]!;
        setSelectedIds([nextId]);
        cardRefs.current.get(nextId)?.focus({ preventScroll: true });
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const targetId = horizontalTargetId(
          layout,
          selected.id,
          event.key === "ArrowLeft" ? -1 : 1,
        );
        if (!targetId) return;
        event.preventDefault();
        setSelectedIds([targetId]);
        cardRefs.current.get(targetId)?.focus({ preventScroll: true });
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " ") setSpaceHeld(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    createChildOf,
    createSiblingOf,
    handleRedo,
    layout,
    removeNode,
    selectedId,
    tidyUndo,
    undo,
    undoDelete,
    undoTidy,
  ]);

  /* ------------------------------------------------------------------ */
  /*                                 渲染                                 */
  /* ------------------------------------------------------------------ */

  const grid = viewport.width > 0 ? gridStep(camera.zoom) : 24;
  const position = `${camera.x}px ${camera.y}px`;

  const toolbar = useMemo(() => {
    if (!selectedNode || editingId || draggingIds.length > 0 || viewport.width === 0) return null;
    const screen = worldToScreen(camera, selectedNode.x + selectedNode.width / 2, selectedNode.y);
    const inside =
      screen.x + selectedNode.width * camera.zoom > 0 &&
      screen.x - selectedNode.width * camera.zoom < viewport.width &&
      screen.y + 40 > 0 &&
      screen.y < viewport.height;
    if (!inside) return null;
    return {
      left: Math.min(
        viewport.width - TOOLBAR_WIDTH / 2 - 8,
        Math.max(TOOLBAR_WIDTH / 2 + 8, screen.x),
      ),
      top: Math.max(4, screen.y - TOOLBAR_HEIGHT - 10),
    };
  }, [camera, draggingIds, editingId, selectedNode, viewport]);

  return (
    <div
      ref={containerRef}
      data-testid="mindmap-canvas"
      className={cn(
        "relative min-h-0 flex-1 touch-none overflow-hidden rounded-xl border border-border bg-surface-sunken select-none",
        spaceHeld ? "cursor-grab" : "cursor-default",
        className,
      )}
      style={{
        backgroundImage: "radial-gradient(circle, var(--border-strong) 1px, transparent 1px)",
        backgroundSize: `${grid}px ${grid}px`,
        backgroundPosition: position,
        overscrollBehavior: "contain",
        touchAction: "none",
      }}
      onPointerDown={handleContainerPointerDown}
      onPointerMove={handleContainerPointerMove}
      onPointerUp={handleContainerPointerUp}
      onPointerCancel={handleContainerPointerCancel}
      onContextMenu={handleContextMenu}
      onDoubleClick={(event) => event.preventDefault()}
    >
      <div
        ref={worldRef}
        data-testid="mindmap-world"
        role="tree"
        aria-label="导图节点"
        className="pointer-events-none absolute top-0 left-0 h-0 w-0 origin-top-left"
        style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}
      >
        <MindEdges edges={edges} selectedIds={selectedIds} />
        {culled.nodes.map((node) => {
          const linkedTask =
            node.node.kind === "task" && node.node.refId
              ? taskById.get(node.node.refId)
              : undefined;
          const linkedGoal =
            node.node.kind === "goal" && node.node.refId
              ? goalById.get(node.node.refId)
              : undefined;
          return (
            <MindNodeCard
              key={node.id}
              layoutNode={node}
              selected={selectedSet.has(node.id)}
              editing={editingId === node.id}
              dropTarget={dropTargetId === node.id}
              dragging={draggingSet.has(node.id)}
              taskDone={linkedTask ? linkedTask.status === "done" : null}
              refTitle={linkedTask?.title ?? linkedGoal?.title ?? null}
              refLabel={linkedTask ? "任务" : linkedGoal ? "目标" : null}
              onPointerDown={beginNodeDrag}
              onDoubleClick={startEditing}
              onToggleCollapse={toggleCollapse}
              onToggleTask={toggleLinkedTask}
              onOpenRef={() => navigate("/")}
              onEditEnd={handleEditEnd}
              registerRef={registerCard}
            />
          );
        })}
      </div>

      {marquee && (
        <div
          data-testid="mindmap-marquee"
          aria-hidden="true"
          className="pointer-events-none absolute z-10 rounded-sm border border-accent bg-accent/10"
          style={{
            left: marquee.left,
            top: marquee.top,
            width: marquee.width,
            height: marquee.height,
          }}
        />
      )}

      <MindToolbar
        snapToGrid={snapToGrid}
        onToggleSnap={(next) => setSnapToGrid(next)}
        onTidy={tidyLayout}
        tidyDisabled={layout.nodes.length === 0}
      />

      {toolbar && selectedNode && (
        <NodeToolbar
          node={selectedNode}
          left={toolbar.left}
          top={toolbar.top}
          goals={goals}
          linkedGoalId={
            selectedNode.node.kind === "goal" ? selectedNode.node.refId : mapRef.current.goalId
          }
          isTask={selectedNode.node.kind === "task" && Boolean(selectedNode.node.refId)}
          onEdit={() => setEditingId(selectedNode.id)}
          onAddChild={() => createChildOf(selectedNode.id)}
          onToggleCollapse={() => toggleCollapse(selectedNode)}
          onToggleLock={() => toggleLock(selectedNode)}
          onOpenDetails={() => setDetailsNodeId(selectedNode.id)}
          onConvertToTask={() => convertToTask(selectedNode)}
          onLinkGoal={(goalId) => {
            void patchNode(selectedNode.node, {
              kind: goalId ? "goal" : "idea",
              refId: goalId || null,
            });
          }}
          onColor={(color) => {
            void setNodeColor(selectedNode.node, color);
          }}
          onDelete={() => removeNode(selectedNode)}
        />
      )}

      <CanvasControls
        zoom={camera.zoom}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onFit={fitToCanvas}
      />

      {layout.nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <div className="pointer-events-auto flex flex-col items-center gap-2">
            <p className="text-caption text-ink-500">这张导图还没有节点</p>
            <button
              type="button"
              onClick={createRootNode}
              className="rounded-md border border-border-strong bg-surface-solid px-3 py-1.5 text-caption text-ink-900 shadow-1 hover:bg-surface-sunken"
            >
              新建根节点
            </button>
          </div>
        </div>
      )}

      <NodeDetailsDialog
        node={detailsNodeId ? (layout.tree.byId.get(detailsNodeId) ?? null) : null}
        onClose={() => setDetailsNodeId(null)}
      />

      <div className="pointer-events-none absolute bottom-3 left-3 hidden max-w-[60%] items-center gap-2 text-micro text-ink-300 md:flex">
        <MousePointerClick className="size-3" aria-hidden="true" />
        <span>
          双击编辑 · Tab 子节点 · Enter 兄弟节点 · ←/→ 按左右侧跳父/子 · Delete 删除 · Shift
          拖拽带走整棵子树 · 左键拖空白平移 · Shift 拖空白框选
        </span>
      </div>

      {(undo || tidyUndo) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-16 z-30 flex flex-col items-center gap-2 px-3">
          {tidyUndo && (
            <div
              role="status"
              data-testid="mindmap-tidy-undo"
              onPointerDown={(event) => event.stopPropagation()}
              className="pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-lg border border-border bg-surface-solid px-3 py-2 shadow-3"
            >
              <span className="min-w-0 flex-1 text-caption text-ink-700">
                已整理 {tidyUndo.snapshots.length} 个节点
              </span>
              <button
                type="button"
                onClick={undoTidy}
                className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-caption font-strong text-accent hover:bg-accent-soft"
              >
                <Undo2 className="size-3.5" aria-hidden="true" />
                撤销整理
              </button>
              <button
                type="button"
                aria-label="关闭撤销提示"
                onClick={clearTidyUndo}
                className="inline-flex size-5 items-center justify-center rounded-sm text-ink-300 hover:bg-surface-sunken hover:text-ink-700"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
          {undo && (
            <div
              role="status"
              onPointerDown={(event) => event.stopPropagation()}
              className="pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-lg border border-border bg-surface-solid px-3 py-2 shadow-3"
            >
              <span className="text-caption text-ink-700">{undo.text}</span>
              <button
                type="button"
                onClick={undoDelete}
                className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-caption text-accent hover:bg-accent-soft"
              >
                <Undo2 className="size-3.5" aria-hidden="true" />
                撤销
              </button>
              <button
                type="button"
                aria-label="关闭撤销提示"
                onClick={() => setUndo(null)}
                className="inline-flex size-5 items-center justify-center rounded-sm text-ink-300 hover:bg-surface-sunken hover:text-ink-700"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      {draggingIds.length > 0 && (
        <div className="pointer-events-none absolute top-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface-solid/95 px-3 py-1 text-micro text-ink-500 shadow-1">
          <CornerDownRight className="size-3" aria-hidden="true" />
          {draggingIds.length > 1
            ? `一起移动 ${draggingIds.length} 个节点`
            : "松手放到节点上可改父级"}
        </div>
      )}

      {spaceHeld && (
        <div className="pointer-events-none absolute top-3 right-3 flex items-center gap-1 rounded-full border border-border bg-surface-solid/95 px-2 py-1 text-micro text-ink-500">
          <ChevronLeft className="size-3" aria-hidden="true" />
          拖动平移
        </div>
      )}
    </div>
  );
}

export default MindMapStage;
