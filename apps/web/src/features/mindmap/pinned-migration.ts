import { useEffect, useState } from "react";
import type { MindNode } from "@detter/shared";
import { executeCommand } from "@/commands/executor";
import { db } from "@/db";
import { saveEntity } from "@/db/repo";
import { useSyncStatus } from "@/sync/useSyncStatus";
import { layoutMindMap } from "./layout";

/**
 * 一次性位置模型迁移（本地库）。
 *
 * 旧版把「拖动过」写成 pinned=true，导致手动移动过的节点永远不参与自动布局。
 * 新模型里 pinned 只是迁移标记，locked 才是硬固定；旧 pinned 节点保留当前绝对位置，
 * 换算成「自动布局基准 + offsetX/offsetY」软偏移，之后结构变化时能跟着自动重排。
 *
 * 为什么要跑在客户端而不是只靠服务端 0007：
 * 本地 Dexie 读出来的是原始行，zod 默认值只在写库时补；不迁移的话，旧行在
 * 布局里会一直走「绝对坐标」分支，自动布局永远用不上。
 *
 * 标记放 settings 表（与 quadrant 的坐标迁移同一套做法）：
 *   key = mindmap.pinVersion, value = "pinned-v2"
 * 标记在全部节点写完之后才落库，所以中途失败下次会重跑；只处理
 * `pinned=true 且 locked=false` 的旧节点，重复执行安全。
 */

export const PINNED_VERSION_KEY = "mindmap.pinVersion";
export const PINNED_VERSION = "pinned-v2";

export interface PinnedMigrationDeps {
  readVersion: () => Promise<string | null>;
  loadAliveNodes: () => Promise<MindNode[]>;
  writeNode: (node: MindNode) => Promise<void>;
  writeVersion: () => Promise<void>;
}

export interface PinnedMigrationResult {
  skipped: boolean;
  migrated: number;
}

/** 可注入依赖的执行器：单测用内存实现，生产用 Dexie。 */
export async function runPinnedMigration(
  deps: PinnedMigrationDeps,
): Promise<PinnedMigrationResult> {
  const version = await deps.readVersion();
  if (version === PINNED_VERSION) return { skipped: true, migrated: 0 };

  const nodes = await deps.loadAliveNodes();
  const byMap = new Map<string, MindNode[]>();
  for (const node of nodes) {
    if (node.deletedAt) continue;
    const list = byMap.get(node.mapId);
    if (list) list.push(node);
    else byMap.set(node.mapId, [node]);
  }
  let migrated = 0;
  for (const group of byMap.values()) {
    const byId = new Map(group.map((node) => [node.id, node]));
    const baseCache = new Map<string, ReturnType<typeof layoutMindMap>>();
    for (const node of group) {
      const legacyPinned = node.pinned === undefined ? node.x !== 0 || node.y !== 0 : node.pinned;
      if (!legacyPinned || node.locked) continue;
      /*
       * 基准必须按「当前折叠状态」算：可见节点直接保持当前画面位置；
       * 被折叠祖先藏起来的节点则只展开自己的祖先，避免迁移后展开时位置漂移。
       * 不能简单把所有节点都展开——旁边有折叠分支时，可见节点的基准也会变。
       */
      const expanded = new Set<string>();
      let parentId = node.parentId;
      while (parentId) {
        const parent = byId.get(parentId);
        if (!parent) break;
        if (parent.collapsed) expanded.add(parent.id);
        parentId = parent.parentId;
      }
      const baseNodes =
        expanded.size === 0
          ? group
          : group.map((item) => (expanded.has(item.id) ? { ...item, collapsed: false } : item));
      const cacheKey = [...expanded].sort().join("|");
      let base = baseCache.get(cacheKey);
      if (!base) {
        base = layoutMindMap(baseNodes, { structuralOnly: true });
        baseCache.set(cacheKey, base);
      }
      const baseNode = base.byId.get(node.id);
      if (!baseNode) continue;
      await deps.writeNode({
        ...node,
        pinned: false,
        offsetX: node.x - baseNode.baseX,
        offsetY: node.y - baseNode.baseY,
      });
      migrated += 1;
    }
  }
  await deps.writeVersion();
  return { skipped: false, migrated };
}

/* -------------------------------------------------------------------------- */
/*                               Dexie 接线与 hook                              */
/* -------------------------------------------------------------------------- */

async function readStoredVersion(): Promise<string | null> {
  const rows = await db.settings.where("key").equals(PINNED_VERSION_KEY).toArray();
  const alive = rows.filter((row) => !row.deletedAt).sort((a, b) => b.updatedAt - a.updatedAt);
  const value = alive[0]?.value;
  return typeof value === "string" ? value : null;
}

async function writeStoredVersion(): Promise<void> {
  await saveEntity("setting", {
    id: `setting:${PINNED_VERSION_KEY}`,
    key: PINNED_VERSION_KEY,
    value: PINNED_VERSION,
  });
}

async function migratePinnedStore(): Promise<PinnedMigrationResult> {
  const result = await runPinnedMigration({
    readVersion: readStoredVersion,
    loadAliveNodes: async () => {
      const rows = await db.mindNodes.toArray();
      return rows.filter((row) => !row.deletedAt);
    },
    writeNode: async (node) => {
      // 只写位置字段：避免把迁移期间别人改的文本/删除状态用旧快照覆盖掉
      await executeCommand("mindmap.move-nodes", {
        mapId: node.mapId,
        moves: [
          {
            id: node.id,
            x: node.x,
            y: node.y,
            pinned: false,
            offsetX: node.offsetX,
            offsetY: node.offsetY,
          },
        ],
      });
    },
    writeVersion: writeStoredVersion,
  });
  if (!result.skipped) {
    console.info(`[mindmap] pinned 迁移完成：${result.migrated} 个节点 → ${PINNED_VERSION}`);
  }
  return result;
}

let inFlight: Promise<PinnedMigrationResult> | null = null;

/**
 * 迁移时机：等同步落定（成功 / 离线 / 出错）再跑。
 *
 * 与象限坐标迁移踩过的是同一个坑：新设备刚登录时，页面可能比首次同步更早挂载，
 * 若看到第一批节点就写下版本标记，后面同步下来的旧行永远不会被归一化。
 */
export function usePinnedMigration(): { ready: boolean } {
  const sync = useSyncStatus();
  const shouldRun = sync.lastSyncAt !== null || sync.state === "offline" || sync.state === "error";
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!shouldRun) return;
    let cancelled = false;
    const run = inFlight ?? (inFlight = migratePinnedStore());
    run
      .catch((error) => {
        // 迁移失败不能把页面锁死：先按兼容规则渲染，下次进入再重试
        inFlight = null;
        console.error("[mindmap] pinned 迁移失败", error);
      })
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [shouldRun]);

  return { ready };
}
