import type { LayoutNode, MindLayout } from "./layout";

/**
 * 方向键导航（← / →）。
 *
 * 旧实现固定「← 去父节点、→ 去第一个子节点」，在左右树里正好有一半是反的：
 * 左分支节点的子节点在左边，按 ← 却跳到右边的父节点。这里按节点的**实际几何位置**判断：
 * 1. 父节点在按下的方向 → 去父节点；
 * 2. 子节点在那个方向 → 去离当前节点纵向最近的那个子节点；
 * 3. 父节点和子节点都在同一边 → 优先父节点（甲方明确要求）；
 * 4. 那个方向什么都没有 → 不动，交给浏览器（例如根节点按 ← 没反应）。
 */
export type HorizontalDirection = -1 | 1;

function centerX(node: { x: number; width: number }): number {
  return node.x + node.width / 2;
}

function centerY(node: { y: number; height: number }): number {
  return node.y + node.height / 2;
}

export function horizontalTargetId(
  layout: MindLayout,
  selectedId: string,
  direction: HorizontalDirection,
): string | null {
  const selected = layout.byId.get(selectedId);
  if (!selected) return null;
  const selectedX = centerX(selected);
  const selectedY = centerY(selected);

  if (selected.parentId) {
    const parent = layout.byId.get(selected.parentId);
    if (parent) {
      const parentX = centerX(parent);
      const parentSide = parentX < selectedX ? -1 : parentX > selectedX ? 1 : 0;
      // 父节点优先：即使同侧也有子节点，也先去父节点
      if (parentSide === direction) return parent.id;
    }
  }

  const order = new Map(selected.childIds.map((id, index) => [id, index]));
  const candidates = selected.childIds
    .map((id) => layout.byId.get(id))
    .filter((node): node is LayoutNode => Boolean(node))
    .filter((child) => {
      const childX = centerX(child);
      return direction === -1 ? childX < selectedX : childX > selectedX;
    });

  if (candidates.length === 0) return null;

  candidates.sort((left, right) => {
    const dyLeft = Math.abs(centerY(left) - selectedY);
    const dyRight = Math.abs(centerY(right) - selectedY);
    if (dyLeft !== dyRight) return dyLeft - dyRight;
    return (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0);
  });
  return candidates[0]!.id;
}
