import { describe, expect, it } from "vitest";
import { CourseSchema, GoalSchema, InboxItemSchema, TaskSchema } from "@detter/shared";
import { searchAll, scoreFields, tokenizeQuery, type SearchData } from "../searchModel";

/**
 * 全局搜索纯模型：命中规则、排序、分组、截断。
 * 这里只测「怎么搜」，UI 键盘与跳转由 GlobalSearchDialog.test.tsx 与浏览器 QA 覆盖。
 */

const BASE = 1_800_000_000_000;

function task(overrides: Record<string, unknown> = {}) {
  return TaskSchema.parse({
    id: `task-${Math.random().toString(36).slice(2, 8)}`,
    title: "写周报",
    createdAt: BASE,
    updatedAt: BASE,
    ...overrides,
  });
}

function goal(overrides: Record<string, unknown> = {}) {
  return GoalSchema.parse({
    id: `goal-${Math.random().toString(36).slice(2, 8)}`,
    title: "本学期目标",
    createdAt: BASE,
    updatedAt: BASE,
    ...overrides,
  });
}

function course(overrides: Record<string, unknown> = {}) {
  return CourseSchema.parse({
    id: `course-${Math.random().toString(36).slice(2, 8)}`,
    name: "概率统计（示例）",
    createdAt: BASE,
    updatedAt: BASE,
    ...overrides,
  });
}

function inbox(overrides: Record<string, unknown> = {}) {
  return InboxItemSchema.parse({
    id: `inbox-${Math.random().toString(36).slice(2, 8)}`,
    rawText: "随手记一条",
    capturedAt: BASE,
    createdAt: BASE,
    updatedAt: BASE,
    ...overrides,
  });
}

function data(partial: Partial<SearchData> = {}): SearchData {
  return { tasks: [], goals: [], courses: [], inbox: [], ...partial };
}

describe("tokenizeQuery / scoreFields", () => {
  it("空白分词、去大小写；空查询无词", () => {
    expect(tokenizeQuery("  T-12   概率 ")).toEqual(["t-12", "概率"]);
    expect(tokenizeQuery("   ")).toEqual([]);
  });

  it("标题精确 > 前缀 > 包含 > 备注；AND 要求每个词都命中", () => {
    const fields = [
      { key: "标题", value: "写周报", weight: 10 },
      { key: "备注", value: "周五前发给老师", weight: 4 },
    ];
    const exact = scoreFields(fields, ["写周报"])!;
    const prefix = scoreFields(fields, ["写周"])!;
    const contains = scoreFields(fields, ["周报"])!;
    const notes = scoreFields(fields, ["老师"])!;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(contains);
    expect(contains).toBeGreaterThan(notes);
    expect(scoreFields(fields, ["写周报", "老师"])).not.toBeNull();
    expect(scoreFields(fields, ["写周报", "不存在的词"])).toBeNull();
  });
});

describe("searchAll：任务", () => {
  it("按标题/编号/标签/备注/地点命中，大小写不敏感", () => {
    const tasks = [
      task({ id: "t-title", title: "复习线代第三章", updatedAt: BASE + 10 }),
      task({ id: "t-seq", title: "交作业", seq: 12, updatedAt: BASE + 9 }),
      task({ id: "t-tag", title: "组会", tags: ["学生工作", "会议"], updatedAt: BASE + 8 }),
      task({
        id: "t-notes",
        title: "电话",
        notes: "记得问概率统计的考试范围",
        updatedAt: BASE + 7,
      }),
      task({ id: "t-loc", title: "取快递", location: "菜鸟驿站", updatedAt: BASE + 6 }),
    ];

    expect(searchAll(data({ tasks }), "线代").flat.map((hit) => hit.id)).toEqual(["t-title"]);
    expect(searchAll(data({ tasks }), "T-12").flat.map((hit) => hit.id)).toEqual(["t-seq"]);
    expect(searchAll(data({ tasks }), "t-12").flat.map((hit) => hit.id)).toEqual(["t-seq"]);
    expect(searchAll(data({ tasks }), "学生工作").flat.map((hit) => hit.id)).toEqual(["t-tag"]);
    expect(searchAll(data({ tasks }), "考试范围").flat.map((hit) => hit.id)).toEqual(["t-notes"]);
    expect(searchAll(data({ tasks }), "菜鸟").flat.map((hit) => hit.id)).toEqual(["t-loc"]);
  });

  it("多词 AND 可跨字段；结果带 T-编号/Q/截止等 meta", () => {
    const tasks = [
      task({
        id: "t-both",
        title: "写周报",
        seq: 7,
        notes: "发给张老师",
        quadrant: 1,
        dueAt: BASE + 86_400_000,
        tags: ["工作", "每周"],
      }),
      task({ id: "t-only", title: "写周报", notes: "自己看" }),
    ];

    const results = searchAll(data({ tasks }), "周报 张老师");
    expect(results.flat.map((hit) => hit.id)).toEqual(["t-both"]);
    const hit = results.flat[0]!;
    expect(hit.kind).toBe("task");
    expect(hit.subtitle).toContain("T-7");
    expect(hit.subtitle).toContain("Q1");
    expect(hit.subtitle).toContain("截止");
    expect(hit.subtitle).toContain("#工作");
  });

  it("标题越贴近排名越前；同分按 updatedAt 倒序", () => {
    const tasks = [
      task({ id: "contains", title: "本周周报模板", updatedAt: BASE + 100 }),
      task({ id: "exact", title: "周报", updatedAt: BASE + 1 }),
      task({ id: "prefix", title: "周报整理", updatedAt: BASE + 50 }),
      task({ id: "notes", title: "别的", notes: "记得写周报", updatedAt: BASE + 200 }),
    ];
    const ids = searchAll(data({ tasks }), "周报").flat.map((hit) => hit.id);
    expect(ids[0]).toBe("exact");
    expect(ids.indexOf("prefix")).toBeLessThan(ids.indexOf("contains"));
    expect(ids.indexOf("contains")).toBeLessThan(ids.indexOf("notes"));

    const same = [
      task({ id: "old", title: "周报", updatedAt: BASE + 1 }),
      task({ id: "new", title: "周报", updatedAt: BASE + 9 }),
    ];
    expect(searchAll(data({ tasks: same }), "周报").flat.map((hit) => hit.id)).toEqual([
      "new",
      "old",
    ]);
  });

  it("已完成/进行中/日程在 meta 里有标注", () => {
    const tasks = [
      task({ id: "done", title: "交报告", status: "done", kind: "task" }),
      task({ id: "event", title: "交报告课", status: "todo", kind: "event" }),
    ];
    const hits = searchAll(data({ tasks }), "交报告").flat;
    expect(hits.find((hit) => hit.id === "done")?.subtitle).toContain("已完成");
    expect(hits.find((hit) => hit.id === "event")?.subtitle).toContain("日程");
  });
});

describe("searchAll：目标 / 课程 / 收件箱", () => {
  it("目标：标题、描述、里程碑；meta 带状态", () => {
    const goals = [
      goal({ id: "g-title", title: "通过英语六级" }),
      goal({ id: "g-desc", title: "锻炼", description: "每周跑步三次" }),
      goal({
        id: "g-ms",
        title: "毕设",
        milestones: [{ id: "m1", title: "开题报告", done: false }],
      }),
    ];
    expect(searchAll(data({ goals }), "六级").flat.map((hit) => hit.id)).toEqual(["g-title"]);
    expect(searchAll(data({ goals }), "跑步").flat.map((hit) => hit.id)).toEqual(["g-desc"]);
    expect(searchAll(data({ goals }), "开题").flat.map((hit) => hit.id)).toEqual(["g-ms"]);
    expect(searchAll(data({ goals }), "六级").flat[0]?.subtitle).toContain("目标 · 进行中");
  });

  it("课程：课程名、老师、课号、备注；meta 带老师与课号", () => {
    const courses = [
      course({ id: "c-name", name: "概率统计（示例）" }),
      course({ id: "c-teacher", name: "大学英语写作", teacher: "李老师", code: "ENG1003" }),
      course({ id: "c-code", name: "数据库基础", teacher: "周老师", code: "CS3004" }),
      course({ id: "c-note", name: "通识课程", note: "周五交论文" }),
    ];
    expect(searchAll(data({ courses }), "概率").flat.map((hit) => hit.id)).toEqual(["c-name"]);
    expect(searchAll(data({ courses }), "李老师").flat.map((hit) => hit.id)).toEqual(["c-teacher"]);
    expect(searchAll(data({ courses }), "cs3004").flat.map((hit) => hit.id)).toEqual(["c-code"]);
    expect(searchAll(data({ courses }), "论文").flat.map((hit) => hit.id)).toEqual(["c-note"]);
    const teacherHit = searchAll(data({ courses }), "李老师").flat[0]!;
    expect(teacherHit.subtitle).toContain("李老师");
    expect(teacherHit.subtitle).toContain("ENG1003");
  });

  it("收件箱：原文与解析标题/备注；meta 带状态与摘要", () => {
    const items = [
      inbox({ id: "i-raw", rawText: "周五下午去教务处盖章" }),
      inbox({
        id: "i-title",
        rawText: "某条原文",
        parsed: { title: "整理报销材料", notes: "找财务处" },
        status: "triaged",
      }),
    ];
    expect(searchAll(data({ inbox: items }), "盖章").flat.map((hit) => hit.id)).toEqual(["i-raw"]);
    const hit = searchAll(data({ inbox: items }), "报销").flat[0]!;
    expect(hit.id).toBe("i-title");
    expect(hit.title).toBe("整理报销材料");
    expect(hit.subtitle).toContain("已分诊");
    expect(searchAll(data({ inbox: items }), "财务处").flat.map((item) => item.id)).toEqual([
      "i-title",
    ]);
  });
});

describe("searchAll：分组、截断与空态", () => {
  it("空查询/纯空白返回空结果", () => {
    const input = data({ tasks: [task({ title: "写周报" })] });
    expect(searchAll(input, "")).toMatchObject({ groups: [], flat: [], total: 0 });
    expect(searchAll(input, "   ")).toMatchObject({ groups: [], flat: [], total: 0 });
  });

  it("没有命中时返回空，不报错", () => {
    const input = data({ tasks: [task({ title: "写周报" })], courses: [course()] });
    expect(searchAll(input, "完全不存在的关键词").total).toBe(0);
  });

  it("分组顺序固定为任务→目标→课程→收件箱，总数相加", () => {
    const input = data({
      tasks: [task({ id: "t1", title: "周报" })],
      goals: [goal({ id: "g1", title: "周报目标" })],
      courses: [course({ id: "c1", name: "周报写作" })],
      inbox: [inbox({ id: "i1", rawText: "周报草稿" })],
    });
    const results = searchAll(input, "周报");
    expect(results.groups.map((group) => group.kind)).toEqual(["task", "goal", "course", "inbox"]);
    expect(results.groups.map((group) => group.label)).toEqual(["任务", "目标", "课程", "收件箱"]);
    expect(results.total).toBe(4);
    expect(results.flat).toHaveLength(4);
  });

  it("每组最多 5 条，但保留 total；flat 只含截断后的结果", () => {
    const tasks = Array.from({ length: 7 }, (_, index) =>
      task({ id: `t${index}`, title: `周报 ${index}`, updatedAt: BASE + index }),
    );
    const results = searchAll(data({ tasks }), "周报");
    expect(results.groups[0]?.results).toHaveLength(5);
    expect(results.groups[0]?.total).toBe(7);
    expect(results.flat).toHaveLength(5);
    expect(results.total).toBe(7);

    const limited = searchAll(data({ tasks }), "周报", 2);
    expect(limited.groups[0]?.results).toHaveLength(2);
    expect(limited.groups[0]?.total).toBe(7);
  });
});
