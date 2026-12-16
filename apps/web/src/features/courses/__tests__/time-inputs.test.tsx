import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  AssignmentSchema,
  CourseSchema,
  type HomeworkReminderConfig,
  type PeriodTime,
} from "@detter/shared";
import { AssignmentList } from "../AssignmentList";
import { CourseSettingsPanel } from "../CourseSettingsPanel";

/**
 * 课程 / 作业里的时间控件接线：
 * - 作业截止时刻默认仍是 23:59，可精确到任意分钟，改时间同步任务；
 * - 课程设置里节次 / 提醒时间仍按 HH:mm 校验，空值被拦下。
 */

const course = CourseSchema.parse({
  id: "course-time-1",
  name: "时间测试课",
  createdAt: 1,
  updatedAt: 1,
});

const dueAt = (year: number, month: number, day: number, hour: number, minute: number) =>
  new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

function makeAssignment(overrides: Record<string, unknown> = {}) {
  return AssignmentSchema.parse({
    id: "assignment-time-1",
    courseId: course.id,
    weekNo: 15,
    title: "课后习题 3.1",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

describe("AssignmentList：作业截止时刻", () => {
  function renderList(assignments: ReturnType<typeof makeAssignment>[] = []) {
    const onAdd = vi.fn();
    const onDueChange = vi.fn();
    render(
      <AssignmentList
        course={course}
        assignments={assignments}
        currentWeek={15}
        missingWeeks={[]}
        onAdd={onAdd}
        onStatusChange={() => undefined}
        onDueChange={onDueChange}
        onDelete={() => undefined}
      />,
    );
    return { onAdd, onDueChange };
  }
  it("新增作业：默认 23:59，点选日期后按 23:59 落库（不牺牲任意分钟）", async () => {
    const user = userEvent.setup();
    const { onAdd } = renderList();

    expect(screen.getByLabelText("作业截止时刻 · 小时")).toHaveValue("23");
    expect(screen.getByLabelText("作业截止时刻 · 分钟")).toHaveValue("59");

    fireEvent.change(screen.getByLabelText("作业截止日期"), {
      target: { value: "2026-12-27" },
    });
    await user.type(screen.getByLabelText("作业内容"), "课后习题 3.1");
    await user.click(screen.getByRole("button", { name: "记下" }));

    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith({
      weekNo: 15,
      title: "课后习题 3.1",
      dueAt: dueAt(2026, 12, 27, 23, 59),
    });
    // 记下后表单复位，时刻回到默认 23:59
    expect(screen.getByLabelText("作业截止时刻 · 小时")).toHaveValue("23");
    expect(screen.getByLabelText("作业截止时刻 · 分钟")).toHaveValue("59");
  });

  it("修改已有作业的截止时刻：23:59 → 23:35，日期保持不变", async () => {
    const user = userEvent.setup();
    const assignment = makeAssignment({ dueAt: dueAt(2026, 12, 27, 23, 59) });
    const { onDueChange } = renderList([assignment]);

    await user.click(screen.getByRole("button", { name: "修改「课后习题 3.1」的截止时间" }));
    expect(screen.getByLabelText("新截止日期")).toHaveValue("2026-12-27");
    expect(screen.getByLabelText("新截止时刻 · 小时")).toHaveValue("23");
    expect(screen.getByLabelText("新截止时刻 · 分钟")).toHaveValue("59");

    await user.selectOptions(screen.getByLabelText("新截止时刻 · 分钟"), "35");
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(onDueChange).toHaveBeenCalledTimes(1);
    expect(onDueChange).toHaveBeenCalledWith(assignment, dueAt(2026, 12, 27, 23, 35));
  });

  it("清除截止：回调 null；再次点开编辑可重新设时间", async () => {
    const user = userEvent.setup();
    const assignment = makeAssignment({ dueAt: dueAt(2026, 12, 27, 23, 59) });
    const { onDueChange } = renderList([assignment]);

    await user.click(screen.getByRole("button", { name: "修改「课后习题 3.1」的截止时间" }));
    await user.click(screen.getByRole("button", { name: "清除截止" }));
    expect(onDueChange).toHaveBeenCalledWith(assignment, null);

    // 再点开：默认时刻仍为 23:59
    await user.click(screen.getByRole("button", { name: "修改「课后习题 3.1」的截止时间" }));
    expect(screen.getByLabelText("新截止时刻 · 小时")).toHaveValue("23");
    expect(screen.getByLabelText("新截止时刻 · 分钟")).toHaveValue("59");
  });
});

describe("CourseSettingsPanel：节次 / 提醒时间", () => {
  const periodTimes: PeriodTime[] = [{ start: "08:00", end: "08:45" }];
  const reminder: HomeworkReminderConfig = { enabled: true, weekday: 7, time: "20:00" };

  function renderPanel(onSave = vi.fn(async () => undefined)) {
    render(
      <CourseSettingsPanel
        semesterStart="2026-09-07"
        periodTimes={periodTimes}
        homeworkReminder={reminder}
        onSave={onSave}
      />,
    );
    return onSave;
  }

  it("点选节次与提醒时间后保存：按 HH:mm 字面值传给 onSave", async () => {
    const user = userEvent.setup();
    const onSave = renderPanel();

    // 默认回显
    expect(screen.getByLabelText("第 1 节开始时间 · 小时")).toHaveValue("08");
    expect(screen.getByLabelText("第 1 节开始时间 · 分钟")).toHaveValue("00");
    expect(screen.getByLabelText("提醒时间 · 小时")).toHaveValue("20");

    await user.selectOptions(screen.getByLabelText("第 1 节开始时间 · 分钟"), "10");
    await user.selectOptions(screen.getByLabelText("第 1 节结束时间 · 小时"), "09");
    await user.selectOptions(screen.getByLabelText("第 1 节结束时间 · 分钟"), "45");
    await user.selectOptions(screen.getByLabelText("提醒时间 · 小时"), "21");
    await user.selectOptions(screen.getByLabelText("提醒时间 · 分钟"), "05");

    await user.click(screen.getByRole("button", { name: "保存课程设置" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith({
      semesterStart: "2026-09-07",
      periodTimes: [{ start: "08:10", end: "09:45" }],
      homeworkReminder: { enabled: true, weekday: 7, time: "21:05" },
    });
  });

  it("清空节次时间后保存：仍按 HH:mm 校验拦下，不调用 onSave", async () => {
    const user = userEvent.setup();
    const onSave = renderPanel();

    await user.click(screen.getByRole("button", { name: "第 1 节开始时间 · 清除" }));
    expect(screen.getByLabelText("第 1 节开始时间 · 小时")).toHaveValue("");
    expect(screen.getByLabelText("第 1 节开始时间 · 分钟")).toHaveValue("");

    await user.click(screen.getByRole("button", { name: "保存课程设置" }));
    expect(await screen.findByText("节次时间用 08:00 这种 24 小时格式")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });
});
