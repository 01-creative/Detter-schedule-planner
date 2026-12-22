import { describe, expect, it } from "vitest";
import { MindNodeSchema } from "@detter/shared";
import type { MindNode } from "@detter/shared";
import { layoutMindMap } from "../layout";
import { planNewNodePlacement } from "../placement";

/**
 * Tab / Enter 新建节点只决定「挂到哪、排第几、根分支放哪侧」。
 * 具体坐标交给自动布局；创建后 alignChildrenToParent 会把兄弟分支对齐到父节点。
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

function planFor(
  nodes: MindNode[],
  mode: "child" | "sibling",
  referenceId: string,
  parentId: string | null,
) {
  const layout = layoutMindMap(nodes);
  const reference = layout.byId.get(referenceId)!;
  const parent = parentId ? (layout.byId.get(parentId) ?? null) : null;
  return {
    layout,
    reference,
    parent,
    plan: planNewNodePlacement({ mode, layout, reference, parent }),
  };
}

describe("planNewNodePlacement", () => {
  it("根节点加子节点：优先放到孩子较少的一侧（平手放右侧）", () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0 }),
      makeNode({ id: "left", parentId: "root", sortIndex: 1 }),
      makeNode({ id: "r1", parentId: "root", sortIndex: 0 }),
      makeNode({ id: "r2", parentId: "root", sortIndex: 2 }),
    ];
    const { plan } = planFor(nodes, "child", "root", null);
    expect(plan.side).toBe(-1);
    expect(plan.sortIndex).toBe(3);
  });

  it("根子节点的兄弟：沿用该侧的 side，sortIndex 插在选中项后面", () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0 }),
      makeNode({ id: "right", parentId: "root", sortIndex: 0 }),
      makeNode({ id: "left", parentId: "root", sortIndex: 1 }),
    ];
    const { plan } = planFor(nodes, "sibling", "right", "root");
    expect(plan.side).toBe(1);
    expect(plan.sortIndex).toBe(0.5);
  });

  it("深层节点的子/兄弟：side 留空，继承父级", () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0 }),
      makeNode({ id: "right", parentId: "root", sortIndex: 0 }),
      makeNode({ id: "right-child", parentId: "right", sortIndex: 0 }),
    ];
    expect(planFor(nodes, "child", "right-child", null).plan).toMatchObject({
      side: null,
      sortIndex: 0,
    });
    expect(planFor(nodes, "sibling", "right-child", "right").plan).toMatchObject({
      side: null,
      sortIndex: 0.5,
    });
  });

  it("根节点没有兄弟：调用方会改成加子节点", () => {
    const nodes = [makeNode({ id: "root", parentId: null, sortIndex: 0 })];
    const { plan } = planFor(nodes, "sibling", "root", null);
    expect(plan.side).toBeNull();
  });
});
