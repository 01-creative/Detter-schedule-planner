import { describe, expect, it } from "vitest";
import { TaskSchema } from "../entities";
import { normalizeTag, normalizeTagList } from "../tags";

/**
 * 标签规范化（全站规则）。
 *
 * 反馈背景：单独输入「#XXX」时前导 # 没有被剥掉，库里出现 `#XXX`，
 * 搜索/联想/按标签匹配全部失配。这里钉住：无论从 UI、MCP、REST、同步写进来，
 * 解析/落库后的标签都不带前导 #。
 */
describe("normalizeTagList", () => {
  it("剥掉前导 #、去首尾空白、去重保序、丢空标签", () => {
    expect(normalizeTagList(["#作业", " 作业 ", "#数学", "", "   ", "##期末"])).toEqual([
      "作业",
      "数学",
      "期末",
    ]);
  });

  it("保留标签内部的 #（如 C#）与普通文字", () => {
    expect(normalizeTagList(["C#", "#C#", "第 1 章"])).toEqual(["C#", "第 1 章"]);
  });

  it("空值安全", () => {
    expect(normalizeTagList(null)).toEqual([]);
    expect(normalizeTagList(undefined)).toEqual([]);
    expect(normalizeTagList([])).toEqual([]);
  });

  it("normalizeTag 处理单个标签", () => {
    expect(normalizeTag("#作业")).toBe("作业");
    expect(normalizeTag("##")).toBeNull();
    expect(normalizeTag("  ")).toBeNull();
  });

  it("TaskSchema 解析时统一清洗标签（旧数据 / 外部接口都兜底）", () => {
    const task = TaskSchema.parse({
      id: "t1",
      title: "测试",
      createdAt: 1,
      updatedAt: 1,
      tags: ["#作业", "作业", " #数学 "],
    });
    expect(task.tags).toEqual(["作业", "数学"]);
  });

  it("TaskSchema：planeHidden 默认 false，可显式置 true", () => {
    const base = { id: "t1", title: "测试", createdAt: 1, updatedAt: 1 };
    expect(TaskSchema.parse(base).planeHidden).toBe(false);
    expect(TaskSchema.parse({ ...base, planeHidden: true }).planeHidden).toBe(true);
  });
});
