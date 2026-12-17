import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ToastProvider } from "@detter/ui";
import { RecentRemindersCard } from "@/features/settings/reminders/RecentRemindersCard";

/**
 * 设置页「最近提醒」卡片（甲方反馈：移动端提醒卡片溢出）。
 *
 * 覆盖：
 * - 375px 下的排版约束：头部操作按钮组可换行且独占一行、标题/正文 break-words、
 *   卡片内没有任何 truncate；点击行与按钮的触控高度 ≥44px；
 * - 点击未读通知：POST 单条已读、刷新列表、跳到通知给的站内路径；
 * - 全部已读：POST all:true、刷新、提示已标记条数。
 *
 * jsdom 不算真实布局，所以布局要求用「关键类名 + 禁止 truncate」钉回归；
 * 真实 375px 渲染由移动端 QA 截图另行确认。
 */

type FakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const fetchMock = vi.fn<FakeFetch>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface SeedNotification {
  id: string;
  taskId: string | null;
  title: string;
  body: string;
  url: string;
  createdAt: number;
  readAt: number | null;
}

const LONG_TITLE = "还有 3天：[Web应用开发] 课程大作业与期末项目设计说明（含演示与报告）";
const LONG_BODY =
  "距离截止还有 3 天，请尽快完成课程大作业；需要提交源码、实验报告与演示视频，并在课上做 5 分钟展示。";

function mockRemindersServer(seed: SeedNotification[]) {
  let current = seed.map((item) => ({ ...item }));
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];

  fetchMock.mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    requests.push({ method, url, body });

    if (method === "GET" && url.endsWith("/api/v1/reminders/notifications?limit=5")) {
      return jsonResponse({
        ok: true,
        data: {
          items: current,
          unreadCount: current.filter((item) => item.readAt === null).length,
        },
      });
    }

    if (method === "POST" && url.endsWith("/api/v1/reminders/notifications/read")) {
      if (body?.all === true) {
        let updated = 0;
        current = current.map((item) => {
          if (item.readAt !== null) return item;
          updated += 1;
          return { ...item, readAt: Date.now() };
        });
        return jsonResponse({ ok: true, data: { updated } });
      }
      const ids = Array.isArray(body?.ids) ? (body.ids as string[]) : [];
      let updated = 0;
      current = current.map((item) => {
        if (item.readAt !== null || !ids.includes(item.id)) return item;
        updated += 1;
        return { ...item, readAt: Date.now() };
      });
      return jsonResponse({ ok: true, data: { updated } });
    }

    throw new Error(`测试里出现了未预期的请求：${method} ${url}`);
  });

  return { requests };
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderCard() {
  return render(
    <MemoryRouter initialEntries={["/settings"]}>
      <ToastProvider>
        <RecentRemindersCard />
        <LocationProbe />
      </ToastProvider>
    </MemoryRouter>,
  );
}

function unreadItem(overrides: Partial<SeedNotification> = {}): SeedNotification {
  return {
    id: "n1",
    taskId: "task-1",
    title: LONG_TITLE,
    body: LONG_BODY,
    url: "/?task=task-1",
    createdAt: Date.now() - 5 * 60_000,
    readAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("最近提醒卡片 · 移动端排版", () => {
  it("头部按钮组可换行不溢出；长标题/正文完整换行不截断；整行与按钮触控高度足够", async () => {
    mockRemindersServer([unreadItem()]);
    const { container } = renderCard();

    const title = await screen.findByText(LONG_TITLE);
    const body = screen.getByText(LONG_BODY);

    // 标题与正文都允许断词换行；卡片里不能再出现 truncate（长标题曾被截成一条横线）
    expect(title).toHaveClass("break-words");
    expect(title).not.toHaveClass("truncate");
    expect(body).toHaveClass("break-words");
    expect(container.querySelector(".truncate")).toBeNull();

    // 头部按钮组在窄屏独占一行并允许换行；宽屏再回到右侧
    const refresh = screen.getByRole("button", { name: "刷新" });
    const actions = refresh.parentElement;
    expect(actions).toHaveClass("flex-wrap", "w-full", "sm:w-auto");
    expect(actions).toContainElement(screen.getByRole("button", { name: "立即检查" }));
    expect(actions).toContainElement(screen.getByRole("button", { name: "全部已读" }));
    expect(actions?.parentElement).toHaveClass("flex-wrap");

    // 行按钮 min-h-11（44px）：手机上标题 + 正文两行点击区足够大；时间仍在行内不换行
    const row = screen.getByRole("button", { name: /课程大作业/ });
    expect(row).toHaveClass("min-h-11");
    expect(within(row).getByText("5分钟前")).toBeInTheDocument();
  });

  it("空态文案与刷新入口保持可用", async () => {
    mockRemindersServer([]);
    renderCard();
    expect(await screen.findByText(/这里会显示「应用内通知」渠道写下的提醒/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "全部已读" })).toBeDisabled();
  });
});

describe("最近提醒卡片 · 交互", () => {
  it("点未读通知：POST 单条已读 → 刷新列表 → 跳到通知的站内路径", async () => {
    const user = userEvent.setup();
    const server = mockRemindersServer([unreadItem()]);
    renderCard();

    const row = await screen.findByRole("button", { name: /课程大作业/ });
    await user.click(row);

    await waitFor(() => {
      const post = server.requests.find((request) => request.method === "POST");
      expect(post?.body).toEqual({ all: false, ids: ["n1"] });
    });
    expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-1");
    await waitFor(() =>
      expect(server.requests.filter((request) => request.method === "GET")).toHaveLength(2),
    );
  });

  it("全部已读：POST all:true → 刷新 → 未读徽标消失并提示标记条数", async () => {
    const user = userEvent.setup();
    const server = mockRemindersServer([unreadItem()]);
    renderCard();

    await screen.findByText(LONG_TITLE);
    expect(screen.getByText("1 条未读")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "全部已读" }));

    await waitFor(() => {
      const post = server.requests.find((request) => request.method === "POST");
      expect(post?.body).toEqual({ all: true });
    });
    expect(await screen.findByText("已标记 1 条为已读")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("1 条未读")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "全部已读" })).toBeDisabled();
  });
});
