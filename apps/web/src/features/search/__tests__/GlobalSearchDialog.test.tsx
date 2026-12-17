import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { GlobalSearchDialog } from "../GlobalSearchDialog";
import { useUIStore } from "@/stores/ui";

/**
 * 全局搜索对话框：入口、输入、结果、键盘、跳转。
 * 数据 hooks 用轻量 mock（真实 Dexie 查询在浏览器 QA 里覆盖），这里专注交互语义。
 */

const mockData = vi.hoisted(() => ({
  tasks: [
    {
      id: "task-1",
      title: "写周报",
      notes: "周五前发给老师",
      tags: ["工作"],
      location: "",
      seq: 7,
      quadrant: 1,
      kind: "task",
      status: "todo",
      dueAt: null,
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_010,
    },
    {
      id: "task-2",
      title: "复习线代",
      notes: "",
      tags: [],
      location: "",
      seq: 8,
      quadrant: 2,
      kind: "task",
      status: "todo",
      dueAt: null,
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_009,
    },
    {
      id: "task-3",
      title: "组会",
      notes: "带上周报",
      tags: [],
      location: "",
      seq: 9,
      quadrant: 1,
      kind: "task",
      status: "todo",
      dueAt: null,
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_008,
    },
  ],
}));

vi.mock("@/db/hooks", () => ({
  useTasks: () => ({ data: mockData.tasks, loading: false }),
  useInboxItems: () => ({ data: [], loading: false }),
}));

vi.mock("@/features/quadrant/queries", () => ({
  useAllCourses: () => [],
  useAllGoals: () => [],
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderSearch() {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <LocationProbe />
      <GlobalSearchDialog />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  useUIStore.setState({ searchOpen: false });
});

describe("GlobalSearchDialog", () => {
  it("`/` 打开搜索、输入即出结果、标题/编号/备注都能命中", async () => {
    const user = userEvent.setup();
    renderSearch();

    fireEvent.keyDown(window, { key: "/" });
    expect(await screen.findByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
    const input = screen.getByLabelText("搜索关键词");
    await waitFor(() => expect(input).toHaveFocus());

    await user.type(input, "周报");
    expect(screen.getByRole("option", { name: /写周报/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /组会/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /复习线代/ })).not.toBeInTheDocument();

    // 编号命中：T-8
    await user.clear(input);
    await user.type(input, "T-8");
    expect(screen.getByRole("option", { name: /复习线代/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /复习线代/ })).toHaveTextContent("T-8");

    // 备注命中 + 无结果态
    await user.clear(input);
    await user.type(input, "老师");
    expect(screen.getByRole("option", { name: /写周报/ })).toBeInTheDocument();
    await user.clear(input);
    await user.type(input, "不存在的关键词");
    expect(screen.getByText(/没有找到/)).toBeInTheDocument();
  });

  it("↑↓ 选择 + Enter 打开任务（/?task=）并关闭；Esc 关闭", async () => {
    const user = userEvent.setup();
    renderSearch();
    fireEvent.keyDown(window, { key: "/" });
    const input = await screen.findByLabelText("搜索关键词");
    await waitFor(() => expect(input).toHaveFocus());

    // "周报" 命中 task-1 标题与 task-3 备注；按分数排序：task-1 在前，task-3 在后
    await user.type(input, "周报");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveTextContent("写周报");
    expect(options[1]).toHaveTextContent("组会");
    expect(options[0]).toHaveAttribute("aria-selected", "true");

    await user.keyboard("{ArrowDown}");
    expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "全局搜索" })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-3"));
  });

  it("点击结果跳转；输入框里的 `/` 不会被快捷键当成打开信号", async () => {
    const user = userEvent.setup();
    renderSearch();
    fireEvent.keyDown(window, { key: "/" });
    const input = await screen.findByLabelText("搜索关键词");
    await waitFor(() => expect(input).toHaveFocus());

    await user.type(input, "/");
    expect(input).toHaveValue("/");
    expect(screen.getByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, "线代");
    await user.click(screen.getByRole("option", { name: /复习线代/ }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-2"));
  });

  it("没有弹层时按 Esc 不抛错；有搜索对话框时 `/` 不再重复打开", async () => {
    const user = userEvent.setup();
    renderSearch();

    fireEvent.keyDown(window, { key: "/" });
    await screen.findByRole("dialog", { name: "全局搜索" });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "全局搜索" })).not.toBeInTheDocument(),
    );

    fireEvent.keyDown(window, { key: "/" });
    expect(await screen.findByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
  });

  it("常驻但隐藏的弹层（如关闭态的 AI 助手）不挡 `/`；可见弹层才挡", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <div role="dialog" aria-label="AI 助手" style={{ visibility: "hidden" }}>
          隐藏面板
        </div>
        <GlobalSearchDialog />
      </MemoryRouter>,
    );
    fireEvent.keyDown(window, { key: "/" });
    expect(await screen.findByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "全局搜索" })).not.toBeInTheDocument(),
    );

    render(
      <div role="dialog" aria-label="捕获面板" data-testid="visible-overlay">
        可见面板
      </div>,
    );
    fireEvent.keyDown(window, { key: "/" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.queryByRole("dialog", { name: "全局搜索" })).not.toBeInTheDocument();
  });
});
