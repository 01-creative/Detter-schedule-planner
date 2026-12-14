import { useEffect, useState } from "react";
import type { MindNode } from "@detter/shared";
import { db } from "@/db";
import { saveEntity } from "@/db/repo";
import { useSyncStatus } from "@/sync/useSyncStatus";
import { planPinnedMigration } from "./drag-plan";

/**
 * 一次性 pinned 迁移（本地库）。
 *
 * 背景：升级前 `MindNode` 没有 `pinned` 字段，「有没有手动拖过」靠 x/y 是否非 0 推断。
 * 新语义用显式字段，所以旧行要补齐：**x/y 非 0 的视为 true**（用户原话）。
 *
 * 为什么要跑在客户端而不是只靠服务端 0007：
 * 本地 Dexie 读出来的是原始行，zod 默认值只在写库时补；不迁移的话，旧行在
 * `isPinnedNode` 里会落到「兼容分支」，一旦某次写库把它补成 false，位置就丢了。
 * 迁移把这件事一次性做掉，之后读到的都是显式布尔值。
 *
 * 标记放 settings 表（与 quadrant 的坐标迁移同一套做法）：
 *   key = mindmap.pinVersion, value = "pinned-v1"
 * 标记在全部节点写完之后才落库，所以中途失败下次会重跑；归一化本身是幂等的
 * （只把「坐标非 0 却标记未固定」的行改成固定，永远不会反向改）。
 */

export const PINNED_VERSION_KEY = "mindmap.pinVersion";
export const PINNED_VERSION = "pinned-v1";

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
  const plan = planPinnedMigration(nodes);
  for (const node of plan) await deps.writeNode(node);
  await deps.writeVersion();
  return { skipped: false, migrated: plan.length };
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
      await saveEntity("mindNode", { ...node, pinned: true });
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
