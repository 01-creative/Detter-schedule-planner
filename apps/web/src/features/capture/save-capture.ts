import type { CaptureSource, InboxItem, ParsedDraft, Quadrant, Task } from "@detter/shared";
import { executeCommand } from "@/commands/executor";
import { createTaskFromInbox } from "@/features/inbox/task-factory";

/**
 * 一次捕获的完整落库动作。
 *
 * 关键顺序（任务书 §3.3）：**先写收件箱，再做任何其它事**。
 * 收件箱那条是「不丢」的底线；即使后面建任务失败，原文也已经在盒子里，
 * 用户下次打开收件箱还能看到它，而不是收到一个「保存失败」然后什么都找不到。
 *
 * 收件箱写入走 `capture.add` 命令（与 MCP 的 capture 工具同一条实现）：
 * 离线时客户端自己解析，联网后由 outbox 推给服务端，不会出现两套解析结果。
 */

export interface SaveCaptureInput {
  rawText: string;
  parsed: ParsedDraft;
  source?: CaptureSource;
  /** 非空表示「同时按解析结果建任务」——目前用于 ⌘⇧Enter 保存为 Q1 */
  commitQuadrant?: Quadrant | null;
}

export interface SaveCaptureResult {
  item: InboxItem;
  task: Task | null;
}

export async function saveCapture({
  rawText,
  parsed,
  source = "hotkey",
  commitQuadrant = null,
}: SaveCaptureInput): Promise<SaveCaptureResult> {
  const captured = await executeCommand("capture.add", {
    text: rawText,
    source,
    // 离线时已解析过的草稿一并传入：命令不再重新解析，保证与预览完全一致
    draft: parsed,
  });
  const inboxRow = captured.rows.find((row) => row.entity === "inbox");
  if (!inboxRow) throw new Error("捕获命令没有产出收件箱条目");
  const item = inboxRow.payload as unknown as InboxItem;

  if (!commitQuadrant) return { item, task: null };

  try {
    const task = await createTaskFromInbox({ item, quadrant: commitQuadrant });
    return { item, task };
  } catch {
    // 建任务失败不该让这次捕获看起来失败了：原文已经在盒子里，状态仍是 pending
    return { item, task: null };
  }
}

/** 批量捕获（多行粘贴）：逐条写，任何一条失败就停在那儿，不静默吞掉。 */
export async function saveCaptureBatch(
  drafts: Array<{ rawText: string; parsed: ParsedDraft }>,
  source: CaptureSource = "manual",
): Promise<{ saved: number; failedAt: number | null }> {
  let saved = 0;
  for (const draft of drafts) {
    try {
      await saveCapture({ rawText: draft.rawText, parsed: draft.parsed, source });
      saved += 1;
    } catch {
      return { saved, failedAt: saved };
    }
  }
  return { saved, failedAt: null };
}
