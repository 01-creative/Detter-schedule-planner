import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Course } from "@detter/shared";
import { TagField } from "../TagField";

/**
 * 标签输入的两个真实故障：
 *   1) 单独输入 "#XXX" 时，前导 # 被带进联想查询 → 课程匹配不上，界面还会显示「##XXX」；
 *   2) 匹配到课程后按回车，会同时生成「同名普通标签 + 课程绑定」两份。
 * 这组用例从用户输入出发钉住正确行为。
 */

function makeCourse(over: Partial<Course>): Course {
  return {
    id: "c-prob",
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    rev: 1,
    deviceId: "d",
    name: "概率统计（示例）",
    code: "MATH2001",
    teacher: "吴老师",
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

const courses = [makeCourse({})];

function Harness({ initialTags = [] }: { initialTags?: string[] }) {
  const [tags, setTags] = useState<string[]>(initialTags);
  const onChange = vi.fn((next: string[]) => setTags(next));
  return (
    <div>
      <TagField tags={tags} courses={courses} onChange={onChange} />
      <output data-testid="tags">{JSON.stringify(tags)}</output>
    </div>
  );
}

const tagsNow = () => JSON.parse(screen.getByTestId("tags").textContent ?? "[]") as string[];

describe("TagField：带 # 的输入也能正确联想与入库", () => {
  it("输入「#数学」能联想出课程（# 不进入查询词），点选后只绑定课程，不生成普通标签", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByLabelText("标签，用 # 分隔");

    await user.type(input, "#数学");
    expect(await screen.findByRole("listbox", { name: "标签联想" })).toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: /概率统计/ }));

    expect(tagsNow()).toEqual(["course:c-prob"]);
    expect(screen.getByText("概率统计（示例）")).toBeInTheDocument();
    expect(screen.queryByText("#数学")).not.toBeInTheDocument();
    expect(screen.queryByText("##数学")).not.toBeInTheDocument();
  });

  it("输入完整课程名「#概率统计（示例）」按回车：识别为课程并绑定，不再多出一个同名普通标签", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByLabelText("标签，用 # 分隔");

    await user.type(input, "#概率统计（示例）");
    await user.keyboard("{Enter}");

    expect(tagsNow()).toEqual(["course:c-prob"]);
  });

  it("新建标签：界面显示「#新标签」而不是「##新标签」，入库为不带 # 的标签", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByLabelText("标签，用 # 分隔");

    await user.type(input, "#新标签");
    const option = await screen.findByRole("option", { name: /新标签/ });
    expect(option.textContent).toContain("#新标签");
    expect(option.textContent).not.toContain("##");
    await user.keyboard("{Enter}");

    expect(tagsNow()).toEqual(["新标签"]);
    expect(screen.queryByText("##新标签")).not.toBeInTheDocument();
  });

  it("输入「#作业 #数学」按回车：前面的普通标签落库，最后一个学科词按普通标签落库（不误绑）", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByLabelText("标签，用 # 分隔");

    await user.type(input, "#作业 #数学");
    await user.keyboard("{Enter}");

    expect(tagsNow()).toEqual(["作业", "数学"]);
  });
});
