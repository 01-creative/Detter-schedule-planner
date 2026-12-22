import { describe, expect, it } from "vitest";
import { MindNodeSchema } from "../../entities.ts";
import {
  CommandError,
  mindmapMoveNodes,
  snapshotFrom,
  type CommandContext,
  type CommandSnapshot,
} from "../index.ts";

/**
 * `mindmap.move-nodes` 的纯函数单测。
 *
 * 这条命令承接三种批量写入：拖动（只动自己 / 整棵子树 / 多选）、整理、撤销整理。
 * 落库行为（Dexie / SQLite 两侧）由 apps/web 的等价性测试覆盖，这里只测 plan()。
 */

const NOW = new Date(2026, 11, 14, 10, 0, 0).getTime();

function makeCtx(snapshot: CommandSnapshot = snapshotFrom({})): CommandContext {
  let counter = 0;
  return {
    now: NOW,
    deviceId: "dev-test",
    newId: () => `generated-${(counter += 1)}`,
    snapshot,
  };
}

function nodeRow(overrides: Record<string, unknown> = {}) {
  return MindNodeSchema.parse({
    id: "node-1",
    mapId: "map-1",
    parentId: null,
    text: "根",
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    ...overrides,
  });
}

describe("mindmap.move-nodes", () => {
  it("批量写坐标：每个节点一条 patch，坐标取整、pinned 默认 true", () => {
    const snapshot = snapshotFrom({
      mindNode: [nodeRow({ id: "a" }), nodeRow({ id: "b", x: 10, y: 20, pinned: false })],
    });
    const plan = mindmapMoveNodes.run(
      {
        mapId: "map-1",
        moves: [
          { id: "a", x: 120.4, y: -48.6 },
          { id: "b", x: 216, y: 96 },
        ],
      },
      makeCtx(snapshot),
    );

    expect(plan.ops).toHaveLength(2);
    expect(plan.ops[0]).toMatchObject({
      kind: "patch",
      entity: "mindNode",
      id: "a",
      data: { x: 120, y: -49, pinned: true },
    });
    expect(plan.ops[1]).toMatchObject({ id: "b", data: { x: 216, y: 96, pinned: true } });
  });

  it("撤销整理：显式传 pinned=false 时按调用方给的值写（不会强制固定）", () => {
    const snapshot = snapshotFrom({ mindNode: [nodeRow({ id: "a", x: 24, y: 24, pinned: true })] });
    const plan = mindmapMoveNodes.run(
      { mapId: "map-1", moves: [{ id: "a", x: 0, y: 0, pinned: false }] },
      makeCtx(snapshot),
    );
    expect(plan.ops[0]!.data).toMatchObject({ x: 0, y: 0, pinned: false });
  });

  it("软偏移 / 硬固定 / 侧向字段随命令一起落库", () => {
    const snapshot = snapshotFrom({ mindNode: [nodeRow({ id: "a" })] });
    const plan = mindmapMoveNodes.run(
      {
        mapId: "map-1",
        moves: [
          {
            id: "a",
            x: 48,
            y: 72,
            pinned: false,
            locked: false,
            offsetX: 12,
            offsetY: -8,
            side: -1,
          },
        ],
      },
      makeCtx(snapshot),
    );
    expect(plan.ops[0]!.data).toMatchObject({
      x: 48,
      y: 72,
      pinned: false,
      locked: false,
      offsetX: 12,
      offsetY: -8,
      side: -1,
    });
  });

  it("同一个 id 出现多次：以最后一条为准（多选时父子子树会重叠）", () => {
    const snapshot = snapshotFrom({ mindNode: [nodeRow({ id: "a" })] });
    const plan = mindmapMoveNodes.run(
      {
        mapId: "map-1",
        moves: [
          { id: "a", x: 24, y: 24 },
          { id: "a", x: 48, y: 48 },
        ],
      },
      makeCtx(snapshot),
    );
    expect(plan.ops).toHaveLength(1);
    expect(plan.ops[0]!.data).toMatchObject({ x: 48, y: 48 });
  });

  it("节点不属于这张导图 → validation_error", () => {
    const snapshot = snapshotFrom({ mindNode: [nodeRow({ id: "a", mapId: "map-2" })] });
    expect(() =>
      mindmapMoveNodes.run({ mapId: "map-1", moves: [{ id: "a", x: 0, y: 0 }] }, makeCtx(snapshot)),
    ).toThrow(expect.objectContaining({ code: "validation_error" }));
  });

  it("节点不存在（或已删除）→ not_found", () => {
    expect(() =>
      mindmapMoveNodes.run({ moves: [{ id: "ghost", x: 0, y: 0 }] }, makeCtx(snapshotFrom({}))),
    ).toThrow(expect.objectContaining({ code: "not_found" }));

    const deleted = snapshotFrom({
      mindNode: [nodeRow({ id: "a", deletedAt: NOW - 1 })],
    });
    expect(() =>
      mindmapMoveNodes.run({ moves: [{ id: "a", x: 0, y: 0 }] }, makeCtx(deleted)),
    ).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("空列表 / 坐标非有限数 → validation_error", () => {
    expect(() => mindmapMoveNodes.run({ moves: [] }, makeCtx())).toThrow(CommandError);
    expect(() =>
      mindmapMoveNodes.run({ moves: [{ id: "a", x: Number.NaN, y: 0 }] }, makeCtx()),
    ).toThrow(CommandError);
  });

  it("超过 500 条 → validation_error（与同步批次上限对齐）", () => {
    const moves = Array.from({ length: 501 }, (_, index) => ({ id: `n${index}`, x: 0, y: 0 }));
    expect(() => mindmapMoveNodes.run({ moves }, makeCtx())).toThrow(CommandError);
  });
});
