import type { LayoutNode, MindLayout } from "./layout";
import { nextSortIndex } from "./tree";

/**
 * 键盘新建节点（Tab 子节点 / Enter 兄弟节点）的落点规划。
 *
 * 之前的实现只传 parentId + sortIndex，新节点永远是 pinned=false 的自动布局节点。
 * 但用户手动拖过的节点是 pinned=true 的：自动布局算出来的绝对坐标和父节点当前
 * 位置毫无关系，于是新节点会出现在画布另一头（甲方截图里的「新节点」）。
 *
 * 规则：
 * 1. 父/兄弟已经是手动布局（pinned）时，新节点直接固定在它旁边：
 *    - 子节点：贴着父节点外侧（左/右）并垂直居中，再避让已有节点；
 *    - 兄弟节点：与选中节点同列、排在它下面，再避让已有节点；
 * 2. 自动布局的图（reference 未固定）保持自动布局，只决定左右侧与排序键；
 * 3. 根节点的直接子节点把左右侧显式写进节点（side），避免插入兄弟时
 *    sortIndex+0.5 改变奇偶、把节点甩到另一边。
 */

/** 手动落点时，新节点与父/兄弟的水平间距 */
export const NEW_NODE_GAP_X = 100;
/** 手动落点时，兄弟之间的垂直间距 */
export const NEW_NODE_GAP_Y = 24;
/** 与已有节点的最小避让间距 */
export const NEW_NODE_CLEARANCE = 16;

export type NewNodePlacementMode = "child" | "sibling";

export interface NewNodePlacementInput {
  mode: NewNodePlacementMode;
  layout: MindLayout;
  /** child：父节点；sibling：选中的节点 */
  reference: LayoutNode;
  /** sibling：选中节点的父节点；根节点做兄弟时传 null */
  parent?: LayoutNode | null;
  /** 新节点估算宽高（由调用方用 estimateNodeSize 算） */
  width: number;
  height: number;
}

export interface NewNodePlacement {
  pinned: boolean;
  x: number;
  y: number;
  /** 根节点直接子节点的显式左右侧；其它层级为 null（继承父级） */
  side: 1 | -1 | null;
  sortIndex: number;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function centerX(node: { x: number; width: number }): number {
  return node.x + node.width / 2;
}

function sideOf(parent: LayoutNode, child: LayoutNode): 1 | -1 | null {
  const parentX = centerX(parent);
  const childX = centerX(child);
  if (childX < parentX) return -1;
  if (childX > parentX) return 1;
  return child.side === 1 || child.side === -1 ? child.side : null;
}

/** 非根节点的子节点方向：优先看它相对自己父节点的实际位置，其次看结构侧。 */
function childDirection(parent: LayoutNode, layout: MindLayout): 1 | -1 {
  if (parent.parentId) {
    const grand = layout.byId.get(parent.parentId);
    if (grand) {
      const side = sideOf(grand, parent);
      if (side) return side;
    }
  }
  return parent.side === -1 ? -1 : 1;
}

/** 根节点新增子节点：放到孩子较少的一侧（一样多时放右侧），避免只往一边堆。 */
function rootChildSide(root: LayoutNode, layout: MindLayout): 1 | -1 {
  let left = 0;
  let right = 0;
  for (const id of root.childIds) {
    const child = layout.byId.get(id);
    if (!child) continue;
    const side = sideOf(root, child);
    if (side === -1) left += 1;
    else if (side === 1) right += 1;
  }
  return right <= left ? 1 : -1;
}

function rectsOverlap(a: Rect, b: Rect, gap: number): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

/** 竖直方向找最近的空位：与已有节点相交就往下让，保持新节点在父/兄弟附近。 */
function avoidOverlap(
  layout: MindLayout,
  referenceId: string,
  rect: Rect,
): { x: number; y: number } {
  let y = rect.y;
  for (let guard = 0; guard < 200; guard += 1) {
    const hit = layout.nodes.find(
      (node) =>
        node.id !== referenceId &&
        rectsOverlap(
          { x: rect.x, y, width: rect.width, height: rect.height },
          node,
          NEW_NODE_CLEARANCE,
        ),
    );
    if (!hit) break;
    y = Math.max(y + 1, hit.y + hit.height + NEW_NODE_CLEARANCE);
  }
  return { x: rect.x, y };
}

export function planNewNodePlacement(input: NewNodePlacementInput): NewNodePlacement {
  const { mode, layout, reference, parent = null, width, height } = input;

  let side: 1 | -1 | null = null;
  let direction: 1 | -1;
  if (mode === "child") {
    if (reference.isRoot) {
      direction = rootChildSide(reference, layout);
      side = direction;
    } else {
      direction = childDirection(reference, layout);
    }
  } else {
    const parentSide = parent ? sideOf(parent, reference) : null;
    direction = parentSide ?? (reference.side === -1 ? -1 : 1);
    if (parent?.isRoot) side = direction;
  }

  const sortIndex =
    mode === "child" ? nextSortIndex(layout.tree, reference.id) : reference.node.sortIndex + 0.5;
  const shouldPin =
    mode === "child" ? reference.pinned : reference.pinned || Boolean(parent?.pinned);

  if (!shouldPin) {
    return { pinned: false, x: 0, y: 0, side, sortIndex };
  }

  let rect: { x: number; y: number };
  if (mode === "child") {
    const x =
      direction === -1
        ? reference.x - NEW_NODE_GAP_X - width
        : reference.x + reference.width + NEW_NODE_GAP_X;
    const y = reference.y + reference.height / 2 - height / 2;
    rect = avoidOverlap(layout, reference.id, { x, y, width, height });
  } else {
    const x = direction === -1 ? reference.x + reference.width - width : reference.x;
    const y = reference.y + reference.height + NEW_NODE_GAP_Y;
    rect = avoidOverlap(layout, reference.id, { x, y, width, height });
  }

  return {
    pinned: true,
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    side,
    sortIndex,
  };
}
