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
 *   key = mindmap.pinVersion, value = "pinned-v3"
 * 标记在全部节点写完之后才落库，所以中途失败下次会重跑；只处理
 * `pinned=true 且 locked=false` 的旧节点，重复执行安全。每次打开都会再扫一遍，
 * 旧客户端后来同步下来的 pinned 行也会被归一化。
 */

export const PINNED_VERSION_KEY = "mindmap.pinVersion";
export const PINNED_VERSION = "pinned-v3";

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
    const childrenOf = new Map<string, string[]>();
    for (const node of group) {
      if (!node.parentId) continue;
      const list = childrenOf.get(node.parentId);
      if (list) list.push(node.id);
      else childrenOf.set(node.parentId, [node.id]);
    }
    const baseCache = new Map<string, ReturnType<typeof layoutMindMap>>();
    const converted = new Map<string, { x: number; y: number }>();
    const finalNodes = new Map(group.map((node) => [node.id, node]));
    const changed = new Set<string>();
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
      const offsetX = node.x - baseNode.baseX;
      const offsetY = node.y - baseNode.baseY;
      finalNodes.set(node.id, {
        ...node,
        pinned: false,
        offsetX,
        offsetY,
      });
      changed.add(node.id);
      converted.set(node.id, { x: offsetX, y: offsetY });
      migrated += 1;
    }

    /*
     * 旧数据里「父节点 pinned、子节点也 pinned」很常见：只把每个 pinned 节点各自换算成
     * 软偏移，父子的 side 仍然对不上，画面就会断线/只翻一级。这里对每个最上层的旧
     * pinned 节点，把整棵子树的 side 清成继承、软偏移统一到父节点偏移，等价于页面
     * 翻侧后递归重排整支。locked 子树保持不动。
     */
    if (converted.size > 0) {
      const topmost: string[] = [];
      for (const id of converted.keys()) {
        let parentId = byId.get(id)?.parentId ?? null;
        let hasConvertedAncestor = false;
        const seen = new Set<string>();
        while (parentId) {
          if (converted.has(parentId)) {
            hasConvertedAncestor = true;
            break;
          }
          if (seen.has(parentId)) break;
          seen.add(parentId);
          parentId = byId.get(parentId)?.parentId ?? null;
        }
        if (!hasConvertedAncestor) topmost.push(id);
      }

      for (const anchorId of topmost) {
        const anchorOffset = converted.get(anchorId);
        if (!anchorOffset) continue;
        /*
         * 只有「父子位置和 side 已经对不上」的旧分支才重排。旧数据里也有本来就摆对的
         * 父子分支，那些位置要原样保留；只有断线/反向的才需要整支归一化。
         */
        const inspectLayout = layoutMindMap(
          group.map((node) => (node.collapsed ? { ...node, collapsed: false } : node)),
        );
        let needsNormalize = false;
        const checkStack = [...(childrenOf.get(anchorId) ?? [])];
        while (checkStack.length > 0) {
          const childId = checkStack.pop() as string;
          const child = byId.get(childId);
          if (!child || child.locked) continue;
          const childLayout = inspectLayout.byId.get(childId);
          const parentLayout = child.parentId ? inspectLayout.byId.get(child.parentId) : undefined;
          const childSide = inspectLayout.tree.sideOf.get(childId) ?? 0;
          if (childLayout && parentLayout && childSide !== 0) {
            const parentCenter = parentLayout.x + parentLayout.width / 2;
            const childCenter = childLayout.x + childLayout.width / 2;
            if (
              (childSide === 1 && childCenter < parentCenter - 1) ||
              (childSide === -1 && childCenter > parentCenter + 1)
            ) {
              needsNormalize = true;
              break;
            }
          }
          for (const grandchild of childrenOf.get(childId) ?? []) {
            checkStack.push(grandchild);
          }
        }
        if (!needsNormalize) continue;
        const stack = [...(childrenOf.get(anchorId) ?? [])];
        while (stack.length > 0) {
          const childId = stack.pop() as string;
          const child = byId.get(childId);
          if (!child || child.locked) continue;
          const current = finalNodes.get(childId) ?? child;
          finalNodes.set(childId, {
            ...current,
            pinned: false,
            side: null,
            offsetX: anchorOffset.x,
            offsetY: anchorOffset.y,
          });
          changed.add(childId);
          for (const grandchild of childrenOf.get(childId) ?? []) {
            stack.push(grandchild);
          }
        }
      }
    }

    // 每个节点只写一次：同一节点连续写两次时，sync 冲突会按 updatedAt 比较，
    // 同毫秒内的第二次归一化可能被服务端旧版本吃掉（表现为刷新后又断线）。
    for (const id of changed) {
      const node = finalNodes.get(id);
      if (node) await deps.writeNode(node);
    }
  }
  if (version !== PINNED_VERSION || migrated > 0) await deps.writeVersion();
  return { skipped: version === PINNED_VERSION && migrated === 0, migrated };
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
            side: node.side,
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
