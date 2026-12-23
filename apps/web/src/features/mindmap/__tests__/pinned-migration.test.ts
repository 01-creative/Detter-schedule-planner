import { describe, expect, it } from "vitest";
import { MindNodeSchema } from "@detter/shared";
import type { MindNode } from "@detter/shared";
import { layoutMindMap } from "../layout";
import { PINNED_VERSION, runPinnedMigration } from "../pinned-migration";

function makeNode(patch: Partial<MindNode> & { id: string }): MindNode {
  return MindNodeSchema.parse({
    mapId: "map-1",
    text: patch.id,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  });
}

describe("位置模型迁移（pinned → 软偏移）", () => {
  it("真正缺字段的旧行（没有 pinned/locked/offset）也能迁移", async () => {
    const root = makeNode({ id: "root", parentId: null, sortIndex: 0 });
    const legacy = makeNode({
      id: "legacy",
      parentId: "root",
      sortIndex: 0,
      x: 300,
      y: 120,
    });
    const raw: Record<string, unknown> = { ...legacy };
    delete raw.pinned;
    delete raw.locked;
    delete raw.offsetX;
    delete raw.offsetY;
    delete raw.notes;
    delete raw.estimateMin;
    const written: MindNode[] = [];

    await runPinnedMigration({
      readVersion: async () => null,
      loadAliveNodes: async () => [root, raw as unknown as MindNode],
      writeNode: async (node) => {
        written.push(node);
      },
      writeVersion: async () => undefined,
    });

    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ id: "legacy", pinned: false });
    expect(written[0]!.offsetX).toBeTypeOf("number");
    expect(written[0]!.offsetY).toBeTypeOf("number");
  });

  it("旧 pinned 节点保留当前绝对位置并换算成 offset，硬固定节点不动", async () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0 }),
      makeNode({
        id: "legacy",
        parentId: "root",
        sortIndex: 0,
        x: 500,
        y: 100,
        pinned: true,
      }),
      makeNode({
        id: "locked",
        parentId: "root",
        sortIndex: 1,
        x: 700,
        y: 200,
        pinned: true,
        locked: true,
      }),
    ];
    const base = layoutMindMap(nodes, { structuralOnly: true });
    const written: MindNode[] = [];
    let versionWritten = false;

    const result = await runPinnedMigration({
      readVersion: async () => null,
      loadAliveNodes: async () => nodes,
      writeNode: async (node) => {
        written.push(node);
      },
      writeVersion: async () => {
        versionWritten = true;
      },
    });

    expect(result).toEqual({ skipped: false, migrated: 1 });
    expect(versionWritten).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      id: "legacy",
      pinned: false,
      offsetX: 500 - base.byId.get("legacy")!.baseX,
      offsetY: 100 - base.byId.get("legacy")!.baseY,
    });
    expect(written[0]!.locked).toBe(false);
  });

  it("版本已是最新且没有旧 pinned 节点时跳过", async () => {
    let loaded = false;
    const result = await runPinnedMigration({
      readVersion: async () => PINNED_VERSION,
      loadAliveNodes: async () => {
        loaded = true;
        return [];
      },
      writeNode: async () => undefined,
      writeVersion: async () => undefined,
    });
    expect(result).toEqual({ skipped: true, migrated: 0 });
    expect(loaded).toBe(true);
  });

  it("旧 pinned 父子节点整支递归对齐：子节点继承新侧并统一使用父偏移", async () => {
    const root = makeNode({ id: "root", parentId: null, sortIndex: 0 });
    const parent = makeNode({
      id: "parent",
      parentId: "root",
      sortIndex: 0,
      x: 500,
      y: 100,
      pinned: true,
      side: -1,
    });
    const child = makeNode({
      id: "child",
      parentId: "parent",
      sortIndex: 0,
      x: 700,
      y: 20,
      pinned: true,
    });
    const grandchild = makeNode({
      id: "grandchild",
      parentId: "child",
      sortIndex: 0,
      offsetX: 999,
      offsetY: 999,
    });
    const written = new Map<string, MindNode>();

    await runPinnedMigration({
      readVersion: async () => null,
      loadAliveNodes: async () => [root, parent, child, grandchild],
      writeNode: async (node) => {
        written.set(node.id, node);
      },
      writeVersion: async () => undefined,
    });

    const migratedParent = written.get("parent")!;
    expect(migratedParent).toMatchObject({ pinned: false, side: -1 });
    expect(written.get("child")).toMatchObject({
      pinned: false,
      side: null,
      offsetX: migratedParent.offsetX,
      offsetY: migratedParent.offsetY,
    });
    expect(written.get("grandchild")).toMatchObject({
      pinned: false,
      side: null,
      offsetX: migratedParent.offsetX,
      offsetY: migratedParent.offsetY,
    });
  });

  it("折叠分支按各自当前折叠状态换算基准：可见节点不漂移，隐藏节点展开后也不漂移", async () => {
    const nodes = [
      makeNode({ id: "root", parentId: null, sortIndex: 0 }),
      makeNode({ id: "folded", parentId: "root", sortIndex: 0, collapsed: true }),
      makeNode({ id: "folded-child", parentId: "folded", sortIndex: 0 }),
      makeNode({
        id: "visible-legacy",
        parentId: "root",
        sortIndex: 1,
        x: 500,
        y: 100,
        pinned: true,
      }),
      makeNode({
        id: "hidden-legacy",
        parentId: "folded",
        sortIndex: 1,
        x: 500,
        y: 200,
        pinned: true,
      }),
    ];
    const currentBase = layoutMindMap(nodes, { structuralOnly: true });
    const unfolded = nodes.map((node) =>
      node.id === "folded" ? { ...node, collapsed: false } : node,
    );
    const unfoldedBase = layoutMindMap(unfolded, { structuralOnly: true });
    const written = new Map<string, MindNode>();

    await runPinnedMigration({
      readVersion: async () => null,
      loadAliveNodes: async () => nodes,
      writeNode: async (node) => {
        written.set(node.id, node);
      },
      writeVersion: async () => undefined,
    });

    expect(written.get("visible-legacy")).toMatchObject({
      offsetX: 500 - currentBase.byId.get("visible-legacy")!.baseX,
      offsetY: 100 - currentBase.byId.get("visible-legacy")!.baseY,
    });
    expect(written.get("hidden-legacy")).toMatchObject({
      offsetX: 500 - unfoldedBase.byId.get("hidden-legacy")!.baseX,
      offsetY: 200 - unfoldedBase.byId.get("hidden-legacy")!.baseY,
    });
  });
});
