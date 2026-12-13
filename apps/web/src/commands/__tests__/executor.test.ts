import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandError, TaskSchema } from "@detter/shared";
import { db } from "@/db";
import { onLocalWrite, saveEntity } from "@/db/repo";
import { executeCommand } from "../executor";

/**
 * 客户端命令执行器：plan → Dexie。
 *
 * 关注点只有三个：
 *   1) 实体与 outbox 成对写入（否则会出现「保存成功但永远同步不出去」）；
 *   2) 一条命令 = 一个事务：校验失败时库里一条数据都不留；
 *   3) 副作用写进同一次事务（meta 的 commandEffect:* 命名空间）。
 */

const NOW = new Date(2026, 10, 25, 10, 0, 0).getTime();
const DEVICE = "device-test";

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe("客户端执行器：task.create", () => {
  it("写实体 + 一条 upsert op（baseRev=0），rev 保持 0 等服务器推进", async () => {
    const result = await executeCommand(
      "task.create",
      { id: "task-1", title: "写周报", tags: ["周报"] },
      { now: NOW, deviceId: DEVICE },
    );

    expect(result.rows).toHaveLength(1);
    const row = await db.tasks.get("task-1");
    expect(row).toMatchObject({
      id: "task-1",
      title: "写周报",
      quadrant: 2,
      rev: 0,
      deviceId: DEVICE,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });

    const ops = await db.outbox.toArray();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      entity: "task",
      entityId: "task-1",
      op: "upsert",
      baseRev: 0,
      attempts: 0,
      at: NOW,
    });
    expect((ops[0]?.payload as { title?: string }).title).toBe("写周报");
  });

  it("有时间的任务把 reminder.schedule 写进副作用表（meta）", async () => {
    const dueAt = NOW + 3_600_000;
    await executeCommand(
      "task.create",
      { id: "task-2", title: "交作业", dueAt, remindOffsets: [30] },
      { now: NOW, deviceId: DEVICE },
    );

    const rows = await db.meta.where("key").startsWith("commandEffect:").toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toMatchObject({
      command: "task.create",
      effect: { kind: "reminder.schedule", taskId: "task-2", offsets: [30], baseAt: dueAt },
      at: NOW,
    });
  });

  it("非法输入：抛 CommandError 且不留任何数据（事务回滚）", async () => {
    await expect(
      executeCommand("task.create", { title: "" }, { now: NOW, deviceId: DEVICE }),
    ).rejects.toBeInstanceOf(CommandError);

    expect(await db.tasks.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);
    expect(await db.meta.where("key").startsWith("commandEffect:").count()).toBe(0);
  });

  it("未知命令 → unknown_command", async () => {
    await expect(executeCommand("task.explode", {})).rejects.toMatchObject({ code: "unknown_command" });
  });

  it("写入成功后通知同步客户端（与 repo 共用一个信号）", async () => {
    const listener = vi.fn();
    const unsubscribe = onLocalWrite(listener);
    await executeCommand("task.create", { id: "task-3", title: "通知测试" }, { now: NOW, deviceId: DEVICE });
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("客户端执行器：task.update / move / complete / delete", () => {
  beforeEach(async () => {
    await saveEntity(
      "task",
      TaskSchema.parse({
        id: "task-1",
        title: "原任务",
        createdAt: NOW - 1000,
        updatedAt: NOW - 1000,
        posX: 0.2,
        posY: 0.2,
        quadrant: 2,
      }),
    );
    await db.outbox.clear();
  });

  it("update：沿用已知 rev，只推进 updatedAt，并追加一条新 op", async () => {
    await db.tasks.update("task-1", { rev: 4 });

    const result = await executeCommand(
      "task.update",
      { id: "task-1", title: "改过的标题" },
      { now: NOW, deviceId: DEVICE },
    );

    expect(result.rows[0]?.payload).toMatchObject({ title: "改过的标题", rev: 4, updatedAt: NOW });
    const ops = await db.outbox.toArray();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ entityId: "task-1", baseRev: 4, op: "upsert" });
  });

  it("move：写完坐标与象限，坐标即事实", async () => {
    await executeCommand(
      "task.move",
      { id: "task-1", posX: 0.8, posY: 0.2 },
      { now: NOW, deviceId: DEVICE },
    );
    const row = await db.tasks.get("task-1");
    expect(row).toMatchObject({ posX: 0.8, posY: 0.2, quadrant: 1, manualQuadrant: true });
  });

  it("complete：写 done + completedAt；重复完成不再产生 op", async () => {
    await executeCommand("task.complete", { id: "task-1" }, { now: NOW, deviceId: DEVICE });
    expect(await db.tasks.get("task-1")).toMatchObject({ status: "done", completedAt: NOW });

    await db.outbox.clear();
    const again = await executeCommand("task.complete", { id: "task-1" }, { now: NOW + 1000, deviceId: DEVICE });
    expect(again.rows).toHaveLength(0);
    expect(await db.outbox.count()).toBe(0);
  });

  it("delete：写墓碑 + delete op（payload 不带快照）", async () => {
    const result = await executeCommand("task.delete", { id: "task-1" }, { now: NOW, deviceId: DEVICE });
    expect(result.rows[0]?.op).toBe("delete");

    const row = await db.tasks.get("task-1");
    expect(row?.deletedAt).toBe(NOW);
    const ops = await db.outbox.toArray();
    expect(ops[0]).toMatchObject({ op: "delete", entityId: "task-1" });
    expect(ops[0]?.payload).toBeUndefined();
  });
});

describe("客户端执行器：inbox.triage / course.addAssessment", () => {
  it("分诊：任务与收件箱状态在同一个事务里落库", async () => {
    await executeCommand(
      "capture.add",
      { id: "inbox-1", text: "明天下午3点 交高数作业 #作业", source: "hotkey" },
      { now: NOW, deviceId: DEVICE },
    );
    await db.outbox.clear();

    const result = await executeCommand(
      "inbox.triage",
      { id: "inbox-1", patch: { quadrant: 1 } },
      { now: NOW, deviceId: DEVICE },
    );

    const taskRow = result.rows.find((row) => row.entity === "task")!;
    expect(taskRow.payload).toMatchObject({
      title: "交高数作业",
      quadrant: 1,
      source: "capture",
      status: "todo",
    });

    const inbox = await db.inbox.get("inbox-1");
    expect(inbox).toMatchObject({ status: "triaged", taskId: taskRow.id });

    const ops = await db.outbox.toArray();
    expect(ops.map((op) => op.entity).sort()).toEqual(["inbox", "task"]);

    // 有两个 op 但只有一个同步通知（一次命令 = 一次写入）
    const effects = await db.meta.where("key").startsWith("commandEffect:").toArray();
    expect(effects).toHaveLength(1);
  });

  it("建考核项：assessment 与 task 同时出现，assessment.taskId 指向那条任务", async () => {
    const course = await saveEntity("course", { id: "course-1", name: "英语" });
    await db.outbox.clear();

    const result = await executeCommand(
      "course.addAssessment",
      {
        courseId: String(course.id),
        title: "大作业",
        kind: "project",
        weight: 30,
        dueAt: new Date(2026, 11, 1, 23, 59, 59, 999).getTime(),
      },
      { now: NOW, deviceId: DEVICE },
    );

    const assessment = await db.assessments.toArray();
    const tasks = await db.tasks.toArray();
    expect(assessment).toHaveLength(1);
    expect(tasks).toHaveLength(1);
    expect(assessment[0]?.taskId).toBe(tasks[0]?.id);
    expect(tasks[0]?.title).toBe("[英语] 大作业");
    expect(result.rows.map((row) => row.entity).sort()).toEqual(["assessment", "task"]);

    const ops = await db.outbox.toArray();
    expect(ops).toHaveLength(2);
  });

  it("考核项校验失败：课程与任务一条都不写", async () => {
    await expect(
      executeCommand(
        "course.addAssessment",
        { courseName: "英语", title: "大作业", weight: 120 },
        { now: NOW, deviceId: DEVICE },
      ),
    ).rejects.toBeInstanceOf(CommandError);

    expect(await db.courses.count()).toBe(0);
    expect(await db.assessments.count()).toBe(0);
    expect(await db.tasks.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);
  });
});
