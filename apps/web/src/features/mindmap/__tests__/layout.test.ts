import { describe, expect, it } from "vitest";
import { MindNodeSchema } from "@detter/shared";
import type { MindNode } from "@detter/shared";
import {
  NODE_META_HEIGHT,
  NODE_PAD_X,
  X_GAP,
  Y_GAP,
  cullLayout,
  edgePath,
  estimateNodeSize,
  layoutMindMap,
  isEdgeSelected,
} from "../layout";

/**
 * 布局是纯计算，但如果算错，表现是「连线接到空气里」「拖过之后节点乱飞」，
 * 靠肉眼排查非常低效。所以这里把节点边界的量级、层级间距、折叠、裁剪都钉死。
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

/** 根 + 两个子节点（右 / 左）+ 一个孙节点 */
function buildSample(): MindNode[] {
  return [
    makeNode({ id: "root", text: "目标", parentId: null, sortIndex: 0 }),
    makeNode({ id: "r1", text: "子一", parentId: "root", sortIndex: 0 }),
    makeNode({ id: "l1", text: "子二", parentId: "root", sortIndex: 1 }),
    makeNode({ id: "r1a", text: "孙", parentId: "r1", sortIndex: 0 }),
  ];
}

describe("estimateNodeSize", () => {
  it("宽度随文字增长但夹在 112–200 之间，高度按行数算", () => {
    const short = estimateNodeSize("短");
    const long = estimateNodeSize("这是一个非常非常长的节点标题用来触发换行和行数上限的计算逻辑");
    expect(short.width).toBeGreaterThanOrEqual(112);
    expect(long.width).toBeLessThanOrEqual(200);
    expect(long.height).toBeGreaterThan(short.height);
    // 4 行封顶：120 字符也不会无限变高
    expect(long.height).toBeLessThanOrEqual(4 * 20 + 18 + 2);
  });

  it("带引用条的节点要高出 20px（18 + 2）", () => {
    expect(estimateNodeSize("任务", { chip: true }).height - estimateNodeSize("任务").height).toBe(
      20,
    );
  });

  it("换行符按实际行数计高，不把多行文字当成一行", () => {
    const one = estimateNodeSize("第一行");
    const two = estimateNodeSize("第一行\n第二行");
    expect(two.height - one.height).toBe(20);
  });

  it("中英数字混排（阅读准确率达到80%）不再把第二行挤出卡片", () => {
    const size = estimateNodeSize("阅读准确率达到80%");
    const available = size.width - NODE_PAD_X * 2 - 2;
    // Chromium 实测这行文字宽约 126.4px；旧估算只有 148px 宽（内容区 122px）会折行
    expect(available).toBeGreaterThanOrEqual(126.5);
  });
});

describe("左右树布局", () => {
  it("根在中间，depth → x：右侧 +220，左侧 -220 - 宽度", () => {
    const layout = layoutMindMap(buildSample());
    const root = layout.byId.get("root")!;
    const right = layout.byId.get("r1")!;
    const left = layout.byId.get("l1")!;

    expect(root.x).toBeCloseTo(-root.width / 2, 5);
    expect(right.x).toBe(220);
    expect(right.x - root.x).toBeGreaterThan(0);
    expect(left.x).toBe(-X_GAP - left.width);
    expect(right.side).toBe(1);
    expect(left.side).toBe(-1);
    // 二级节点在二级层上
    expect(layout.byId.get("r1a")!.x).toBe(2 * X_GAP);
  });

  it("纵向：兄弟间距 ≥ 64，父节点居中于首尾子节点", () => {
    const layout = layoutMindMap(buildSample());
    const right = layout.byId.get("r1")!;
    const left = layout.byId.get("l1")!;
    const root = layout.byId.get("root")!;

    expect(left.row - right.row).toBe(1);
    expect(left.y - right.y).toBeGreaterThanOrEqual(Y_GAP);
    expect(root.row).toBeCloseTo((right.row + left.row) / 2, 5);
    // 父节点的纵向中心落在首尾子节点的中心之间
    expect(root.y + root.height / 2).toBeCloseTo(
      (right.y + right.height / 2 + left.y + left.height / 2) / 2,
      5,
    );
  });

  it("先序输出：父节点一定排在子节点前面", () => {
    const layout = layoutMindMap(buildSample());
    const order = layout.nodes.map((node) => node.id);
    expect(order).toEqual(["root", "r1", "r1a", "l1"]);
  });

  it("折叠的节点不为子树占行：收起后布局里只剩自己", () => {
    const nodes = buildSample();
    nodes[0] = makeNode({
      id: "root",
      text: "目标",
      parentId: null,
      sortIndex: 0,
      collapsed: true,
    });
    const layout = layoutMindMap(nodes);
    expect(layout.nodes.map((node) => node.id)).toEqual(["root"]);
    expect(layout.edges).toHaveLength(0);
    expect(layout.byId.get("root")!.childCount).toBe(2);
    expect(layout.byId.get("root")!.collapsed).toBe(true);
  });
});

describe("手动位置（pinned）", () => {
  it("pinned 节点用库里的坐标，子节点不再跟着平移", () => {
    const baseline = layoutMindMap(buildSample());
    const nodes = buildSample();
    nodes[1] = makeNode({
      id: "r1",
      text: "子一",
      parentId: "root",
      sortIndex: 0,
      x: 500,
      y: 100,
      pinned: true,
    });
    const layout = layoutMindMap(nodes);
    const r1 = layout.byId.get("r1")!;
    const grandchild = layout.byId.get("r1a")!;

    expect(r1.pinned).toBe(true);
    expect(r1.x).toBe(500);
    expect(r1.y).toBe(100);
    // 孙节点没有被拖过：它留在结构位置上，绝不继承父节点的位移。
    // （旧实现会让子树整体跟着平移，正是用户说的「两种行为混在一张图里」。）
    expect(grandchild.x).toBeCloseTo(baseline.byId.get("r1a")!.x, 5);
    expect(grandchild.y).toBeCloseTo(baseline.byId.get("r1a")!.y, 5);
    expect(grandchild.pinned).toBe(false);
  });

  it("固定在原点 (0,0) 也生效：pinned=true 时不会被布局拉走", () => {
    const nodes = buildSample();
    nodes[1] = makeNode({
      id: "r1",
      text: "子一",
      parentId: "root",
      sortIndex: 0,
      x: 0,
      y: 0,
      pinned: true,
    });
    const layout = layoutMindMap(nodes);
    expect(layout.byId.get("r1")).toMatchObject({ x: 0, y: 0, pinned: true });
  });

  it("pinned=false 时即使 x/y 非 0 也交给自动布局（显式字段优先）", () => {
    const nodes = buildSample();
    nodes[1] = makeNode({
      id: "r1",
      text: "子一",
      parentId: "root",
      sortIndex: 0,
      x: 500,
      y: 100,
      pinned: false,
    });
    const layout = layoutMindMap(nodes);
    expect(layout.byId.get("r1")!.pinned).toBe(false);
    expect(layout.byId.get("r1")!.x).toBe(X_GAP);
  });

  it("迁移前的行没有 pinned 字段：沿用 x/y 非 0 的旧推断", () => {
    const nodes = buildSample();
    // 迁移前的行：字段不存在（Dexie 读出来是 undefined），用 Record 模拟
    const legacy: Record<string, unknown> = { ...nodes[1]!, x: 500, y: 100 };
    delete legacy.pinned;
    const layout = layoutMindMap([nodes[0]!, legacy as unknown as MindNode, nodes[2]!, nodes[3]!]);
    expect(layout.byId.get("r1")).toMatchObject({ pinned: true, x: 500, y: 100 });
  });

  it("软偏移：位置 = 自动布局基准 + offset，结构变化时基准重算、偏移保留", () => {
    const base = layoutMindMap(buildSample());
    const nodes = buildSample();
    nodes[1] = makeNode({
      id: "r1",
      text: "子一",
      parentId: "root",
      sortIndex: 0,
      offsetX: 40,
      offsetY: -12,
    });
    const layout = layoutMindMap(nodes);
    expect(layout.byId.get("r1")).toMatchObject({
      x: base.byId.get("r1")!.x + 40,
      y: base.byId.get("r1")!.y - 12,
      baseX: base.byId.get("r1")!.x,
      baseY: base.byId.get("r1")!.y,
      pinned: false,
      locked: false,
    });
    // 结构坐标不应用偏移，供软偏移换算使用
    const structural = layoutMindMap(nodes, { structuralOnly: true });
    expect(structural.byId.get("r1")).toMatchObject({
      x: base.byId.get("r1")!.x,
      y: base.byId.get("r1")!.y,
    });
  });

  it("locked=true 是硬固定：忽略 offset，直接用 x/y", () => {
    const nodes = buildSample();
    nodes[1] = makeNode({
      id: "r1",
      text: "子一",
      parentId: "root",
      sortIndex: 0,
      x: 500,
      y: 100,
      offsetX: 40,
      offsetY: 24,
      locked: true,
    });
    const layout = layoutMindMap(nodes);
    expect(layout.byId.get("r1")).toMatchObject({ x: 500, y: 100, locked: true });
  });

  it("带备注 / 计划用时的节点多出预览条高度", () => {
    const plain = estimateNodeSize("节点");
    const withMeta = estimateNodeSize("节点", { meta: true });
    expect(withMeta.height).toBe(plain.height + NODE_META_HEIGHT);
  });
});

describe("连线", () => {
  it("右侧子节点：从父节点右边缘连到子节点左边缘的贝塞尔曲线", () => {
    const layout = layoutMindMap(buildSample());
    const edge = layout.edges.find((item) => item.toId === "r1")!;
    const parent = layout.byId.get("root")!;
    const child = layout.byId.get("r1")!;
    const expected = edgePath(parent, child);
    expect(edge.path).toBe(expected);
    expect(
      edge.path.startsWith(`M ${parent.x + parent.width} ${parent.y + parent.height / 2}`),
    ).toBe(true);
    expect(edge.path.endsWith(`${child.x} ${child.y + child.height / 2}`)).toBe(true);
    expect(edge.path).toContain("C");
  });

  it("左侧子节点从父节点左边缘连出，方向相反", () => {
    const layout = layoutMindMap(buildSample());
    const edge = layout.edges.find((item) => item.toId === "l1")!;
    const parent = layout.byId.get("root")!;
    expect(edge.path.startsWith(`M ${parent.x} `)).toBe(true);
  });

  it("选中节点相邻的连线高亮，其它不受影响", () => {
    const layout = layoutMindMap(buildSample());
    const edge = layout.edges.find((item) => item.toId === "r1")!;
    expect(isEdgeSelected(edge, "root")).toBe(true);
    expect(isEdgeSelected(edge, "l1")).toBe(false);
    expect(isEdgeSelected(edge, null)).toBe(false);
  });
});

describe("视口裁剪", () => {
  it("视口外的节点不渲染，±400 的余量内仍然渲染", () => {
    const nodes = [
      makeNode({ id: "root", text: "根", parentId: null, sortIndex: 0 }),
      makeNode({
        id: "near",
        text: "近",
        parentId: "root",
        sortIndex: 0,
        x: 1100,
        y: 0,
        pinned: true,
      }),
      makeNode({
        id: "farParent",
        text: "远分支",
        parentId: "root",
        sortIndex: 2,
        x: 6000,
        y: 3000,
        pinned: true,
      }),
      makeNode({
        id: "farChild",
        text: "远的子",
        parentId: "farParent",
        sortIndex: 0,
        x: 6220,
        y: 3000,
        pinned: true,
      }),
    ];
    const layout = layoutMindMap(nodes);
    const camera = { x: 0, y: 0, zoom: 1 };
    const culled = cullLayout(layout, camera, { width: 800, height: 600 }, 400);
    const ids = culled.nodes.map((node) => node.id);
    expect(ids).toContain("root");
    expect(ids).toContain("near");
    expect(ids).not.toContain("farParent");
    expect(ids).not.toContain("farChild");
    // 跨过视口的线仍要画（否则会看到「节点在、线断了」），两端都在视口外的线跳过
    expect(culled.edgeIds).toContain("root:farParent");
    expect(culled.edgeIds).not.toContain("farParent:farChild");
  });

  it("缩放后可见集合变大；签名只在集合变化时变", () => {
    const nodes = [
      makeNode({ id: "root", text: "根", parentId: null, sortIndex: 0 }),
      makeNode({ id: "a", text: "甲", parentId: "root", sortIndex: 0 }),
      makeNode({
        id: "b",
        text: "乙",
        parentId: "root",
        sortIndex: 2,
        x: 1200,
        y: 0,
        pinned: true,
      }),
    ];
    const layout = layoutMindMap(nodes);
    const at1 = cullLayout(layout, { x: 0, y: 0, zoom: 1 }, { width: 400, height: 300 }, 100);
    const at025 = cullLayout(layout, { x: 0, y: 0, zoom: 0.25 }, { width: 400, height: 300 }, 100);
    expect(at1.nodeIds).not.toContain("b");
    expect(at025.nodeIds).toContain("b");
    expect(at1.signature).not.toBe(at025.signature);
  });
});
