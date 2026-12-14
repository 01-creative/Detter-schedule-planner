import { describe, expect, it } from "vitest";
import {
  AssessmentSchema,
  CourseSchema,
  GoalSchema,
  InboxItemSchema,
  TaskSchema,
  type ParsedDraft,
} from "../../entities.ts";
import { parseQuickCapture } from "../../nlp.ts";
import {
  CommandError,
  captureAdd,
  courseAddAssessment,
  inboxMerge,
  inboxRetext,
  inboxSplit,
  inboxTriage,
  mergeReparsed,
  snapshotFrom,
  taskComplete,
  taskCreate,
  taskDelete,
  taskMove,
  taskUpdate,
  type CommandContext,
  type CommandSnapshot,
} from "../index.ts";

/**
 * 命令层单测：每条命令的正常 / 边界 / 非法输入。
 *
 * 只测 plan()（纯函数），不碰 Dexie、不碰 SQLite —— 落库行为由两侧执行器与等价性测试覆盖。
 */

const NOW = new Date(2026, 10, 25, 10, 0, 0).getTime();

function makeCtx(
  options: { now?: number; snapshot?: CommandSnapshot; ids?: string[] } = {},
): CommandContext {
  const ids = [...(options.ids ?? [])];
  let counter = 0;
  return {
    now: options.now ?? NOW,
    deviceId: "dev-test",
    newId: () => ids.shift() ?? `generated-${(counter += 1)}`,
    snapshot: options.snapshot ?? snapshotFrom({}),
  };
}

function taskRow(overrides: Record<string, unknown> = {}) {
  return TaskSchema.parse({
    id: "task-1",
    title: "已有任务",
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    ...overrides,
  });
}

function courseRow(overrides: Record<string, unknown> = {}) {
  return CourseSchema.parse({
    id: "course-1",
    name: "英语",
    teacher: "王老师",
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    ...overrides,
  });
}

/* -------------------------------------------------------------------------- */
/*                                 task.create                                 */
/* -------------------------------------------------------------------------- */

describe("task.create", () => {
  it("只给标题：Q2 + 默认坐标 + 手动锁定=false，不产生提醒", () => {
    const plan = taskCreate.run({ title: "写周报" }, makeCtx({ ids: ["task-new"] }));
    expect(plan.ops).toHaveLength(1);
    const op = plan.ops[0]!;
    expect(op).toMatchObject({ kind: "create", entity: "task", id: "task-new" });
    expect(op.data).toMatchObject({
      title: "写周报",
      quadrant: 2,
      posX: 0.44,
      posY: 0.44,
      manualQuadrant: false,
      status: "todo",
      source: "manual",
    });
    expect(plan.effects).toEqual([]);
  });

  it("坐标决定象限（0.8,0.2 → Q1），越界坐标被夹到 0..1", () => {
    const q1 = taskCreate.run({ title: "交作业", posX: 0.8, posY: 0.2 }, makeCtx());
    expect(q1.ops[0]?.data).toMatchObject({ quadrant: 1, posX: 0.8, posY: 0.2 });

    const clamped = taskCreate.run({ title: "越界", posX: -3, posY: 9 }, makeCtx());
    expect(clamped.ops[0]?.data).toMatchObject({ quadrant: 4, posX: 0, posY: 1 });
  });

  it("只给象限、不给坐标：保留默认坐标，并锁定 manualQuadrant", () => {
    const plan = taskCreate.run({ title: "开会", quadrant: 1 }, makeCtx());
    expect(plan.ops[0]?.data).toMatchObject({ quadrant: 1, manualQuadrant: true, posX: 0.44 });
  });

  it("有时间就产生 reminder.schedule 副作用（offset 去重升序）", () => {
    const dueAt = NOW + 3_600_000;
    const plan = taskCreate.run({ title: "交作业", dueAt, remindOffsets: [30, 0, 30] }, makeCtx());
    const effect = plan.effects[0];
    expect(effect).toMatchObject({
      kind: "reminder.schedule",
      taskId: "generated-1",
      baseAt: dueAt,
    });
    expect(effect?.kind === "reminder.schedule" ? effect.offsets : []).toEqual([0, 30]);
  });

  it("非法输入：空标题 / 标题超长 / 象限越界", () => {
    expect(() => taskCreate.run({ title: "" }, makeCtx())).toThrow(CommandError);
    expect(() => taskCreate.run({ title: "x".repeat(501) }, makeCtx())).toThrow(CommandError);
    expect(() => taskCreate.run({ title: "x", quadrant: 5 }, makeCtx())).toThrow(CommandError);

    try {
      taskCreate.run({}, makeCtx());
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      const commandError = error as CommandError;
      expect(commandError.code).toBe("validation_error");
      expect(commandError.path).toBe("title");
      expect(commandError.command).toBe("task.create");
    }
  });
});

/* -------------------------------------------------------------------------- */
/*                                 task.update                                 */
/* -------------------------------------------------------------------------- */

describe("task.update", () => {
  const snapshot = snapshotFrom({ task: [taskRow()] });

  it("只改标题：产出一条 patch，不动其它字段", () => {
    const plan = taskUpdate.run({ id: "task-1", title: "写周报（改）" }, makeCtx({ snapshot }));
    expect(plan.ops[0]).toMatchObject({ kind: "patch", entity: "task", id: "task-1" });
    expect(plan.ops[0]?.data).toEqual({ title: "写周报（改）" });
  });

  it("status=done 自动写 completedAt；重新打开清空", () => {
    const done = taskUpdate.run({ id: "task-1", status: "done" }, makeCtx({ snapshot }));
    expect(done.ops[0]?.data).toMatchObject({ status: "done", completedAt: NOW });

    const reopened = taskUpdate.run({ id: "task-1", status: "todo" }, makeCtx({ snapshot }));
    expect(reopened.ops[0]?.data).toMatchObject({ status: "todo", completedAt: null });
  });

  it("改坐标会重算象限", () => {
    const plan = taskUpdate.run({ id: "task-1", posX: 0.9, posY: 0.1 }, makeCtx({ snapshot }));
    expect(plan.ops[0]?.data).toMatchObject({ posX: 0.9, posY: 0.1, quadrant: 1 });
  });

  it("时间变化后按任务的 remindOffsets 重新排提醒", () => {
    const withReminder = snapshotFrom({ task: [taskRow({ remindOffsets: [15] })] });
    const dueAt = NOW + 7_200_000;
    const plan = taskUpdate.run({ id: "task-1", dueAt }, makeCtx({ snapshot: withReminder }));
    expect(plan.effects[0]).toMatchObject({
      kind: "reminder.schedule",
      baseAt: dueAt,
      offsets: [15],
    });
  });

  it("任务不存在 → not_found；空 patch → validation_error", () => {
    expect(() => taskUpdate.run({ id: "nope", title: "x" }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
    expect(() => taskUpdate.run({ id: "task-1" }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
  });

  it("非法字段值被 schema 拦下", () => {
    expect(() =>
      taskUpdate.run({ id: "task-1", status: "finished" }, makeCtx({ snapshot })),
    ).toThrow(CommandError);
    expect(() => taskUpdate.run({ id: "task-1", tags: "作业" }, makeCtx({ snapshot }))).toThrow(
      CommandError,
    );
  });
});

/* -------------------------------------------------------------------------- */
/*                                  task.move                                  */
/* -------------------------------------------------------------------------- */

describe("task.move", () => {
  const snapshot = snapshotFrom({ task: [taskRow({ posX: 0.2, posY: 0.2, quadrant: 2 })] });

  it("只给象限：换算到目标象限并保留相对位置", () => {
    const plan = taskMove.run({ id: "task-1", quadrant: 1 }, makeCtx({ snapshot }));
    const data = plan.ops[0]?.data as {
      posX: number;
      posY: number;
      quadrant: number;
      manualQuadrant: boolean;
    };
    expect(data.quadrant).toBe(1);
    expect(data.posX).toBeGreaterThanOrEqual(0.5);
    expect(data.posY).toBeLessThanOrEqual(0.5);
    expect(data.manualQuadrant).toBe(true);
  });

  it("给坐标：坐标即事实，象限由坐标推导", () => {
    const plan = taskMove.run({ id: "task-1", posX: 0.8, posY: 0.8 }, makeCtx({ snapshot }));
    expect(plan.ops[0]?.data).toMatchObject({ posX: 0.8, posY: 0.8, quadrant: 3 });
  });

  it("既没坐标也没象限 → validation_error；任务不存在 → not_found", () => {
    expect(() => taskMove.run({ id: "task-1" }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
    expect(() => taskMove.run({ id: "nope", quadrant: 1 }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  });
});

/* -------------------------------------------------------------------------- */
/*                                task.complete                                */
/* -------------------------------------------------------------------------- */

describe("task.complete", () => {
  it("todo → done：写完成时间", () => {
    const snapshot = snapshotFrom({ task: [taskRow({ status: "todo" })] });
    const plan = taskComplete.run({ id: "task-1" }, makeCtx({ snapshot }));
    expect(plan.ops[0]?.data).toEqual({ status: "done", completedAt: NOW });
  });

  it("幂等：已经是 done 就不再写（不产生新 change）", () => {
    const snapshot = snapshotFrom({ task: [taskRow({ status: "done", completedAt: NOW - 5000 })] });
    expect(taskComplete.run({ id: "task-1" }, makeCtx({ snapshot })).ops).toEqual([]);
  });

  it("done=false 撤销完成", () => {
    const snapshot = snapshotFrom({ task: [taskRow({ status: "done", completedAt: NOW - 5000 })] });
    const plan = taskComplete.run({ id: "task-1", done: false }, makeCtx({ snapshot }));
    expect(plan.ops[0]?.data).toEqual({ status: "todo", completedAt: null });
  });

  it("任务不存在 / done 类型错", () => {
    const snapshot = snapshotFrom({});
    expect(() => taskComplete.run({ id: "nope" }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
    const withTask = snapshotFrom({ task: [taskRow()] });
    expect(() =>
      taskComplete.run({ id: "task-1", done: "yes" }, makeCtx({ snapshot: withTask })),
    ).toThrow(CommandError);
  });
});

/* -------------------------------------------------------------------------- */
/*                                 task.delete                                 */
/* -------------------------------------------------------------------------- */

describe("task.delete", () => {
  it("存活任务 → 软删除 op", () => {
    const snapshot = snapshotFrom({ task: [taskRow()] });
    expect(taskDelete.run({ id: "task-1" }, makeCtx({ snapshot })).ops).toEqual([
      { kind: "delete", entity: "task", id: "task-1" },
    ]);
  });

  it("已经是墓碑 → 幂等空 plan", () => {
    const snapshot = snapshotFrom({ task: [taskRow({ deletedAt: NOW - 100 })] });
    expect(taskDelete.run({ id: "task-1" }, makeCtx({ snapshot })).ops).toEqual([]);
  });

  it("任务不存在 → not_found", () => {
    expect(() => taskDelete.run({ id: "nope" }, makeCtx({ snapshot: snapshotFrom({}) }))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  });
});

/* -------------------------------------------------------------------------- */
/*                                 capture.add                                 */
/* -------------------------------------------------------------------------- */

describe("capture.add", () => {
  it("解析出草稿并落收件箱（pending，无 taskId）", () => {
    const plan = captureAdd.run(
      { text: "明天下午3点 交高数作业 #作业", source: "hotkey" },
      makeCtx({ ids: ["inbox-1"] }),
    );
    const op = plan.ops[0]!;
    expect(op).toMatchObject({ kind: "create", entity: "inbox", id: "inbox-1" });
    const data = op.data as Record<string, unknown>;
    expect(data).toMatchObject({
      status: "pending",
      taskId: null,
      source: "hotkey",
      capturedAt: NOW,
    });
    const parsed = data.parsed as { title: string; startAt: number; tags: string[] };
    expect(parsed.title).toBe("交高数作业");
    expect(parsed.startAt).toBe(new Date(2026, 10, 26, 15, 0, 0).getTime());
    expect(parsed.tags).toEqual(["作业"]);
  });

  it("目标引用基于快照里的存活目标（归档目标不参与）", () => {
    const snapshot = snapshotFrom({
      goal: [
        { id: "goal-1", title: "高数", status: "active" },
        { id: "goal-old", title: "旧目标", status: "archived" },
      ],
    });
    const plan = captureAdd.run({ text: "复习 @高数" }, makeCtx({ snapshot }));
    const parsed = plan.ops[0]?.data?.parsed as { goalId: string | null };
    expect(parsed.goalId).toBe("goal-1");
  });

  it("空白文本 / 超长文本 → validation_error", () => {
    expect(() => captureAdd.run({ text: "   " }, makeCtx())).toThrow(
      expect.objectContaining({ code: "validation_error", path: "text" }),
    );
    expect(() => captureAdd.run({ text: "x".repeat(4001) }, makeCtx())).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
  });
});

/* -------------------------------------------------------------------------- */
/*                                inbox.triage                                 */
/* -------------------------------------------------------------------------- */

describe("inbox.triage", () => {
  function inboxRow(overrides: Record<string, unknown> = {}) {
    const draft = parseQuickCapture("明天下午3点 交高数作业 #作业", { now: NOW });
    return InboxItemSchema.parse({
      id: "inbox-1",
      rawText: "明天下午3点 交高数作业 #作业",
      createdAt: NOW - 1000,
      updatedAt: NOW - 1000,
      capturedAt: NOW - 1000,
      parsed: draft,
      ...overrides,
    });
  }

  it("建任务 + 标记已分诊，taskId 双向对上", () => {
    const snapshot = snapshotFrom({ inbox: [inboxRow()] });
    const plan = inboxTriage.run({ id: "inbox-1" }, makeCtx({ ids: ["task-new"], snapshot }));

    expect(plan.ops).toHaveLength(2);
    expect(plan.ops[0]).toMatchObject({ kind: "create", entity: "task", id: "task-new" });
    expect(plan.ops[0]?.data).toMatchObject({
      title: "交高数作业",
      quadrant: 2,
      source: "capture",
      status: "todo",
    });
    // 原文与标题不同 → 原文留在备注里
    expect(plan.ops[0]?.data?.notes).toBe("明天下午3点 交高数作业 #作业");
    expect(plan.ops[1]).toMatchObject({
      kind: "patch",
      entity: "inbox",
      id: "inbox-1",
      data: { status: "triaged", taskId: "task-new" },
    });
    expect(plan.effects[0]).toMatchObject({ kind: "reminder.schedule", taskId: "task-new" });
  });

  it("patch 覆盖标题 / 象限 / 时间 / 提醒提前量", () => {
    const snapshot = snapshotFrom({ inbox: [inboxRow()] });
    const startAt = new Date(2026, 11, 1, 9, 0, 0).getTime();
    const plan = inboxTriage.run(
      {
        id: "inbox-1",
        patch: { title: "交作业（改）", quadrant: 1, startAt, remindOffsetMin: 30 },
      },
      makeCtx({ snapshot }),
    );
    expect(plan.ops[0]?.data).toMatchObject({
      title: "交作业（改）",
      quadrant: 1,
      manualQuadrant: true,
      startAt,
      remindOffsets: [30],
    });
    expect(plan.effects[0]).toMatchObject({
      kind: "reminder.schedule",
      baseAt: startAt,
      offsets: [30],
    });
  });

  it("已经分诊过 → invalid_state；不存在 → not_found", () => {
    const triaged = snapshotFrom({ inbox: [inboxRow({ status: "triaged", taskId: "task-old" })] });
    expect(() => inboxTriage.run({ id: "inbox-1" }, makeCtx({ snapshot: triaged }))).toThrow(
      expect.objectContaining({ code: "invalid_state" }),
    );
    expect(() => inboxTriage.run({ id: "nope" }, makeCtx({ snapshot: snapshotFrom({}) }))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  });

  it("非法 patch（象限越界 / 提前量为负）被 schema 拦下", () => {
    const snapshot = snapshotFrom({ inbox: [inboxRow()] });
    expect(() =>
      inboxTriage.run({ id: "inbox-1", patch: { quadrant: 9 } }, makeCtx({ snapshot })),
    ).toThrow(CommandError);
    expect(() =>
      inboxTriage.run({ id: "inbox-1", patch: { remindOffsetMin: -5 } }, makeCtx({ snapshot })),
    ).toThrow(CommandError);
  });
});

/* -------------------------------------------------------------------------- */
/*                             course.addAssessment                            */
/* -------------------------------------------------------------------------- */

describe("course.addAssessment", () => {
  const dueAt = new Date(2026, 11, 1, 23, 59, 59, 999).getTime();

  function assessmentPlan(overrides: Record<string, unknown> = {}) {
    return courseAddAssessment.run(
      {
        courseId: "course-1",
        title: "大作业",
        kind: "project",
        weight: 30,
        dueAt,
        ...overrides,
      },
      makeCtx({
        ids: ["task-new", "assessment-new"],
        snapshot: snapshotFrom({ course: [courseRow()] }),
      }),
    );
  }

  it("一次产出 Task + Assessment，assessment 直接带 taskId（没有回填步骤）", () => {
    const plan = assessmentPlan();
    expect(plan.ops).toHaveLength(2);
    expect(plan.ops[0]).toMatchObject({ kind: "create", entity: "task", id: "task-new" });
    expect(plan.ops[0]?.data).toMatchObject({
      title: "[英语] 大作业",
      quadrant: 2,
      source: "manual",
    });
    expect(plan.ops[1]).toMatchObject({
      kind: "create",
      entity: "assessment",
      id: "assessment-new",
    });
    expect(plan.ops[1]?.data).toMatchObject({
      courseId: "course-1",
      title: "大作业",
      kind: "project",
      weight: 30,
      dueAt,
      status: "planned",
      taskId: "task-new",
    });

    // Assessment 的 taskId 与 Task 的 id 必须是同一次发号的结果
    expect(plan.ops[1]?.data?.taskId).toBe(plan.ops[0]?.id);
  });

  it("考试类进 Q1，并产生提醒副作用（提前 12h 是共享映射的默认值）", () => {
    const plan = assessmentPlan({ kind: "exam", title: "期末" });
    expect(plan.ops[0]?.data).toMatchObject({ quadrant: 1, title: "[英语] 期末" });
    expect(plan.effects[0]).toMatchObject({
      kind: "reminder.schedule",
      taskId: "task-new",
      baseAt: dueAt,
      offsets: [720],
    });
  });

  it("没有课程、只给课程名 → 顺带建课（name 去空白）", () => {
    const plan = courseAddAssessment.run(
      { courseName: " 英语 ", title: "大作业", weight: 30 },
      makeCtx({
        ids: ["course-new", "task-new", "assessment-new"],
        snapshot: snapshotFrom({ course: [] }),
      }),
    );
    expect(plan.ops[0]).toMatchObject({ kind: "create", entity: "course", id: "course-new" });
    expect(plan.ops[0]?.data).toMatchObject({ name: "英语" });
    expect(plan.ops[1]).toMatchObject({ kind: "create", entity: "task" });
    expect(plan.ops[2]).toMatchObject({ kind: "create", entity: "assessment" });
  });

  it("按课程名找到已有课程（双向包含）时不重复建课", () => {
    const plan = courseAddAssessment.run(
      { courseName: "英", title: "小测" },
      makeCtx({
        snapshot: snapshotFrom({ course: [courseRow({ name: "大学英语写作" })] }),
      }),
    );
    expect(plan.ops.some((op) => op.entity === "course" && op.kind === "create")).toBe(false);
    expect(plan.ops.at(-1)?.data).toMatchObject({ courseId: "course-1" });
  });

  it("courseId 不存在 → not_found；权重越界 / 空标题 → validation_error", () => {
    expect(() =>
      courseAddAssessment.run(
        { courseId: "nope", title: "大作业" },
        makeCtx({ snapshot: snapshotFrom({ course: [] }) }),
      ),
    ).toThrow(expect.objectContaining({ code: "not_found" }));

    expect(() => assessmentPlan({ weight: 120 })).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
    expect(() => assessmentPlan({ title: "" })).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
    expect(() =>
      courseAddAssessment.run(
        { title: "大作业" },
        makeCtx({ snapshot: snapshotFrom({ course: [] }) }),
      ),
    ).toThrow(expect.objectContaining({ code: "validation_error" }));
  });

  it("生成的 Assessment / Task 都能被实体 schema 接受", () => {
    const plan = assessmentPlan();
    const taskData = plan.ops[0]?.data ?? {};
    const assessmentData = plan.ops[1]?.data ?? {};
    expect(() =>
      TaskSchema.parse({ ...taskData, id: plan.ops[0]?.id, createdAt: NOW, updatedAt: NOW }),
    ).not.toThrow();
    expect(() =>
      AssessmentSchema.parse({
        ...assessmentData,
        id: plan.ops[1]?.id,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).not.toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/*                        inbox.merge / split / retext                         */
/* -------------------------------------------------------------------------- */

/** 一条待整理的收件箱记录（parsed 按同一套解析器现算，避免手写草稿） */
function pendingInbox(
  id: string,
  rawText: string,
  capturedAt: number,
  overrides: Record<string, unknown> = {},
) {
  return InboxItemSchema.parse({
    id,
    rawText,
    createdAt: capturedAt,
    updatedAt: capturedAt,
    capturedAt,
    parsed: parseQuickCapture(rawText, { now: NOW }),
    ...overrides,
  });
}

describe("inbox.merge", () => {
  it("按记录时间拼接原文（保留换行）、标题取最早那条、其余字段重新解析", () => {
    const snapshot = snapshotFrom({
      inbox: [
        pendingInbox("later", "开会 在教三", NOW + 2000),
        pendingInbox("early", "明天 交作业 #作业", NOW),
      ],
    });
    const plan = inboxMerge.run({ ids: ["later", "early"] }, makeCtx({ snapshot }));

    expect(plan.ops).toHaveLength(2);
    const patch = plan.ops[0]!;
    expect(patch).toMatchObject({ kind: "patch", entity: "inbox", id: "early" });
    expect(patch.data?.rawText).toBe("明天 交作业 #作业\n开会 在教三");
    expect(patch.data?.status).toBe("pending");
    expect(patch.data?.taskId).toBeNull();

    const parsed = patch.data?.parsed as ParsedDraft;
    expect(parsed.title).toBe("交作业"); // 标题取第一条
    expect(parsed.tags).toEqual(["作业"]); // 标签来自合并后的原文
    expect(parsed.location).toBe("教三"); // 地点来自第二条，也没有丢
    expect(parsed.startAt).not.toBeNull();

    // 其余条目软删除（保留墓碑，撤销时能救回来）
    expect(plan.ops[1]).toMatchObject({ kind: "delete", entity: "inbox", id: "later" });
    expect(plan.effects).toEqual([]);
  });

  it("三条合并 → 1 个 patch + 2 个 delete；顺序只看记录时间", () => {
    const snapshot = snapshotFrom({
      inbox: [
        pendingInbox("c", "丙", NOW + 3),
        pendingInbox("a", "甲", NOW + 1),
        pendingInbox("b", "乙", NOW + 2),
      ],
    });
    const plan = inboxMerge.run({ ids: ["c", "a", "b"] }, makeCtx({ snapshot }));
    expect(plan.ops).toHaveLength(3);
    expect(plan.ops[0]).toMatchObject({ kind: "patch", id: "a" });
    expect(plan.ops[0]?.data?.rawText).toBe("甲\n乙\n丙");
    expect(plan.ops.slice(1).map((op) => op.id)).toEqual(["b", "c"]);
  });

  it("少于两条 / id 重复 → validation_error", () => {
    const snapshot = snapshotFrom({ inbox: [pendingInbox("a", "一条", NOW)] });
    expect(() => inboxMerge.run({ ids: ["a"] }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
    expect(() => inboxMerge.run({ ids: ["a", "a"] }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "validation_error" }),
    );
  });

  it("包含已分诊的条目 → invalid_state；不存在的条目 → not_found", () => {
    const triaged = snapshotFrom({
      inbox: [
        pendingInbox("a", "一条", NOW),
        pendingInbox("b", "两条", NOW + 1, { status: "triaged" }),
      ],
    });
    expect(() => inboxMerge.run({ ids: ["a", "b"] }, makeCtx({ snapshot: triaged }))).toThrow(
      expect.objectContaining({ code: "invalid_state" }),
    );

    const missing = snapshotFrom({ inbox: [pendingInbox("a", "一条", NOW)] });
    expect(() => inboxMerge.run({ ids: ["a", "nope"] }, makeCtx({ snapshot: missing }))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  });
});

describe("inbox.split", () => {
  const numbered = "通知：\n1. 明天 交作业 #作业\n2. 周五 开会 在教三";

  it("按编号拆分：第一条沿用原 id，其余新建，每条独立解析", () => {
    const snapshot = snapshotFrom({ inbox: [pendingInbox("item", numbered, NOW)] });
    const plan = inboxSplit.run(
      { id: "item", mode: "numbering" },
      makeCtx({ ids: ["new-1", "new-2"], snapshot }),
    );

    expect(plan.ops).toHaveLength(3);
    expect(plan.ops[0]).toMatchObject({ kind: "patch", entity: "inbox", id: "item" });
    expect(plan.ops[0]?.data?.rawText).toBe("通知：");
    expect(plan.ops[0]?.data?.status).toBe("pending");

    expect(plan.ops[1]).toMatchObject({ kind: "create", entity: "inbox", id: "new-1" });
    expect(plan.ops[1]?.data).toMatchObject({
      rawText: "明天 交作业 #作业",
      status: "pending",
      capturedAt: NOW,
    });
    expect((plan.ops[1]?.data?.parsed as ParsedDraft).tags).toEqual(["作业"]);

    expect(plan.ops[2]).toMatchObject({ kind: "create", entity: "inbox", id: "new-2" });
    expect((plan.ops[2]?.data?.parsed as ParsedDraft).location).toBe("教三");
  });

  it("按行拆分：每行一条，行内文字原样保留（编号不剥）", () => {
    const snapshot = snapshotFrom({ inbox: [pendingInbox("item", "1. 交作业\n2. 开会", NOW)] });
    const plan = inboxSplit.run(
      { id: "item", mode: "lines" },
      makeCtx({ ids: ["new-1"], snapshot }),
    );
    expect(plan.ops).toHaveLength(2);
    expect(plan.ops[0]?.data?.rawText).toBe("1. 交作业");
    expect(plan.ops[1]?.data?.rawText).toBe("2. 开会");
  });

  it("默认按编号拆", () => {
    const snapshot = snapshotFrom({ inbox: [pendingInbox("item", "1. 甲\n2. 乙", NOW)] });
    const plan = inboxSplit.run({ id: "item" }, makeCtx({ ids: ["new-1"], snapshot }));
    expect(plan.ops).toHaveLength(2);
    expect(plan.ops[0]?.data?.rawText).toBe("甲");
  });

  it("拆不开（只有一行 / 没有编号）→ invalid_state", () => {
    const oneLine = snapshotFrom({ inbox: [pendingInbox("item", "就一句话", NOW)] });
    expect(() => inboxSplit.run({ id: "item" }, makeCtx({ snapshot: oneLine }))).toThrow(
      expect.objectContaining({ code: "invalid_state" }),
    );
    expect(() =>
      inboxSplit.run({ id: "item", mode: "lines" }, makeCtx({ snapshot: oneLine })),
    ).toThrow(expect.objectContaining({ code: "invalid_state" }));

    // 多行但没有编号：按编号拆拆不开，按行拆可以
    const multi = snapshotFrom({ inbox: [pendingInbox("item", "买牛奶\n洗衣服", NOW)] });
    expect(() => inboxSplit.run({ id: "item" }, makeCtx({ snapshot: multi }))).toThrow(
      expect.objectContaining({ code: "invalid_state" }),
    );
    expect(
      inboxSplit.run({ id: "item", mode: "lines" }, makeCtx({ ids: ["new-1"], snapshot: multi }))
        .ops,
    ).toHaveLength(2);
  });

  it("已分诊的条目不能拆（背后挂着任务）", () => {
    const snapshot = snapshotFrom({
      inbox: [pendingInbox("item", "1. 甲\n2. 乙", NOW, { status: "triaged", taskId: "task-1" })],
    });
    expect(() => inboxSplit.run({ id: "item" }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "invalid_state" }),
    );
  });
});

describe("inbox.retext", () => {
  const goal = GoalSchema.parse({
    id: "g1",
    title: "高数不挂科",
    createdAt: NOW - 5000,
    updatedAt: NOW - 5000,
  });

  it("改原文后重新解析；默认只沿用 @目标 绑定，不留旧时间", () => {
    const original = "明天 交作业 @高数";
    const parsed = parseQuickCapture(original, {
      now: NOW,
      goals: [{ id: "g1", title: "高数不挂科" }],
    });
    const snapshot = snapshotFrom({
      goal: [goal],
      inbox: [pendingInbox("item", original, NOW, { parsed })],
    });

    const plan = inboxRetext.run(
      { id: "item", rawText: "后天 交作业 #作业" },
      makeCtx({ snapshot }),
    );
    expect(plan.ops).toHaveLength(1);
    expect(plan.ops[0]).toMatchObject({ kind: "patch", entity: "inbox", id: "item" });
    expect(plan.ops[0]?.data?.rawText).toBe("后天 交作业 #作业");

    const next = plan.ops[0]?.data?.parsed as ParsedDraft;
    expect(next.title).toBe("交作业");
    expect(next.tags).toEqual(["作业"]);
    expect(next.startAt).toBe(parsed.startAt! + 86_400_000); // 时间以新原文为准
    // @目标 绑定不是文本能表达的，默认沿用
    expect(next.goalId).toBe("g1");
    expect(next.goalTitle).toBe("高数不挂科");
  });

  it("keepFields 点名时间/标签/地点时才沿用旧值", () => {
    const original = "明天下午3点 交作业 #作业 在教三";
    const parsed = parseQuickCapture(original, { now: NOW });
    const snapshot = snapshotFrom({ inbox: [pendingInbox("item", original, NOW, { parsed })] });

    const plan = inboxRetext.run(
      { id: "item", rawText: "交作业", keepFields: ["time", "tags", "location"] },
      makeCtx({ snapshot }),
    );
    const next = plan.ops[0]?.data?.parsed as ParsedDraft;
    expect(next.startAt).toBe(parsed.startAt);
    expect(next.tags).toEqual(["作业"]);
    expect(next.location).toBe("教三");
    expect(next.title).toBe("交作业");
  });

  it("mergeReparsed：新文本解析出来的值优先于旧值", () => {
    const previous = parseQuickCapture("明天 交作业 #作业", { now: NOW });
    const next = parseQuickCapture("后天 开会 #会议", { now: NOW });
    const merged = mergeReparsed(previous, next, ["time", "tags"]);
    expect(merged.startAt).toBe(next.startAt);
    expect(merged.tags).toEqual(["会议"]);
  });

  it("已分诊条目也能改原文：只写 rawText / parsed，不动状态与 taskId", () => {
    const snapshot = snapshotFrom({
      inbox: [pendingInbox("item", "旧原文", NOW, { status: "triaged", taskId: "task-1" })],
    });
    const plan = inboxRetext.run({ id: "item", rawText: "新原文" }, makeCtx({ snapshot }));
    expect(plan.ops[0]?.kind).toBe("patch");
    expect(plan.ops[0]?.data).not.toHaveProperty("status");
    expect(plan.ops[0]?.data).not.toHaveProperty("taskId");
  });

  it("空原文 → validation_error；条目不存在 → not_found", () => {
    const snapshot = snapshotFrom({ inbox: [pendingInbox("item", "旧原文", NOW)] });
    expect(() => inboxRetext.run({ id: "item", rawText: "   " }, makeCtx({ snapshot }))).toThrow(
      CommandError,
    );
    expect(() => inboxRetext.run({ id: "nope", rawText: "新原文" }, makeCtx({ snapshot }))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  });
});
