import type { LayoutNode, MindLayout } from "./layout";
import { nextSortIndex } from "./tree";

/**
 * 键盘新建节点（Tab 子节点 / Enter 兄弟节点）的结构规划。
 *
 * 位置本身交给自动布局：新节点 offset=0，创建后会把父节点下的兄弟分支对齐到父节点
 * 当前偏移（见 mindmap-actions.alignChildrenToParent），因此不需要再把新节点硬固定到
 * 某个绝对坐标。这里只决定左右侧与排序键。
 *
 * 根节点的直接子节点显式记录 side，避免插入兄弟时 sortIndex+0.5 改变奇偶、把节点
 * 甩到另一边。
 */
export type NewNodePlacementMode = "child" | "sibling";

export interface NewNodePlacementInput {
  mode: NewNodePlacementMode;
  layout: MindLayout;
  /** child：父节点；sibling：选中的节点 */
  reference: LayoutNode;
  /** sibling：选中节点的父节点；根节点做兄弟时传 null */
  parent?: LayoutNode | null;
}

export interface NewNodePlacement {
  /** 根节点直接子节点的显式左右侧；其它层级为 null（继承父级） */
  side: 1 | -1 | null;
  sortIndex: number;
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

/** 根节点新增子节点：放到孩子较少的一侧（一样多时放右侧），避免只往一边堆。 */
function rootChildSide(root: LayoutNode, layout: MindLayout): 1 | -1 {
  let left = 0;
  let right = 0;
  for (const id of layout.tree.childrenOf.get(root.id) ?? []) {
    const child = layout.tree.byId.get(id);
    if (!child) continue;
    const side = layout.tree.sideOf.get(id) ?? null;
    if (side === -1) left += 1;
    else if (side === 1) right += 1;
  }
  return right <= left ? 1 : -1;
}

export function planNewNodePlacement(input: NewNodePlacementInput): NewNodePlacement {
  const { mode, layout, reference, parent = null } = input;

  if (mode === "child") {
    const sortIndex = nextSortIndex(layout.tree, reference.id);
    if (reference.isRoot) {
      return { side: rootChildSide(reference, layout), sortIndex };
    }
    return { side: null, sortIndex };
  }

  const sortIndex = reference.node.sortIndex + 0.5;
  if (!parent?.isRoot) return { side: null, sortIndex };
  return { side: sideOf(parent, reference), sortIndex };
}
