import { describe, expect, it } from "vitest";
import { MindNodeSchema } from "@detter/shared";
import type { MindNode } from "@detter/shared";
import { layoutMindMap } from "../layout";
import { horizontalTargetId } from "../navigation";

/**
 * 左右方向键按节点实际位置走：
 * - 父节点在左、子节点在右（右分支）：← 去父，→ 去子；
 * - 父节点在右、子节点在左（左分支）：← 去子，→ 去父；
 * - 父节点和子节点都在同一边：优先父节点；
 * - 那个方向什么都没有：返回 null（不抢浏览器按键）。
 */

function makeNode(patch: Partial<MindNode> & { id: string }): MindNode {
  return MindNodeSchema.parse({
    mapId: "map-1",
    text: patch.id,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  });
}

function autoLayout() {
  return layoutMindMap([
    makeNode({ id: "root", parentId: null, sortIndex: 0 }),
    makeNode({ id: "right", parentId: "root", sortIndex: 0 }),
    makeNode({ id: "left", parentId: "root", sortIndex: 1 }),
    makeNode({ id: "right-child", parentId: "right", sortIndex: 0 }),
    makeNode({ id: "left-child", parentId: "left", sortIndex: 0 }),
  ]);
}

describe("horizontalTargetId", () => {
  it("右分支：← 去父节点，→ 去子节点", () => {
    const layout = autoLayout();
    expect(horizontalTargetId(layout, "right", -1)).toBe("root");
    expect(horizontalTargetId(layout, "right", 1)).toBe("right-child");
  });

  it("左分支：← 去子节点，→ 去父节点", () => {
    const layout = autoLayout();
    expect(horizontalTargetId(layout, "left", -1)).toBe("left-child");
    expect(horizontalTargetId(layout, "left", 1)).toBe("root");
  });

  it("根节点：← 去左侧子节点，→ 去右侧子节点", () => {
    const layout = autoLayout();
    expect(horizontalTargetId(layout, "root", -1)).toBe("left");
    expect(horizontalTargetId(layout, "root", 1)).toBe("right");
  });

  it("父节点和子节点在同一边：优先父节点", () => {
    // 手动把 P、C 都摆到 N 的左侧；正常自动布局不会出现这种位置
    const layout = layoutMindMap([
      makeNode({ id: "root", parentId: null, sortIndex: 0, pinned: true, x: 0, y: 0 }),
      makeNode({ id: "p", parentId: "root", sortIndex: 0, pinned: true, x: -300, y: 0 }),
      makeNode({ id: "n", parentId: "p", sortIndex: 0, pinned: true, x: 0, y: 100 }),
      makeNode({ id: "c", parentId: "n", sortIndex: 0, pinned: true, x: -300, y: 200 }),
    ]);
    expect(horizontalTargetId(layout, "n", -1)).toBe("p");
    expect(horizontalTargetId(layout, "n", 1)).toBeNull();
  });

  it("多个同侧子节点时选纵向最近的一个", () => {
    const layout = layoutMindMap([
      makeNode({ id: "root", parentId: null, sortIndex: 0, pinned: true, x: 0, y: 0 }),
      makeNode({ id: "n", parentId: "root", sortIndex: 0, pinned: true, x: 300, y: 100 }),
      makeNode({ id: "far", parentId: "n", sortIndex: 0, pinned: true, x: 600, y: -300 }),
      makeNode({ id: "near", parentId: "n", sortIndex: 1, pinned: true, x: 600, y: 120 }),
    ]);
    expect(horizontalTargetId(layout, "n", 1)).toBe("near");
  });

  it("那个方向没有父/子节点时返回 null（不移动）", () => {
    const layout = autoLayout();
    expect(horizontalTargetId(layout, "right-child", 1)).toBeNull();
    expect(horizontalTargetId(layout, "right-child", 1)).toBeNull();
    expect(horizontalTargetId(layout, "missing", 1)).toBeNull();
  });
});
