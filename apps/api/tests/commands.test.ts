import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { CommandError } from "@detter/shared";
import { createNodeDb } from "../src/db/node";
import { runMigrations } from "../src/db/migrate";
import type { Db } from "../src/db/types";
import { executeCommand } from "../src/commands/executor";

/**
 * 服务端命令执行器：plan → SQLite。
 *
 * 验收重点：
 *   - 一条命令 = 一个事务 = 一组 changes（rev 由服务端从 1 开始推进）；
 *   - 校验失败时一条语句都不执行；
 *   - 副作用落在同一事务的 command_effects 表。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(HERE, "../migrations");
const NOW = new Date(2026, 10, 25, 10, 0, 0).getTime();
const USER = "user-commands";

let db: Db;

beforeEach(async () => {
  db = createNodeDb(":memory:");
  await runMigrations(db, MIGRATIONS_DIR);
});

function run(name: string, input: unknown) {
  return executeCommand({ db, userId: USER, deviceId: "device-api", now: NOW }, name, input);
}

async function countChanges(): Promise<number> {
  const row = await db.first<{ count: number }>("SELECT COUNT(*) AS count FROM changes");
  return Number(row?.count ?? 0);
}

describe("服务端执行器：task", () => {
  it("create：rev=1，写实体 + 一条 changes", async () => {
    const result = await run("task.create", {
      id: "task-1",
      title: "写周报",
      dueAt: NOW + 3_600_000,
    });

    expect(result.rows[0]?.payload).toMatchObject({
      id: "task-1",
      title: "写周报",
      rev: 1,
      deviceId: "device-api",
      deletedAt: null,
    });

    const row = await db.first<{ rev: number; deleted: number; payload: string }>(
      "SELECT rev, deleted, payload FROM changes WHERE entity = 'task'",
    );
    expect(Number(row?.rev)).toBe(1);
    expect(Number(row?.deleted)).toBe(0);
    expect((JSON.parse(row?.payload as string) as { title: string }).title).toBe("写周报");

    // 副作用同事务落库
    const effects = await db.all<{ command: string; kind: string; payload: string }>(
      "SELECT command, kind, payload FROM command_effects",
    );
    expect(effects).toHaveLength(1);
    expect(effects[0]?.command).toBe("task.create");
    expect(JSON.parse(effects[0]?.payload as string)).toMatchObject({
      kind: "reminder.schedule",
      taskId: "task-1",
    });
  });

  it("update 失败（任务不存在）时不写任何 changes", async () => {
    await expect(run("task.update", { id: "nope", title: "x" })).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await countChanges()).toBe(0);
  });

  it("create 冲突（id 已存在）时抛 conflict，不覆盖已有数据", async () => {
    await run("task.create", { id: "task-1", title: "原来那条" });
    await expect(run("task.create", { id: "task-1", title: "新的一条" })).rejects.toMatchObject({
      code: "conflict",
    });
    const row = await db.first<{ payload: string }>(
      "SELECT payload FROM tasks WHERE id = 'task-1'",
    );
    expect((JSON.parse(row?.payload as string) as { title: string }).title).toBe("原来那条");
    expect(await countChanges()).toBe(1);
  });

  it("delete 写墓碑（changes.payload 为 NULL），重复删除不产生新 change", async () => {
    await run("task.create", { id: "task-1", title: "删掉它" });
    await run("task.delete", { id: "task-1" });

    const row = await db.first<{ payload: string; deleted_at: number | null }>(
      "SELECT payload, deleted_at FROM tasks WHERE id = 'task-1'",
    );
    expect(Number(row?.deleted_at)).toBe(NOW);
    expect((JSON.parse(row?.payload as string) as { rev: number }).rev).toBe(2);

    const tombstone = await db.first<{ deleted: number; payload: string | null }>(
      "SELECT deleted, payload FROM changes WHERE entity = 'task' ORDER BY seq DESC LIMIT 1",
    );
    expect(Number(tombstone?.deleted)).toBe(1);
    expect(tombstone?.payload).toBeNull();

    const before = await countChanges();
    await run("task.delete", { id: "task-1" });
    expect(await countChanges()).toBe(before);
  });

  it("complete 幂等：已完成的任务不再产生 change", async () => {
    await run("task.create", { id: "task-1", title: "打卡" });
    await run("task.complete", { id: "task-1" });
    const before = await countChanges();
    const second = await run("task.complete", { id: "task-1" });
    expect(second.rows).toHaveLength(0);
    expect(await countChanges()).toBe(before);
  });
});

describe("服务端执行器：capture / course", () => {
  it("capture.add：解析后落收件箱，changes 与实体一致", async () => {
    const result = await run("capture.add", {
      id: "inbox-1",
      text: "明天下午3点 交高数作业 #作业",
      source: "ai",
    });
    const payload = result.rows[0]?.payload as {
      rawText: string;
      parsed: { title: string; startAt: number };
      status: string;
    };
    expect(payload).toMatchObject({ status: "pending" });
    expect(payload.parsed.title).toBe("交高数作业");
    expect(payload.parsed.startAt).toBe(new Date(2026, 10, 26, 15, 0, 0).getTime());
    expect(await countChanges()).toBe(1);
  });

  it("course.addAssessment：课程 + 任务 + 考核项三条 changes，assessment.taskId 指向任务", async () => {
    const result = await run("course.addAssessment", {
      courseName: "英语",
      title: "大作业",
      kind: "project",
      weight: 30,
      dueAt: new Date(2026, 11, 1, 23, 59, 59, 999).getTime(),
      taskSource: "ai",
    });

    expect(result.plan.ops.map((op) => op.entity)).toEqual(["course", "task", "assessment"]);
    expect(await countChanges()).toBe(3);

    const assessment = result.rows.find((row) => row.entity === "assessment")?.payload;
    const task = result.rows.find((row) => row.entity === "task")?.payload;
    expect(assessment?.taskId).toBe(task?.id);
    expect(task?.title).toBe("[英语] 大作业");
    expect(task?.rev).toBe(1);

    const effects = await db.all<{ payload: string }>("SELECT payload FROM command_effects");
    expect(effects).toHaveLength(1);
    expect(JSON.parse(effects[0]?.payload as string)).toMatchObject({
      kind: "reminder.schedule",
      offsets: [],
    });
  });

  it("未知命令 → unknown_command", async () => {
    await expect(run("task.explode", {})).rejects.toBeInstanceOf(CommandError);
    await expect(run("task.explode", {})).rejects.toMatchObject({ code: "unknown_command" });
  });

  it("任务标签统一清洗；planeHidden 可改、可保留", async () => {
    await run("task.create", {
      id: "task-tags",
      title: "标签任务",
      tags: ["#作业", "作业", "#数学"],
    });
    const created = await db.first<{ payload: string }>(
      "SELECT payload FROM tasks WHERE id = 'task-tags'",
    );
    expect((JSON.parse(created?.payload as string) as { tags: string[] }).tags).toEqual([
      "作业",
      "数学",
    ]);

    await run("task.update", { id: "task-tags", planeHidden: true });
    const hidden = await db.first<{ payload: string }>(
      "SELECT payload FROM tasks WHERE id = 'task-tags'",
    );
    expect((JSON.parse(hidden?.payload as string) as { planeHidden: boolean }).planeHidden).toBe(
      true,
    );

    // 只改别的字段时，planeHidden 不应被清掉
    await run("task.update", { id: "task-tags", title: "改个标题" });
    const stillHidden = await db.first<{ payload: string }>(
      "SELECT payload FROM tasks WHERE id = 'task-tags'",
    );
    expect(
      (JSON.parse(stillHidden?.payload as string) as { planeHidden: boolean }).planeHidden,
    ).toBe(true);

    // 重新打开（非 done）时，自动清掉手动隐藏，避免下次完成又凭空消失
    await run("task.update", { id: "task-tags", status: "todo" });
    const reopened = await db.first<{ payload: string }>(
      "SELECT payload FROM tasks WHERE id = 'task-tags'",
    );
    expect((JSON.parse(reopened?.payload as string) as { planeHidden: boolean }).planeHidden).toBe(
      false,
    );
  });
});
