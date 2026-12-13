import {
  buildTriageTaskData,
  type InboxItem,
  type ParsedDraft,
  type Quadrant,
  type Task,
  type TriagePatch,
} from "@detter/shared";
import { executeCommand } from "@/commands/executor";
import { REMINDER_DEFAULT_OFFSET_KEY, readSetting } from "@/lib/settings";

/**
 * 「一条记录」→「一条任务」。
 *
 * 这是收件箱分诊的唯一出口，捕获面板的「保存为 Q1」也走它 —— 两处必须产出完全
 * 一样的任务字段，否则同一句话从不同入口进来会得到不同结果，用户会困惑。
 *
 * P1 起真正落库的是 `inbox.triage` 命令（`@detter/shared/commands/capture`）：
 * 任务字段映射（含「原文与标题不同时把原文留在备注里」）在 shared 里只有一份，
 * 网页与 MCP 分诊出来的任务因此必然一致。
 */

/** 分诊时可覆盖的字段（与命令层的 TriagePatch 同构）。 */
export type TaskPatch = TriagePatch;

/** 解析结果 + 用户修正 → 任务字段。纯函数，预览与落库共用同一份映射。 */
export function buildTaskPayload(
  parsed: ParsedDraft | null,
  rawText: string,
  patch: TaskPatch = {},
): Record<string, unknown> {
  return buildTriageTaskData(parsed, rawText, patch);
}

export interface CreateTaskInput {
  item: InboxItem;
  /** 不传时用解析出的象限建议 */
  quadrant?: Quadrant;
  patch?: TaskPatch;
}

/**
 * 建任务并把收件箱条目标记为已分诊。
 *
 * 顺序必须是「先建任务、再标记」：反过来的话标记成功而建任务失败，这条记录就消失在
 * 待整理列表里了。命令层把这两步放在同一个事务里，比原来的两次 saveEntity 更严格。
 */
export async function createTaskFromInbox({
  item,
  quadrant,
  patch = {},
}: CreateTaskInput): Promise<Task> {
  const triagePatch: TaskPatch = { ...patch };
  // 显式指定的象限就是人工决定（命令会顺带锁定 manualQuadrant）
  if (quadrant !== undefined) triagePatch.quadrant = quadrant;

  /**
   * 「新任务默认提前多少分钟提醒」存在设置里（提醒区块改的就是它）。
   * 这里补上 `remindOffsetMin`，否则从收件箱建出来的任务永远按 0 分钟（准点）提醒，
   * 用户在设置里改的那个值就成了摆设。
   */
  const hasTime =
    (triagePatch.startAt ?? item.parsed?.startAt ?? null) !== null ||
    (triagePatch.dueAt ?? item.parsed?.dueAt ?? null) !== null;
  if (hasTime && triagePatch.remindOffsetMin === undefined) {
    const fallback = await readSetting<number>(REMINDER_DEFAULT_OFFSET_KEY);
    if (typeof fallback === "number" && Number.isFinite(fallback) && fallback >= 0) {
      triagePatch.remindOffsetMin = fallback;
    }
  }

  const result = await executeCommand("inbox.triage", { id: item.id, patch: triagePatch });
  const row = result.rows.find((entry) => entry.entity === "task");
  if (!row) throw new Error("分诊命令没有产出任务");
  return row.payload as unknown as Task;
}
