import { describe, expect, it } from "vitest";
import { MindNodeSchema } from "@detter/shared";
import type { MindNode } from "@detter/shared";
import { estimateNodeSize, layoutMindMap } from "../layout";
import { planNewNodePlacement } from "../placement";

/**
 * 回归：Tab/Enter 新建节点在手动布局（pinned）的图里会飞到画布另一头。
 * 这里钉住两件事：手动布局时贴着父/兄弟落点且不重叠；自动布局仍交给布局算法。
 */

const SIZE = estimateNodeSize("新节点");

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
    plan: planNewNodePlacement({
      mode,
      layout,
      reference,
      parent,
      width: SIZE.width,
      height: SIZE.height,
    }),
  };
}

describe("planNewNodePlacement", () => {
  it("pinned 父节点的子节点：固定在父节点外侧，而不是自动布局的远处", () => {
    const { reference, plan } = planFor(
      [
        makeNode({ id: "root", parentId: null, sortIndex: 0, pinned: true, x: 0, y: 0 }),
        makeNode({ id: "p", parentId: "root", sortIndex: 0, pinned: true, x: 300, y: 100 }),
      ],
      "child",
      "p",
      null,
    );
    expect(plan.pinned).toBe(true);
    expect(plan.side).toBeNull();
    expect(plan.sortIndex).toBe(0);
    expect(plan.x).toBeGreaterThanOrEqual(reference.x + reference.width);
    expect(plan.y + SIZE.height / 2).toBeCloseTo(reference.y + reference.height / 2, 0);
  });

  it("pinned 根子节点的兄弟：同侧紧邻（sortIndex+0.5 也不换边）", () => {
    const { reference, plan } = planFor(
      [
        makeNode({ id: "root", parentId: null, sortIndex: 0, pinned: true, x: 0, y: 0 }),
        makeNode({ id: "right", parentId: "root", sortIndex: 0, pinned: true, x: 300, y: 0 }),
        makeNode({ id: "left", parentId: "root", sortIndex: 1, pinned: true, x: -300, y: 0 }),
      ],
      "sibling",
      "right",
      "root",
    );
    expect(plan.pinned).toBe(true);
    expect(plan.side).toBe(1);
    expect(plan.sortIndex).toBe(0.5);
    expect(plan.x).toBe(reference.x);
    expect(plan.y).toBeGreaterThanOrEqual(reference.y + reference.height);
  });

  it("pinned 根节点加子节点：优先放到孩子较少的一侧，并固定在根旁边", () => {
    const { reference, plan } = planFor(
      [
        makeNode({ id: "root", parentId: null, sortIndex: 0, pinned: true, x: 0, y: 0 }),
        makeNode({ id: "left", parentId: "root", sortIndex: 1, pinned: true, x: -300, y: 0 }),
        makeNode({ id: "r1", parentId: "root", sortIndex: 0, pinned: true, x: 300, y: -150 }),
        makeNode({ id: "r2", parentId: "root", sortIndex: 2, pinned: true, x: 300, y: 150 }),
      ],
      "child",
      "root",
      null,
    );
    expect(plan.pinned).toBe(true);
    expect(plan.side).toBe(-1);
    expect(plan.x).toBeLessThan(reference.x);
  });

  it("自动布局的图：新节点保持 pinned=false，只决定 side 与 sortIndex", () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0 }),
      makeNode({ id: "right", parentId: "root", sortIndex: 0 }),
      makeNode({ id: "left", parentId: "root", sortIndex: 1 }),
      makeNode({ id: "right-child", parentId: "right", sortIndex: 0 }),
    ];

    const childOfRoot = planFor(nodes, "child", "root", null);
    expect(childOfRoot.plan.pinned).toBe(false);
    expect(childOfRoot.plan.side).toBe(1); // 左右各 1 个，平手默认右侧
    expect(childOfRoot.plan.sortIndex).toBe(2);

    const siblingOfRootChild = planFor(nodes, "sibling", "right", "root");
    expect(siblingOfRootChild.plan.pinned).toBe(false);
    expect(siblingOfRootChild.plan.side).toBe(1);
    expect(siblingOfRootChild.plan.sortIndex).toBe(0.5);

    const siblingOfDeepChild = planFor(nodes, "sibling", "right-child", "right");
    expect(siblingOfDeepChild.plan.pinned).toBe(false);
    expect(siblingOfDeepChild.plan.side).toBeNull();
    expect(siblingOfDeepChild.plan.sortIndex).toBe(0.5);
  });

  it("新节点落点与已有节点重叠时向下避让，不盖住别人", () => {
    const existingChildY = 0;
    const { layout, reference, plan } = planFor(
      [
        makeNode({ id: "root", parentId: null, sortIndex: 0, pinned: true, x: 0, y: 0 }),
        makeNode({ id: "p", parentId: "root", sortIndex: 0, pinned: true, x: 300, y: 0 }),
        makeNode({
          id: "existing",
          parentId: "p",
          sortIndex: 0,
          pinned: true,
          x: 300 + estimateNodeSize("p").width + 100,
          y: existingChildY,
        }),
      ],
      "child",
      "p",
      null,
    );
    const existing = layout.byId.get("existing")!;
    expect(plan.x).toBe(existing.x);
    expect(plan.y).toBeGreaterThanOrEqual(existing.y + existing.height);
    expect(plan.x).toBeGreaterThanOrEqual(reference.x + reference.width);
  });
});
