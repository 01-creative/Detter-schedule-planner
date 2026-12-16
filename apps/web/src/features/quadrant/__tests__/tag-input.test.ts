import { describe, expect, it } from "vitest";
import type { Course } from "@detter/shared";
import {
  boundCourseOf,
  isSubsequence,
  matchCourses,
  parseTagInput,
  withCourseTag,
  withoutCourseTag,
} from "../tag-input";

function course(over: Partial<Course>): Course {
  return {
    id: "c1",
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    rev: 1,
    deviceId: "d",
    name: "课程",
    code: "",
    teacher: "",
    credits: null,
    color: "#6366F1",
    semesterStart: null,
    weeklyHomework: false,
    note: "",
    archived: false,
    goalId: null,
    ...over,
  } as Course;
}

const probability = course({
  id: "c-prob",
  name: "概率统计（示例）",
  code: "MATH2001",
  teacher: "张老师",
});
const english = course({ id: "c-eng", name: "大学英语写作", code: "ENG1003", teacher: "李老师" });
const database = course({ id: "c-db", name: "数据库基础", code: "CS3004", teacher: "周老师" });
const all = [probability, english, database];

describe("parseTagInput", () => {
  it("没有 # 时整段算一个标签（不报错）", () => {
    expect(parseTagInput("概率统计")).toEqual(["概率统计"]);
    expect(parseTagInput("  学习 健康 ")).toEqual(["学习 健康"]);
  });

  it("有 # 时按 # 分割多个标签", () => {
    expect(parseTagInput("数学#作业#期末")).toEqual(["数学", "作业", "期末"]);
    expect(parseTagInput("#前#后#")).toEqual(["前", "后"]);
  });

  it("单独一个 #XXX：标签本体不包含 #", () => {
    expect(parseTagInput("#数学")).toEqual(["数学"]);
    expect(parseTagInput("  ##数学  ")).toEqual(["数学"]);
    expect(parseTagInput("#")).toEqual([]);
  });

  it("空输入返回空数组，重复标签去重", () => {
    expect(parseTagInput("   ")).toEqual([]);
    expect(parseTagInput("a#a#b")).toEqual(["a", "b"]);
  });
});

describe("isSubsequence", () => {
  it("按顺序出现即命中", () => {
    expect(isSubsequence("概统", "概率统计（示例）")).toBe(true);
    expect(isSubsequence("统计", "概率统计（示例）")).toBe(true);
    expect(isSubsequence("概英", "概率统计")).toBe(false);
  });
});

describe("matchCourses：智能联想", () => {
  it("打「概率统计」「统计」「概统」都能联想到概率统计", () => {
    expect(matchCourses(all, "概率统计")[0]?.course.id).toBe("c-prob");
    expect(matchCourses(all, "统计")[0]?.course.id).toBe("c-prob");
    expect(matchCourses(all, "概统")[0]?.course.id).toBe("c-prob");
  });

  it("打学科词「数学」也能联想到（课程名里没有这两个字）", () => {
    const hits = matchCourses(all, "数学");
    expect(hits.some((hit) => hit.course.id === "c-prob")).toBe(true);
  });

  it("带前导 # 的查询也能匹配（#数学 / #概率统计），不再把 # 当课程名的一部分", () => {
    expect(matchCourses(all, "#数学")[0]?.course.id).toBe("c-prob");
    expect(matchCourses(all, "#概率统计")[0]?.course.id).toBe("c-prob");
    expect(matchCourses(all, "  #ENG1003 ")[0]?.course.id).toBe("c-eng");
  });

  it("能按课号和老师搜到", () => {
    expect(matchCourses(all, "ENG1003")[0]?.course.id).toBe("c-eng");
    expect(matchCourses(all, "周老师")[0]?.course.id).toBe("c-db");
  });

  it("没有匹配时返回空数组（界面据此允许新建标签）", () => {
    expect(matchCourses(all, "完全不存在的课程")).toEqual([]);
    expect(matchCourses(all, "   ")).toEqual([]);
  });

  it("完全匹配排在前缀匹配前面", () => {
    const a = course({ id: "a", name: "物理" });
    const b = course({ id: "b", name: "物理实验" });
    const hits = matchCourses([b, a], "物理");
    expect(hits[0]?.course.id).toBe("a");
  });
});

describe("课程绑定标签", () => {
  it("boundCourseOf 能按 course:<id> 找回课程", () => {
    const task = { tags: ["作业", "course:c-prob"] };
    expect(boundCourseOf(task, all)?.name).toBe("概率统计（示例）");
    expect(boundCourseOf({ tags: ["作业"] }, all)).toBeNull();
  });

  it("绑定新课程会替换旧的绑定（一门课一个）", () => {
    const next = withCourseTag(["作业", "course:c-prob"], english);
    expect(next.filter((tag) => tag.startsWith("course:"))).toEqual(["course:c-eng"]);
    expect(next).toContain("作业");
  });

  it("解绑只去掉课程标签，普通标签保留", () => {
    expect(withoutCourseTag(["作业", "course:c-prob"])).toEqual(["作业"]);
  });
});
