import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ToastProvider } from "@detter/ui";

/**
 * 通知中心（甲方反馈：移动端查看通知提醒没有适配、长标题溢出屏幕）。
 *
 * 覆盖：
 * - 桌面端：铃铛打开 role=dialog 的自定义通知面板（Popover），宽度受视口约束；
 *   标题完整换行不截断、正文两行预览、相对时间、未读点、最多 20 条、空态；
 * - 桌面端：点一条 → 乐观已读（POST { all:false, ids:[id] }）→ 跳转；失败重载纠正；
 *   已读条目只跳转不重复 POST；全部标为已读；Esc / 点外部关闭并还焦点；
 * - 移动端（<768px）：用 @detter/ui Sheet 底部弹出（portal 到 body），同样内容、
 *   不截断、触控目标 ≥44px、可滚动；关闭后留在原页面、焦点回到铃铛；
 * - 未登录不渲染；离线本地模式仍显示；TopBar / MobileHeader 两个入口都接上。
 *
 * fetch 全程 mock（不依赖真实网络）；matchMedia 用可控桩决定桌面/移动。
 */

const auth = vi.hoisted(() => ({
  value: {
    phase: "ready" as "checking" | "ready",
    offline: false,
    initialized: true,
    authenticated: true,
    deviceId: "test-device",
    version: "test",
    refresh: async () => undefined,
    markAuthenticated: () => undefined,
    logout: async () => undefined,
  },
}));

vi.mock("@/app/auth", () => ({
  useAuth: () => auth.value,
}));

import { NotificationCenter } from "@/components/shell/NotificationCenter";
import { MobileHeader, TopBar } from "@/components/shell/TopBar";

interface SeedNotification {
  id: string;
  taskId: string | null;
  title: string;
  body: string;
  url: string;
  createdAt: number;
  readAt: number | null;
}

type FakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const fetchMock = vi.fn<FakeFetch>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface RecordedRequest {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
  headers: Headers;
}

interface ServerOptions {
  /** 让 POST /read 挂起，用来观察乐观更新 */
  deferRead?: boolean;
  /** 让 POST /read 返回 500，用来验证失败重载纠正 */
  failRead?: boolean;
}

/**
 * 一个极简的通知服务端：GET 返回内存里的列表，POST /read 按 all / ids 改 read_at。
 * 只认这两个接口，出现别的请求直接抛错——避免测试偷偷依赖未 mock 的接口。
 */
function mockNotifications(seed: SeedNotification[], options: ServerOptions = {}) {
  let current = seed.map((item) => ({ ...item }));
  let failRead = options.failRead ?? false;
  const deferRead = options.deferRead ?? false;
  let releaseDeferred: (() => void) | null = null;
  const requests: RecordedRequest[] = [];

  fetchMock.mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    requests.push({ method, url, body, headers: new Headers(init?.headers) });

    if (method === "GET" && url.endsWith("/api/v1/reminders/notifications?limit=20")) {
      return jsonResponse({
        ok: true,
        data: {
          items: current,
          unreadCount: current.filter((item) => item.readAt === null).length,
        },
      });
    }

    if (method === "POST" && url.endsWith("/api/v1/reminders/notifications/read")) {
      if (deferRead) {
        await new Promise<void>((resolve) => {
          releaseDeferred = resolve;
        });
      }
      if (failRead) {
        return jsonResponse(
          { ok: false, error: { code: "internal_error", message: "写入失败" } },
          500,
        );
      }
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

  return {
    requests,
    current: () => current,
    releaseDeferredRead() {
      releaseDeferred?.();
      releaseDeferred = null;
    },
    setFailRead(value: boolean) {
      failRead = value;
    },
  };
}

const originalMatchMedia = window.matchMedia;

/** 桌面（≥768）还是移动（<768）：只影响 useIsMobile 的断点查询。 */
function setViewport(desktop: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: desktop && query.includes("min-width: 768px"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderCenter(initialPath = "/") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <NotificationCenter />
      <LocationProbe />
    </MemoryRouter>,
  );
}

const LONG_TITLE = "还有 3天：[Web应用开发] 课程大作业与期末项目设计说明（含演示与报告）";
const LONG_BODY =
  "距离截止还有 3 天，请尽快完成课程大作业；需要提交源码、实验报告与演示视频，并在课上做 5 分钟展示。";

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

function readItem(overrides: Partial<SeedNotification> = {}): SeedNotification {
  return {
    id: "n2",
    taskId: null,
    title: "Detter 测试提醒",
    body: "如果你看到这条消息，说明这个渠道是通的。",
    url: "/settings",
    createdAt: Date.now() - 10 * 60_000,
    readAt: Date.now() - 9 * 60_000,
    ...overrides,
  };
}

beforeEach(() => {
  auth.value = {
    phase: "ready",
    offline: false,
    initialized: true,
    authenticated: true,
    deviceId: "test-device",
    version: "test",
    refresh: async () => undefined,
    markAuthenticated: () => undefined,
    logout: async () => undefined,
  };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  setViewport(true);
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  vi.unstubAllGlobals();
});

describe("通知中心 · 桌面端", () => {
  it("点击铃铛打开 role=dialog 面板：完整标题可换行、正文两行预览、时间/未读点/操作都在", async () => {
    const user = userEvent.setup();
    const server = mockNotifications([unreadItem(), readItem()]);
    renderCenter();

    const bell = await screen.findByRole("button", { name: "提醒（1 条未读）" });
    expect(bell).toHaveAttribute("aria-haspopup", "dialog");
    expect(bell).toHaveAttribute("aria-expanded", "false");

    await user.click(bell);
    const dialog = await screen.findByRole("dialog", { name: "通知中心" });
    expect(bell).toHaveAttribute("aria-expanded", "true");

    // 桌面端是页面内弹层（非 portal），宽度受视口约束
    expect(dialog.className).toContain("w-[min(380px,calc(100vw-1.5rem))]");
    expect(dialog.className).toContain("max-w-[calc(100vw-1.5rem)]");
    expect(dialog).toBeVisible();

    // 首屏只拉 20 条
    await within(dialog).findByText(LONG_TITLE);
    const getRequest = server.requests.find((request) => request.method === "GET");
    expect(getRequest?.url).toBe("/api/v1/reminders/notifications?limit=20");

    // 标题完整可读：只换行（break-words），绝不 truncate
    const title = within(dialog).getByText(LONG_TITLE);
    expect(title).toHaveClass("break-words");
    expect(title).not.toHaveClass("truncate");
    expect(dialog.querySelector(".truncate")).toBeNull();

    // 正文是 2 行预览
    const body = within(dialog).getByText(LONG_BODY);
    expect(body).toHaveClass("line-clamp-2", "break-words");

    // 未读点 + 相对时间：未读行读「未读：」，已读行读「已读：」
    const list = within(dialog).getByRole("list", { name: "通知列表" });
    const rows = within(list).getAllByRole("button");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("未读：");
    expect(rows[0]).toHaveTextContent("5分钟前");
    expect(rows[0]?.querySelector(".bg-danger")).not.toBeNull();
    expect(rows[1]).toHaveTextContent("已读：");
    expect(rows[1]).toHaveTextContent("10分钟前");
    expect(rows[1]?.querySelector(".bg-danger")).toBeNull();

    // 两个入口按钮都在
    expect(within(dialog).getByRole("button", { name: "全部标为已读（1）" })).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: "提醒设置与全部通知" })).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: "关闭通知中心" })).toBeInTheDocument();
  });

  it("最多展示 20 条；未读超过 9 条时红点显示 9+，aria-label 仍报真实条数", async () => {
    const user = userEvent.setup();
    mockNotifications(
      Array.from({ length: 25 }, (_, index) => ({
        id: `n${index + 1}`,
        taskId: `task-${index + 1}`,
        title: `提醒 ${index + 1}：第 ${index + 1} 条通知`,
        body: `第 ${index + 1} 条通知的正文预览`,
        url: `/?task=task-${index + 1}`,
        createdAt: Date.now() - index * 60_000,
        readAt: null,
      })),
    );
    renderCenter();

    const bell = await screen.findByRole("button", { name: "提醒（25 条未读）" });
    expect(bell).toHaveTextContent("9+");
    await user.click(bell);

    const dialog = await screen.findByRole("dialog", { name: "通知中心" });
    await within(dialog).findByText("提醒 1：第 1 条通知");
    const list = within(dialog).getByRole("list", { name: "通知列表" });
    expect(within(list).getAllByRole("button")).toHaveLength(20);
    expect(within(list).getByText("提醒 20：第 20 条通知")).toBeInTheDocument();
    expect(within(list).queryByText("提醒 21：第 21 条通知")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "全部标为已读（25）" })).toBeEnabled();
  });

  it("点一条未读：先乐观减未读数（POST 未返回），再 POST ids 并跳到 /?task=<id>", async () => {
    const user = userEvent.setup();
    const server = mockNotifications([unreadItem(), readItem()], { deferRead: true });
    renderCenter();

    await user.click(await screen.findByRole("button", { name: "提醒（1 条未读）" }));
    const dialog = await screen.findByRole("dialog", { name: "通知中心" });
    const row = await within(dialog).findByRole("button", { name: /还有 3天/ });
    await user.click(row);

    // 请求还挂着：红点已经先减 1（乐观），页面已跳转
    await waitFor(() => expect(screen.getByRole("button", { name: "提醒" })).toBeInTheDocument());
    expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-1");
    const post = server.requests.find((request) => request.method === "POST");
    expect(post?.body).toEqual({ all: false, ids: ["n1"] });
    expect(post?.headers.get("x-detter-csrf")).toBe("1");

    // 面板关闭
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
    server.releaseDeferredRead();
    // 已读请求成功，不应触发额外全量刷新（只有初始 GET）
    await waitFor(() =>
      expect(server.requests.filter((request) => request.method === "GET")).toHaveLength(1),
    );
  });

  it("单条已读失败：乐观更新被重载纠正，未读数恢复，但跳转不受阻", async () => {
    const user = userEvent.setup();
    const server = mockNotifications(
      [unreadItem(), unreadItem({ id: "n3", title: "另一条提醒" })],
      { deferRead: true, failRead: true },
    );
    renderCenter();

    await user.click(await screen.findByRole("button", { name: "提醒（2 条未读）" }));
    const dialog = await screen.findByRole("dialog", { name: "通知中心" });
    const row = await within(dialog).findByRole("button", { name: /还有 3天/ });
    await user.click(row);

    // 乐观阶段：2 → 1
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "提醒（1 条未读）" })).toBeInTheDocument(),
    );
    expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-1");

    server.releaseDeferredRead();
    // 500 后重载列表，服务端仍是 2 条未读 → 红点纠正回 2
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "提醒（2 条未读）" })).toBeInTheDocument(),
    );
    const posts = server.requests.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ all: false, ids: ["n1"] });
    expect(server.requests.filter((request) => request.method === "GET")).toHaveLength(2);
  });

  it("点已读条目：只跳转不发 POST；/settings 兜底路径生效", async () => {
    const user = userEvent.setup();
    const server = mockNotifications([readItem()]);
    renderCenter();

    await user.click(await screen.findByRole("button", { name: "提醒" }));
    const dialog = await screen.findByRole("dialog", { name: "通知中心" });
    await user.click(await within(dialog).findByRole("button", { name: /Detter 测试提醒/ }));

    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/settings"));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
    expect(server.requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("「全部标为已读（n）」：POST all:true → 重载 → 红点消失、按钮置灰为（0）", async () => {
    const user = userEvent.setup();
    const server = mockNotifications([unreadItem(), readItem()]);
    renderCenter();

    await user.click(await screen.findByRole("button", { name: "提醒（1 条未读）" }));
    const dialog = await screen.findByRole("dialog", { name: "通知中心" });
    const markAll = await within(dialog).findByRole("button", { name: "全部标为已读（1）" });
    await user.click(markAll);

    await waitFor(() => {
      const post = server.requests.find((request) => request.method === "POST");
      expect(post?.body).toEqual({ all: true });
    });
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "全部标为已读（0）" })).toBeDisabled(),
    );
    expect(screen.getByRole("button", { name: "提醒" })).toBeInTheDocument();
    expect(within(dialog).getByText("全部已读")).toBeInTheDocument();
    const list = within(dialog).getByRole("list", { name: "通知列表" });
    for (const row of within(list).getAllByRole("button")) {
      expect(row).toHaveTextContent("已读：");
    }
    expect(server.requests.filter((request) => request.method === "GET")).toHaveLength(2);
  });

  it("空态：没有提醒时给出说明，保留设置入口，「全部标为已读（0）」不可点", async () => {
    const user = userEvent.setup();
    mockNotifications([]);
    renderCenter();

    await user.click(await screen.findByRole("button", { name: "提醒" }));
    const dialog = await screen.findByRole("dialog", { name: "通知中心" });
    expect(await within(dialog).findByText("暂时没有新提醒")).toBeInTheDocument();
    expect(within(dialog).getByText(/任务到点或临近截止时/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "全部标为已读（0）" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "提醒设置与全部通知" }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/settings"));
  });

  it("Esc 关闭并把焦点还给铃铛；点面板外部也关闭", async () => {
    const user = userEvent.setup();
    mockNotifications([unreadItem()]);
    renderCenter();

    const bell = await screen.findByRole("button", { name: "提醒（1 条未读）" });
    await user.click(bell);
    await screen.findByRole("dialog", { name: "通知中心" });

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
    expect(bell).toHaveFocus();

    await user.click(bell);
    await screen.findByRole("dialog", { name: "通知中心" });
    fireEvent.pointerDown(document.body);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
  });

  it("未登录不渲染铃铛、不轮询；离线本地模式仍显示并加载通知", async () => {
    auth.value = { ...auth.value, authenticated: false, offline: false };
    const server = mockNotifications([unreadItem()]);
    const { unmount } = renderCenter();
    expect(screen.queryByRole("button", { name: /提醒/ })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();

    auth.value = { ...auth.value, authenticated: false, offline: true };
    renderCenter();
    expect(await screen.findByRole("button", { name: "提醒（1 条未读）" })).toBeInTheDocument();
    await waitFor(() => expect(server.requests.length).toBeGreaterThan(0));
  });
});

describe("通知中心 · 移动端（<768px）", () => {
  beforeEach(() => {
    setViewport(false);
  });

  it("点击铃铛打开底部 Sheet：完整标题/正文两行、无截断、可滚动、触控目标 ≥44px", async () => {
    const user = userEvent.setup();
    mockNotifications([unreadItem(), readItem()]);
    const { container } = renderCenter();

    const bell = await screen.findByRole("button", { name: "提醒（1 条未读）" });
    expect(bell).toHaveAttribute("aria-expanded", "false");
    await user.click(bell);

    const sheet = await screen.findByRole("dialog", { name: "通知中心" });
    expect(bell).toHaveAttribute("aria-expanded", "true");
    // 底部 Sheet 是 portal 到 body 的，不是顶栏里 absolute 的小气泡
    expect(container).not.toContainElement(sheet);
    expect(sheet).toHaveAttribute("aria-modal", "true");
    expect(sheet.className).toContain("rounded-t-2xl");
    expect(sheet.className).toContain("max-h-[86dvh]");

    // 标题完整可换行、正文两行预览；Sheet 内没有任何 truncate
    const title = await within(sheet).findByText(LONG_TITLE);
    expect(title).toHaveClass("break-words");
    expect(title).not.toHaveClass("truncate");
    const body = within(sheet).getByText(LONG_BODY);
    expect(body).toHaveClass("line-clamp-2", "break-words");
    expect(sheet.querySelector(".truncate")).toBeNull();
    expect(within(sheet).getByText("5分钟前")).toBeInTheDocument();

    // 触控目标：整行 min-h-11（44px）；操作按钮 lg=44px；Sheet 关闭按钮 32 + after:-inset-1.5 = 44px
    const row = within(sheet).getByRole("button", { name: /还有 3天/ });
    expect(row).toHaveClass("min-h-11");
    expect(within(sheet).getByRole("button", { name: "全部标为已读（1）" })).toHaveClass("h-11");
    expect(within(sheet).getByRole("button", { name: "提醒设置与全部通知" })).toHaveClass("h-11");
    const close = within(sheet).getByRole("button", { name: "关闭面板" });
    expect(close).toHaveClass("size-8", "after:-inset-1.5");

    // 内容区可滚动（Sheet 的 body 容器）
    expect(sheet.querySelector(".overflow-y-auto")).not.toBeNull();
  });

  it("点一条未读：乐观已读并跳转；关闭后留在原页面，Esc / 遮罩都能关并还焦点", async () => {
    const user = userEvent.setup();
    const server = mockNotifications([unreadItem()]);
    renderCenter();

    const bell = await screen.findByRole("button", { name: "提醒（1 条未读）" });
    await user.click(bell);
    let sheet = await screen.findByRole("dialog", { name: "通知中心" });
    await user.click(await within(sheet).findByRole("button", { name: /还有 3天/ }));

    // 点击一条：POST 单条已读 + 跳转 + Sheet 关闭
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-1"));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
    const post = server.requests.find((request) => request.method === "POST");
    expect(post?.body).toEqual({ all: false, ids: ["n1"] });

    // 再打开：关闭（点遮罩）后仍留在原页面，不跳走
    const bellAfter = await screen.findByRole("button", { name: "提醒" });
    await user.click(bellAfter);
    sheet = await screen.findByRole("dialog", { name: "通知中心" });
    const scrim = sheet.previousElementSibling as HTMLElement;
    await user.click(scrim);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-1");

    // 再打开：Esc 关闭，焦点回到铃铛
    await user.click(bellAfter);
    await screen.findByRole("dialog", { name: "通知中心" });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(bellAfter).toHaveFocus());
    expect(screen.getByTestId("location")).toHaveTextContent("/?task=task-1");
  });

  it("移动端「提醒设置与全部通知」关闭 Sheet 并进设置页", async () => {
    const user = userEvent.setup();
    mockNotifications([unreadItem()]);
    renderCenter();

    await user.click(await screen.findByRole("button", { name: "提醒（1 条未读）" }));
    const sheet = await screen.findByRole("dialog", { name: "通知中心" });
    await user.click(within(sheet).getByRole("button", { name: "提醒设置与全部通知" }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/settings"));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
  });
});

describe("顶栏接入", () => {
  it("TopBar 的铃铛打开桌面通知面板；MobileHeader 的铃铛打开底部 Sheet", async () => {
    const user = userEvent.setup();
    mockNotifications([unreadItem()]);

    setViewport(true);
    const desktop = render(
      <MemoryRouter>
        <ToastProvider>
          <TopBar />
        </ToastProvider>
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole("button", { name: "提醒（1 条未读）" }));
    const desktopDialog = await screen.findByRole("dialog", { name: "通知中心" });
    expect(desktop.container).toContainElement(desktopDialog);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "通知中心" })).not.toBeInTheDocument(),
    );
    desktop.unmount();

    setViewport(false);
    const mobile = render(
      <MemoryRouter>
        <ToastProvider>
          <MobileHeader />
        </ToastProvider>
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole("button", { name: "提醒（1 条未读）" }));
    const sheet = await screen.findByRole("dialog", { name: "通知中心" });
    expect(mobile.container).not.toContainElement(sheet);
    expect(sheet.className).toContain("rounded-t-2xl");
  });
});
