import type { MindNode } from "@detter/shared";
import type { Point } from "./camera";
import type { LayoutNode, MindLayout } from "./layout";
import { subtreeIds, type MindTree } from "./tree";

/**
 * 拖动 / 整理 / 框选的**纯计算**。
 *
 * 为什么单独一层：这些规则（默认只动自己、Shift 动整棵子树、多选平移、格点吸附、
 * 一键整理）全是「给定当前位置和指针位移，算出每个节点该写哪儿」的算术。
 * 把它们从画布组件里拆出来，才能在不碰 DOM 的情况下把语义钉死——
 * 画布层只负责把结果画出来、再交给 `mindmap.move-nodes` 落库。
 *
 * 三条不变的契约（用户这次明确要求的）：
 * 1. 默认拖动 = 只动被拖的那个节点，它的子节点原地不动；
 * 2. Shift 拖动 = 整棵子树一起平移，相对位置不变；
 * 3. 行为与「这个节点以前有没有被单独拖过」无关 —— 这里只读当前位置，不读历史。
 */

/** 格点边长（px）。吸附、对齐、整理都用这一个值。 */
export const GRID_SIZE = 24;

export type DragMode = "self" | "subtree" | "group";

/** 一次要写入的落点。y/x 已经取整，pinned 决定「以后信坐标还是信布局」。 */
export interface PlannedMove {
  id: string;
  x: number;
  y: number;
  pinned: boolean;
}

export function snapToGrid(value: number, grid: number = GRID_SIZE): number {
  const snapped = Math.round(value / grid) * grid;
  // 归零 -0：它和 0 数值相等，但会以 "-0px" 的形式漏进 DOM 与断言里
  return snapped === 0 ? 0 : snapped;
}

export function snapPoint(point: Point, grid: number = GRID_SIZE): Point {
  return { x: snapToGrid(point.x, grid), y: snapToGrid(point.y, grid) };
}

/* -------------------------------------------------------------------------- */
/*                                  选择集                                     */
/* -------------------------------------------------------------------------- */

/** 框选矩形：两个点任意方向拖出来的规范矩形（left/top 恒为左上角）。 */
export interface SelectionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function normalizeRect(start: Point, current: Point): SelectionRect {
  return {
    left: Math.min(start.x, current.x),
    top: Math.min(start.y, current.y),
    width: Math.abs(current.x - start.x),
    height: Math.abs(current.y - start.y),
  };
}

export function rectsOverlap(
  a: { left: number; top: number; width: number; height: number },
  b: { left: number; top: number; width: number; height: number },
): boolean {
  return a.left <= b.left + b.width && a.left + a.width >= b.left && a.top <= b.top + b.height && a.top + a.height >= b.top;
}

/** outer 是否完整包住 inner。 */
export function rectContains(
  outer: { left: number; top: number; width: number; height: number },
  inner: { left: number; top: number; width: number; height: number },
): boolean {
  return (
    inner.left >= outer.left &&
    inner.top >= outer.top &&
    inner.left + inner.width <= outer.left + outer.width &&
    inner.top + inner.height <= outer.top + outer.height
  );
}

/**
 * 框选中的节点：**完整落在框内**才算。
 *
 * 为什么用「完全包含」而不是「相交」：用户要的是「框内节点」。
 * 相交语义会把只压到框角的一大片节点也拉进来——在导图里尤其容易误选兄弟分支
 * （父节点卡片通常横向贴着子节点，稍微斜着拉框就会把父节点也带进去）。
 */
export function nodesInRect(
  rects: readonly { id: string; left: number; top: number; width: number; height: number }[],
  rect: SelectionRect,
): string[] {
  const ids: string[] = [];
  for (const item of rects) {
    if (rectContains(rect, item)) ids.push(item.id);
  }
  return ids;
}

/** Shift 加选 / 再点一次取消（用于 Shift + 点节点）。 */
export function toggleSelected(selection: readonly string[], id: string): string[] {
  return selection.includes(id) ? selection.filter((item) => item !== id) : [...selection, id];
}

/** 框选时 Shift 加选：并集，保持已有顺序。 */
export function mergeSelection(selection: readonly string[], ids: readonly string[]): string[] {
  const next = [...selection];
  for (const id of ids) if (!next.includes(id)) next.push(id);
  return next;
}

/* -------------------------------------------------------------------------- */
/*                                拖动分组                                     */
/* -------------------------------------------------------------------------- */

/**
 * 一次拖动里「一起动」的节点。
 *
 * - self    ：只有被拖的那个（默认语义）；
 * - subtree ：整棵子树（Shift）；
 * - group   ：多选平移 = 每个被选中节点的子树取并集（等同「对每个选中节点临时按 Shift」），
 *             父子同时被选中时由并集自动去重，不会移动两次。
 */
export function dragGroupIds(
  tree: MindTree,
  anchorId: string,
  mode: DragMode,
  selection: readonly string[] = [],
): string[] {
  if (mode === "self") return [anchorId];
  if (mode === "subtree") return subtreeIds(tree, anchorId);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of selection) {
    for (const member of subtreeIds(tree, id)) {
      if (seen.has(member)) continue;
      seen.add(member);
      out.push(member);
    }
  }
  if (!seen.has(anchorId)) out.push(anchorId);
  return out;
}

/**
 * 吸附后的实际位移：先算锚点落点，再反推位移，整组共用这一个位移。
 *
 * 为什么不是「每个节点各自吸附」：那会把群组内部的相对位置压扁，
 * 多选平移就不再是平移了。所以吸附只对齐「手抓着的那个节点」，
 * 其余节点跟着同一个 delta 走，相对关系严格保持。
 */
export function snapDragDelta(anchor: NodePosition, delta: Point, snap: boolean): Point {
  if (!snap) return delta;
  const target = snapPoint({ x: anchor.x + delta.x, y: anchor.y + delta.y });
  return { x: target.x - anchor.x, y: target.y - anchor.y };
}

export type NodePosition = Pick<LayoutNode, "x" | "y">;

/** 拖动过程中的视觉位置：这一批节点按同一 delta 平移。 */
export function translateNodes(
  layout: MindLayout,
  ids: readonly string[],
  delta: Point,
): Map<string, Point> {
  const out = new Map<string, Point>();
  for (const id of ids) {
    const node = layout.byId.get(id);
    if (!node) continue;
    out.set(id, { x: node.x + delta.x, y: node.y + delta.y });
  }
  return out;
}

export interface DragMoveInput {
  tree: MindTree;
  layout: MindLayout;
  /** 指针按下的那个节点 */
  anchorId: string;
  /** 世界坐标位移（已含缩放换算） */
  delta: Point;
  mode: DragMode;
  /** mode=group 时的完整选择集 */
  selection?: readonly string[];
  /** 格点吸附开关 */
  snap?: boolean;
}

/**
 * 一次拖动松手后要写的全部坐标。
 *
 * 默认（self）除了被拖节点，还会把它的**直接子节点**按当前位置一起固定：
 * 子节点在拖动过程中没有动，写回原坐标不会产生任何视觉变化，
 * 但它从此不再受后续布局重排影响——这样「拖父节点时子节点原地不动」
 * 在后续任何结构变化里也依然成立。
 */
export function planDragMoves(input: DragMoveInput): PlannedMove[] {
  const { tree, layout, anchorId, delta, mode } = input;
  const anchor = layout.byId.get(anchorId);
  if (!anchor) return [];

  const group = dragGroupIds(tree, anchorId, mode, input.selection ?? []);
  const effective = snapDragDelta(anchor, delta, input.snap === true);
  const moves: PlannedMove[] = [];
  const seen = new Set<string>();

  for (const id of group) {
    const node = layout.byId.get(id);
    if (!node) continue;
    seen.add(id);
    moves.push({
      id,
      x: Math.round(node.x + effective.x),
      y: Math.round(node.y + effective.y),
      pinned: true,
    });
  }

  if (mode === "self") {
    for (const childId of anchor.childIds) {
      if (seen.has(childId)) continue;
      const child = layout.byId.get(childId);
      if (!child) continue;
      seen.add(childId);
      moves.push({ id: childId, x: Math.round(child.x), y: Math.round(child.y), pinned: true });
    }
  }

  return moves;
}

/* -------------------------------------------------------------------------- */
/*                                  一键整理                                   */
/* -------------------------------------------------------------------------- */

export interface TidyOptions {
  grid?: number;
}

/**
 * 一键整理 = **就近吸附**，不是重新排版。
 *
 * 用户原话：「按照当前位置就近调整，让整个导图更加整洁对齐，不要出现对齐后差别特别巨大的情况」。
 * 所以这里只有两件事：
 * 1) 每个节点吸到离自己最近的格点（横纵都是最近值，位移 ≤ 半个格子 = 12px）；
 * 2) 同一父节点的子节点如果本来就在同一列（x 相差小于一个格子），统一到同一条网格列，
 *    看起来才是左对齐的；纵向一律不重排，各吸各的。
 *
 * 明确**不做**的事：重算布局、按 sortIndex 等距排兄弟、改层级顺序、跨列搬节点。
 * 因此任意节点的位移 ≤ 一个格子（24px），相对顺序不会反转（原本几乎重合的除外）。
 *
 * 为什么要写 pinned=true：不固定的话布局层会忽略这些坐标，整理等于没做。
 * 撤销时按快照把 pinned 一起写回去，所以「整理 → 撤销」是干净的。
 */
export function planTidyMoves(layout: MindLayout, options: TidyOptions = {}): PlannedMove[] {
  const grid = options.grid ?? GRID_SIZE;
  const targetX = new Map<string, number>();
  const targetY = new Map<string, number>();

  for (const node of layout.nodes) {
    targetX.set(node.id, snapToGrid(node.x, grid));
    targetY.set(node.id, snapToGrid(node.y, grid));
  }

  /* 同父同级列对齐：只做「本来就在同一列附近」的收拢，且保证位移不超过一个格子 */
  const byParent = new Map<string | null, LayoutNode[]>();
  for (const node of layout.nodes) {
    const key = node.parentId;
    const list = byParent.get(key);
    if (list) list.push(node);
    else byParent.set(key, [node]);
  }
  for (const group of byParent.values()) {
    if (group.length < 2) continue;
    const xs = group.map((node) => node.x);
    if (Math.max(...xs) - Math.min(...xs) >= grid) continue;
    const sorted = [...xs].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const column = snapToGrid(median, grid);
    const fits = group.every((node) => Math.abs(node.x - column) <= grid);
    if (!fits) continue;
    for (const node of group) targetX.set(node.id, column);
  }

  const moves: PlannedMove[] = [];
  for (const node of layout.nodes) {
    const x = targetX.get(node.id) ?? snapToGrid(node.x, grid);
    const y = targetY.get(node.id) ?? snapToGrid(node.y, grid);
    // 已经固定且正好在格点上：不写库，避免「整理」产生一堆无意义的 outbox
    if (node.pinned && Math.round(node.x) === x && Math.round(node.y) === y) continue;
    moves.push({ id: node.id, x, y, pinned: true });
  }

  return moves;
}

/** 整理的最大位移（Chebyshev 距离），单测与 E2E 都用它守住「一个格子」这条线。 */
export function maxTidyDisplacement(moves: readonly PlannedMove[], layout: MindLayout): number {
  let max = 0;
  for (const move of moves) {
    const node = layout.byId.get(move.id);
    if (!node) continue;
    max = Math.max(max, Math.abs(move.x - node.x), Math.abs(move.y - node.y));
  }
  return max;
}

/**
 * 整理后是否保持了原有的纵向相对顺序。
 *
 * 判据是「没有反转」，而不是「排序序列一模一样」：两个原本只差几像素的节点
 * 各自吸附后完全可能并列到同一行，这时谁先谁后没有意义（用户原话：
 * 「除非原本就几乎重合」）。所以只对**原本相距超过一个格子**的节点对检查方向。
 */
export function keepsVerticalOrder(
  moves: readonly PlannedMove[],
  layout: MindLayout,
  tolerance = GRID_SIZE,
): boolean {
  const target = new Map(moves.map((move) => [move.id, move]));
  const nodes = layout.nodes.filter((node) => target.has(node.id));
  for (const a of nodes) {
    for (const b of nodes) {
      if (a.id === b.id) continue;
      const before = a.y - b.y;
      if (Math.abs(before) <= tolerance) continue;
      const after = target.get(a.id)!.y - target.get(b.id)!.y;
      if (Math.sign(before) !== Math.sign(after)) return false;
    }
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/*                              本地 pinned 迁移                                */
/* -------------------------------------------------------------------------- */

/**
 * 迁移前的数据没有 `pinned` 字段（Dexie 读出来是 undefined；从老服务端同步来的行
 * 会被 zod 补成 false）。用户给的规则：「旧数据里 x/y 非 0 的视为 true」。
 *
 * 这是一个**只加不减**的归一化：只会把「坐标非 0 却说没固定」的行标成固定，
 * 永远不会把已经固定的节点改成未固定，所以重复执行也不会破坏数据。
 */
export function planPinnedMigration(nodes: readonly MindNode[]): MindNode[] {
  const changed: MindNode[] = [];
  for (const node of nodes) {
    if (node.deletedAt) continue;
    const legacyPosition = node.x !== 0 || node.y !== 0;
    if (legacyPosition && node.pinned !== true) changed.push({ ...node, pinned: true });
  }
  return changed;
}
