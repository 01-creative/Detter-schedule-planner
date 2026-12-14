import { describe, expect, it } from "vitest";
import { MindNodeSchema } from "@detter/shared";
import type { MindNode } from "@detter/shared";
import { layoutMindMap } from "../layout";
import { buildMindTree } from "../tree";
import {
  GRID_SIZE,
  dragGroupIds,
  keepsVerticalOrder,
  maxTidyDisplacement,
  mergeSelection,
  nodesInRect,
  normalizeRect,
  planDragMoves,
  planPinnedMigration,
  planTidyMoves,
  snapDragDelta,
  snapToGrid,
  toggleSelected,
  translateNodes,
} from "../drag-plan";

/**
 * 拖动语义的纯函数单测。
 *
 * 这一层守的是用户这次最在意的三件事：
 * 1. 默认拖动只动自己（子节点原地不动）；
 * 2. Shift 拖动整棵子树一起平移（相对位置不变）；
 * 3. 上面两条与「这个节点以前有没有被单独拖过」**无关**。
 * 另外守住「整理」的硬边界：就近吸附、位移 ≤ 一个格子、纵向顺序不变。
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

/**
 * root
 *  ├ a          （父节点，两个子节点）
 *  │  ├ a1
 *  │  └ a2
 *  └ b
 */
function buildSample(overrides: Partial<MindNode>[] = []): MindNode[] {
  const base: MindNode[] = [
    makeNode({ id: "root", parentId: null, sortIndex: 0, text: "根" }),
    makeNode({ id: "a", parentId: "root", sortIndex: 0, text: "分支" }),
    makeNode({ id: "a1", parentId: "a", sortIndex: 0, text: "叶一" }),
    makeNode({ id: "a2", parentId: "a", sortIndex: 1, text: "叶二" }),
    makeNode({ id: "b", parentId: "root", sortIndex: 1, text: "另一支" }),
  ];
  return base.map((node) => {
    const patch = overrides.find((item) => item.id === node.id);
    return patch ? makeNode({ ...node, ...patch }) : node;
  });
}

function context(nodes: MindNode[]) {
  return { tree: buildMindTree(nodes), layout: layoutMindMap(nodes) };
}

function positions(layout: ReturnType<typeof layoutMindMap>) {
  const map = new Map<string, { x: number; y: number }>();
  for (const node of layout.nodes) map.set(node.id, { x: node.x, y: node.y });
  return map;
}

describe("格点吸附", () => {
  it("按 24 取整：正数四舍五入、负数也对称", () => {
    expect(GRID_SIZE).toBe(24);
    expect(snapToGrid(0)).toBe(0);
    expect(snapToGrid(11)).toBe(0);
    expect(snapToGrid(13)).toBe(24);
    expect(snapToGrid(220)).toBe(216);
    expect(snapToGrid(-13)).toBe(-24);
    expect(snapToGrid(-11)).toBe(0);
  });

  it("多选平移只对齐锚点，其余节点共用同一个位移（相对位置不变）", () => {
    const delta = snapDragDelta({ x: 100, y: 100 }, { x: 13, y: -9 }, true);
    // 锚点落到 (120, 96) → 位移 (20, -4)
    expect(delta).toEqual({ x: 20, y: -4 });
    // 关闭吸附时原样返回
    expect(snapDragDelta({ x: 100, y: 100 }, { x: 13, y: -9 }, false)).toEqual({ x: 13, y: -9 });
  });
});

describe("拖动：默认只动自己", () => {
  it("被拖节点移动，子节点坐标一个像素都不变", () => {
    const nodes = buildSample();
    const { tree, layout } = context(nodes);
    const before = positions(layout);
    const moves = planDragMoves({
      tree,
      layout,
      anchorId: "a",
      delta: { x: 40, y: 24 },
      mode: "self",
    });
    const byId = new Map(moves.map((move) => [move.id, move]));

    expect(byId.get("a")).toMatchObject({
      x: Math.round(before.get("a")!.x + 40),
      y: Math.round(before.get("a")!.y + 24),
      pinned: true,
    });
    // 直接子节点：坐标不变，但一起被固定住（冻结现状，后续布局不会再拉走）
    expect(byId.get("a1")).toMatchObject({ x: Math.round(before.get("a1")!.x), y: Math.round(before.get("a1")!.y), pinned: true });
    expect(byId.get("a2")).toMatchObject({ x: Math.round(before.get("a2")!.x), y: Math.round(before.get("a2")!.y), pinned: true });
    // 孙节点以下 / 兄弟节点根本不在写入计划里
    expect(byId.has("b")).toBe(false);
    expect(byId.has("root")).toBe(false);
  });

  it("与「子节点以前被单独拖过」无关：已固定的子节点同样原地不动", () => {
    const nodes = buildSample([{ id: "a1", x: 500, y: 300, pinned: true }]);
    const { tree, layout } = context(nodes);
    expect(layout.byId.get("a1")).toMatchObject({ x: 500, y: 300, pinned: true });

    const moves = planDragMoves({ tree, layout, anchorId: "a", delta: { x: 60, y: 12 }, mode: "self" });
    const a1 = moves.find((move) => move.id === "a1")!;
    expect(a1).toMatchObject({ x: 500, y: 300, pinned: true });
  });

  it("开启吸附时落点落在 24 的倍数上", () => {
    const nodes = buildSample();
    const { tree, layout } = context(nodes);
    const moves = planDragMoves({
      tree,
      layout,
      anchorId: "a",
      delta: { x: 37, y: 11 },
      mode: "self",
      snap: true,
    });
    const a = moves.find((move) => move.id === "a")!;
    expect(a.x % GRID_SIZE).toBe(0);
    expect(a.y % GRID_SIZE).toBe(0);
  });

  it("关闭吸附时不改落点（不会被悄悄取整到格点）", () => {
    const nodes = buildSample();
    const { tree, layout } = context(nodes);
    const before = positions(layout);
    const moves = planDragMoves({ tree, layout, anchorId: "a", delta: { x: 7, y: 5 }, mode: "self" });
    const a = moves.find((move) => move.id === "a")!;
    expect(a.x).toBe(Math.round(before.get("a")!.x + 7));
    expect(a.y).toBe(Math.round(before.get("a")!.y + 5));
  });
});

describe("拖动：Shift 动整棵子树", () => {
  it("所有后代都移动同样的 delta，相对位置不变", () => {
    const nodes = buildSample();
    const { tree, layout } = context(nodes);
    const before = positions(layout);
    const delta = { x: 48, y: -24 };
    const moves = planDragMoves({ tree, layout, anchorId: "a", delta, mode: "subtree" });
    const byId = new Map(moves.map((move) => [move.id, move]));

    expect([...byId.keys()].sort()).toEqual(["a", "a1", "a2"]);
    for (const id of ["a", "a1", "a2"]) {
      const start = before.get(id)!;
      expect(byId.get(id)).toMatchObject({
        x: Math.round(start.x + delta.x),
        y: Math.round(start.y + delta.y),
        pinned: true,
      });
    }
    // 相对位置严格保持
    expect(byId.get("a1")!.x - byId.get("a")!.x).toBe(Math.round(before.get("a1")!.x - before.get("a")!.x));
    expect(byId.get("a2")!.y - byId.get("a1")!.y).toBe(Math.round(before.get("a2")!.y - before.get("a1")!.y));
    expect(byId.has("b")).toBe(false);
  });

  it("子树里已单独固定过的节点也照样跟着走（语义与历史无关）", () => {
    const nodes = buildSample([{ id: "a2", x: 800, y: 400, pinned: true }]);
    const { tree, layout } = context(nodes);
    const moves = planDragMoves({ tree, layout, anchorId: "a", delta: { x: 24, y: 24 }, mode: "subtree" });
    const a2 = moves.find((move) => move.id === "a2")!;
    expect(a2).toMatchObject({ x: 824, y: 424, pinned: true });
  });

  it("子树成员集合 = 先序去重的全部后代", () => {
    const nodes = buildSample();
    const tree = buildMindTree(nodes);
    expect(dragGroupIds(tree, "a", "subtree")).toEqual(["a", "a1", "a2"]);
    expect(dragGroupIds(tree, "a", "self")).toEqual(["a"]);
    expect(dragGroupIds(tree, "a", "group", ["a", "a1"])).toEqual(["a", "a1", "a2"]);
  });
});

describe("框选与多选平移", () => {
  it("框选矩形规范化（任意方向拉框都得到左上角 + 正尺寸）", () => {
    expect(normalizeRect({ x: 100, y: 50 }, { x: 40, y: 90 })).toEqual({
      left: 40,
      top: 50,
      width: 60,
      height: 40,
    });
  });

  it("只有完整落在框内的节点被选中（父节点贴边不会被误选）", () => {
    const rects = [
      { id: "a", left: 0, top: 0, width: 100, height: 40 },
      { id: "b", left: 120, top: 60, width: 100, height: 40 },
      { id: "c", left: 400, top: 400, width: 40, height: 40 },
      // 只压到框的左边一点点：不算选中
      { id: "edge", left: 80, top: 20, width: 100, height: 40 },
    ];
    const rect = normalizeRect({ x: 100, y: 50 }, { x: 240, y: 110 });
    expect(nodesInRect(rects, rect)).toEqual(["b"]);
  });

  it("Shift 加选 / 再点一次取消", () => {
    expect(toggleSelected([], "a")).toEqual(["a"]);
    expect(toggleSelected(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleSelected(["a", "b"], "a")).toEqual(["b"]);
    expect(mergeSelection(["a"], ["b", "a", "c"])).toEqual(["a", "b", "c"]);
  });

  it("多选拖动 = 各选中节点子树的并集，按同一 delta 平移且不重复移动", () => {
    const nodes = buildSample();
    const { tree, layout } = context(nodes);
    const before = positions(layout);
    const moves = planDragMoves({
      tree,
      layout,
      anchorId: "a1",
      delta: { x: 24, y: 24 },
      mode: "group",
      selection: ["a", "a1"],
    });
    const ids = moves.map((move) => move.id).sort();
    expect(ids).toEqual(["a", "a1", "a2"]);
    for (const move of moves) {
      const start = before.get(move.id)!;
      expect(move).toMatchObject({ x: Math.round(start.x + 24), y: Math.round(start.y + 24) });
    }
  });

  it("拖动过程中的临时位置与落库位移一致（松手不跳）", () => {
    const nodes = buildSample();
    const { tree, layout } = context(nodes);
    const delta = snapDragDelta({ x: layout.byId.get("a")!.x, y: layout.byId.get("a")!.y }, { x: 37, y: 11 }, true);
    const painted = translateNodes(layout, dragGroupIds(tree, "a", "subtree"), delta);
    const moves = planDragMoves({ tree, layout, anchorId: "a", delta, mode: "subtree" });
    for (const move of moves) {
      expect(painted.get(move.id)).toEqual({ x: move.x, y: move.y });
    }
  });
});

describe("整理：就近吸附", () => {
  it("每个节点吸到最近的格点，位移不超过一个格子", () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0, text: "根" }),
      makeNode({ id: "a", parentId: "root", sortIndex: 0, x: 301, y: 205, pinned: true }),
      makeNode({ id: "a1", parentId: "a", sortIndex: 0, x: 523, y: 301, pinned: true }),
      makeNode({ id: "b", parentId: "root", sortIndex: 1, x: -47, y: 61, pinned: true }),
    ];
    const { layout } = context(nodes);
    const moves = planTidyMoves(layout);
    expect(moves.length).toBeGreaterThan(0);
    for (const move of moves) {
      // 负数取模会得到 -0，用绝对值判「是不是 24 的倍数」
      expect(Math.abs(move.x % GRID_SIZE)).toBe(0);
      expect(Math.abs(move.y % GRID_SIZE)).toBe(0);
      expect(move.pinned).toBe(true);
    }
    expect(maxTidyDisplacement(moves, layout)).toBeLessThanOrEqual(GRID_SIZE);
  });

  it("不重排：纵向顺序不变，兄弟不会被拉开等距", () => {
    const nodes = buildSample([
      { id: "a", x: 301, y: 205, pinned: true },
      { id: "b", x: -47, y: 61, pinned: true },
    ]);
    const { layout } = context(nodes);
    const before = new Map(layout.nodes.map((node) => [node.id, { x: node.x, y: node.y }]));
    const moves = planTidyMoves(layout);
    expect(keepsVerticalOrder(moves, layout)).toBe(true);
    // 只吸附，不改变相对纵向间距的量级（差值变化 ≤ 一个格子）
    const a = moves.find((move) => move.id === "a")!;
    const b = moves.find((move) => move.id === "b")!;
    const gapBefore = before.get("b")!.y - before.get("a")!.y;
    expect(Math.abs(b.y - a.y - gapBefore)).toBeLessThanOrEqual(2 * GRID_SIZE);
  });

  it("本来就在同一列附近的兄弟会被收拢到同一条网格列", () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0 }),
      makeNode({ id: "a", parentId: "root", sortIndex: 0, x: 311, y: 100, pinned: true }),
      makeNode({ id: "b", parentId: "root", sortIndex: 1, x: 303, y: 200, pinned: true }),
    ];
    const { layout } = context(nodes);
    const moves = planTidyMoves(layout);
    const a = moves.find((move) => move.id === "a")!;
    const b = moves.find((move) => move.id === "b")!;
    expect(a.x).toBe(b.x);
    expect(a.x % GRID_SIZE).toBe(0);
  });

  it("已经整齐且固定的节点不产生写入（整理可以重复点）", () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0, x: 0, y: 0, pinned: true }),
      makeNode({ id: "a", parentId: "root", sortIndex: 0, x: 216, y: 96, pinned: true }),
    ];
    const { layout } = context(nodes);
    expect(planTidyMoves(layout)).toEqual([]);
  });
});

describe("pinned 迁移规划", () => {
  it("旧数据里 x/y 非 0 的视为 true，0/0 保持未固定", () => {
    const legacy = [
      makeNode({ id: "moved", parentId: null, x: 120, y: -48 }),
      makeNode({ id: "idle", parentId: null, x: 0, y: 0 }),
      makeNode({ id: "origin-pinned", parentId: null, x: 0, y: 0, pinned: true }),
    ];
    // 模拟迁移前的行：字段不存在
    const rows = legacy.map((node) => {
      if (node.id === "origin-pinned") return node;
      const copy: Record<string, unknown> = { ...node };
      delete copy.pinned;
      return copy as unknown as MindNode;
    });
    const planned = planPinnedMigration(rows);
    expect(planned.map((node) => node.id)).toEqual(["moved"]);
    expect(planned[0]!.pinned).toBe(true);
  });
});
