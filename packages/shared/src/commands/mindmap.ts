import { z } from "zod";
import { CommandError, defineCommand, requireAlive, type CommandPlan } from "./plan.ts";

/**
 * 思维导图的写命令。
 *
 * 只有一个动作：**批量移动节点**。默认拖动（只动自己）、Shift 拖动（整棵子树）、
 * 框选多选平移、一键整理、撤销整理，本质上都是「把一批节点摆到一组新坐标」，
 * 因此共用同一条命令——批量写天然是一个事务，撤销也只需要把同一批 id 写回旧值。
 *
 * 为什么不做成「拖动一次写一条」：一次拖动可能动整棵子树（几十个节点），
 * 逐条走 repo 会产生几十个独立事务与几十条 outbox，中途失败就是半棵树错位。
 */

/** 一次最多移动多少个节点：与同步批次的 500 条上限对齐。 */
export const MINDMAP_MOVE_LIMIT = 500;

const moveSchema = z.object({
  id: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  /** 旧字段：落库后是否固定；新调用方用 locked / offsetX / offsetY */
  pinned: z.boolean().default(true),
  /** 硬固定：位置用 x/y 绝对坐标 */
  locked: z.boolean().optional(),
  /** 软偏移：相对自动布局基准的位移 */
  offsetX: z.number().finite().optional(),
  offsetY: z.number().finite().optional(),
  /** 根节点直接子节点 / 任意节点的左右侧 */
  side: z
    .union([z.literal(-1), z.literal(1)])
    .nullable()
    .optional(),
  /** 改父级（重挂） */
  parentId: z.string().nullable().optional(),
  sortIndex: z.number().optional(),
});

export const mindmapMoveNodes = defineCommand({
  name: "mindmap.move-nodes",
  summary: "批量设置导图节点的坐标与固定状态（拖动、整理、撤销整理共用）。",
  input: z.object({
    /** 给了就校验「这些节点都属于这张图」，避免跨图误写 */
    mapId: z.string().min(1).optional(),
    moves: z.array(moveSchema).min(1).max(MINDMAP_MOVE_LIMIT),
  }),
  reads: (input) => input.moves.map((move) => ({ entity: "mindNode" as const, id: move.id })),
  plan(input, ctx): CommandPlan {
    // 同一个 id 出现多次时以最后一条为准：框选时父子都被选中，子树并集里会重复
    const byId = new Map<
      string,
      {
        id: string;
        x: number;
        y: number;
        pinned: boolean;
        locked?: boolean;
        offsetX?: number;
        offsetY?: number;
        side?: 1 | -1 | null;
        parentId?: string | null;
        sortIndex?: number;
      }
    >();
    for (const move of input.moves) byId.set(move.id, move);

    const ops: CommandPlan["ops"] = [];
    for (const move of byId.values()) {
      const row = requireAlive(ctx, "mindNode", move.id, "节点不存在或已删除");
      if (input.mapId !== undefined && row.mapId !== input.mapId) {
        throw CommandError.validation("节点不属于这张导图", "moves");
      }
      const data: Record<string, unknown> = {
        // 坐标取整：画布坐标是像素，浮点噪声会让「吸附到 24」的断言看起来随机失败
        x: Math.round(move.x),
        y: Math.round(move.y),
        pinned: move.pinned,
      };
      if (move.locked !== undefined) data.locked = move.locked;
      if (move.offsetX !== undefined) data.offsetX = move.offsetX;
      if (move.offsetY !== undefined) data.offsetY = move.offsetY;
      if (move.side !== undefined) data.side = move.side;
      if (move.parentId !== undefined) data.parentId = move.parentId;
      if (move.sortIndex !== undefined) data.sortIndex = move.sortIndex;
      ops.push({
        kind: "patch",
        entity: "mindNode",
        id: move.id,
        data,
      });
    }
    return { ops, effects: [] };
  },
});
