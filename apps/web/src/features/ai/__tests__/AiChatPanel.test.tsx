import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ToastProvider } from "@detter/ui";
import { AiChatPanel } from "@/features/ai/AiChatPanel";
import { MobileHeader, TopBar } from "@/components/shell/TopBar";
import { useUIStore } from "@/stores/ui";

/**
 * AI 助手面板的交互验收（mock fetch 驱动真实 api 客户端与 hook）。
 *
 * 覆盖：
 * - 打开面板（含 TopBar / MobileHeader 两个入口）→ 切换预设 → 输入文字 → 发送 → 渲染回复与工具调用折叠条；
 * - 粘贴截图进入附件预览、可移除、纯图片也能发送；
 * - Enter 发送 / Shift+Enter 换行 / 输入法组词回车不误发；
 * - 未配置密钥：toast + 面板内错误 + 重试 / 去设置入口；
 * - Esc 关闭并把焦点还给触发按钮。
 *
 * 图片压缩（canvas）在 jsdom 里不可用：这里只 mock `prepareImageFiles`，其余纯函数走真实实现。
 */

vi.mock("@/features/ai/image-compress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/ai/image-compress")>();
  return {
    ...actual,
    prepareImageFiles: vi.fn(async (files: readonly File[]) =>
      files.map(() => "data:image/jpeg;base64,AAAA"),
    ),
  };
});

vi.mock("@/app/auth", () => ({
  useAuth: () => ({
    phase: "ready",
    authenticated: true,
    offline: false,
    logout: async () => undefined,
  }),
}));

vi.mock("@/lib/notifications", () => ({
  useNotificationFeed: () => ({
    items: [],
    unread: 0,
    markAllRead: async () => undefined,
  }),
}));

type FakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const fetchMock = vi.fn<FakeFetch>();
let chatRequests: Array<{ body: Record<string, unknown>; headers: Headers }> = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const CONFIG = {
  provider: "deepseek",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-chat",
  customBaseUrl: null,
  customModel: null,
  keyConfigured: true,
  presets: [
    {
      id: "add-task",
      name: "记为任务",
      description: "把通知文字或截图发来，自动提取并建成任务",
      icon: "list-plus",
      default: true,
    },
    {
      id: "triage-inbox",
      name: "整理收件箱",
      description: "把收件箱里的待办整理成任务与日程，并汇报结果",
      icon: "inbox",
      default: false,
    },
    {
      id: "plan-today",
      name: "今日安排",
      description: "只读查看今天的日程与任务，给出简短安排建议",
      icon: "calendar-days",
      default: false,
    },
    {
      id: "free",
      name: "自由对话",
      description: "按你的要求查询或操作 Detter 内部数据",
      icon: "message-square",
      default: false,
    },
  ],
  limits: { maxImages: 4, maxMessages: 40, maxRequestBytes: 921_600 },
};

type ChatResponder = (
  body: Record<string, unknown>,
  headers: Headers,
) => Response | Promise<Response>;

function mockApi(chat: ChatResponder, options: { keyConfigured?: boolean } = {}): void {
  chatRequests = [];
  fetchMock.mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.endsWith("/api/v1/ai/chat/config")) {
      return jsonResponse({
        ok: true,
        data: { ...CONFIG, keyConfigured: options.keyConfigured ?? true },
      });
    }
    if (method === "POST" && url.endsWith("/api/v1/ai/chat")) {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      chatRequests.push({ body, headers });
      return chat(body, headers);
    }
    throw new Error(`测试里出现了未预期的请求：${method} ${url}`);
  });
}

function assistantReply(content: string, toolCalls: unknown[] = []): Response {
  return jsonResponse({
    ok: true,
    data: {
      message: { role: "assistant", content },
      toolCalls,
      model: "deepseek-chat",
    },
  });
}

function Harness() {
  const toggle = useUIStore((state) => state.toggleAiPanel);
  return (
    <>
      <button type="button" onClick={toggle}>
        打开 AI 助手
      </button>
      <AiChatPanel />
    </>
  );
}

function renderPanel() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <Harness />
      </ToastProvider>
    </MemoryRouter>,
  );
}

async function openPanel(user: ReturnType<typeof userEvent.setup>) {
  renderPanel();
  await user.click(screen.getByRole("button", { name: "打开 AI 助手" }));
  const textarea = await screen.findByLabelText("输入给 AI 的消息");
  await waitFor(() => expect(textarea).toHaveFocus());
  return textarea;
}

function pasteScreenshot(target: HTMLElement): void {
  fireEvent.paste(target, {
    clipboardData: {
      items: [
        {
          type: "image/png",
          getAsFile: () => new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" }),
        },
      ],
    },
  });
}

beforeEach(() => {
  useUIStore.setState({ aiPanelOpen: false });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AI 助手面板", () => {
  it("打开面板 → 切换预设 → 输入文字发送 → 渲染回复与工具调用折叠条", async () => {
    const user = userEvent.setup();
    mockApi((body) => {
      expect(body.preset).toBe("free");
      return assistantReply("已为你创建任务「交高数作业」。", [
        {
          name: "create_task",
          args: { title: "交高数作业", quadrant: 1 },
          ok: true,
          resultPreview: "T-1 交高数作业",
        },
      ]);
    });

    const textarea = await openPanel(user);

    // 默认预设「记为任务」，placeholder 强调直接贴通知/截图
    expect(screen.getByRole("tab", { name: "记为任务" })).toHaveAttribute("aria-selected", "true");
    expect(textarea).toHaveAttribute("placeholder", "把通知文字粘进来，或直接贴截图（Enter 发送）");

    // 切到「自由对话」
    await user.click(screen.getByRole("tab", { name: "自由对话" }));
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "自由对话" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(screen.getByLabelText("输入给 AI 的消息")).toHaveAttribute(
      "placeholder",
      "问点什么，或让我帮你改任务…",
    );

    await user.type(screen.getByLabelText("输入给 AI 的消息"), "帮我把 T-3 标成完成");
    await user.keyboard("{Enter}");

    // 助手回复 + 用户消息
    expect(await screen.findByText("已为你创建任务「交高数作业」。")).toBeInTheDocument();
    expect(screen.getByText("帮我把 T-3 标成完成")).toBeInTheDocument();
    expect(screen.getByLabelText("输入给 AI 的消息")).toHaveValue("");

    // 工具调用折叠条：默认收起，点开看参数与结果摘要
    const strip = await screen.findByRole("button", { name: /已调用 create_task/ });
    expect(strip).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("参数")).not.toBeInTheDocument();
    await user.click(strip);
    expect(strip).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("参数")).toBeInTheDocument();
    expect(screen.getByText("结果摘要")).toBeInTheDocument();
    expect(screen.getAllByText(/T-1 交高数作业/).length).toBeGreaterThanOrEqual(2);

    // 请求体与 CSRF 头
    await waitFor(() => expect(chatRequests).toHaveLength(1));
    expect(chatRequests[0]?.body).toEqual({
      preset: "free",
      messages: [{ role: "user", content: "帮我把 T-3 标成完成" }],
    });
    expect(chatRequests[0]?.headers.get("x-detter-csrf")).toBe("1");
  });

  it("粘贴截图进入附件预览，可移除；纯图片也能发送并渲染在消息里", async () => {
    const user = userEvent.setup();
    mockApi(() => assistantReply("收到截图，已识别为任务。"));
    const textarea = await openPanel(user);

    pasteScreenshot(textarea);
    const preview = await screen.findByAltText("待发送图片 1");
    expect(preview).toHaveAttribute("src", "data:image/jpeg;base64,AAAA");

    // 移除附件
    await user.click(screen.getByRole("button", { name: "移除图片 1" }));
    await waitFor(() => expect(screen.queryByAltText("待发送图片 1")).not.toBeInTheDocument());

    // 再贴一次，只发图片（不需要再打字）
    pasteScreenshot(textarea);
    await screen.findByAltText("待发送图片 1");
    await user.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByText("收到截图，已识别为任务。")).toBeInTheDocument();
    await waitFor(() => expect(chatRequests).toHaveLength(1));
    expect(chatRequests[0]?.body).toEqual({
      preset: "add-task",
      messages: [{ role: "user", content: "", images: ["data:image/jpeg;base64,AAAA"] }],
    });

    // 附件预览清空；消息里保留已发送图片
    expect(screen.queryByAltText("待发送图片 1")).not.toBeInTheDocument();
    expect(screen.getByAltText("发送的图片 1")).toHaveAttribute(
      "src",
      "data:image/jpeg;base64,AAAA",
    );
  });

  it("Shift+Enter 换行不发送；输入法组词中的 Enter 不误发；普通 Enter 发送多行文本", async () => {
    const user = userEvent.setup();
    mockApi(() => assistantReply("收到"));
    const textarea = await openPanel(user);

    await user.type(textarea, "第一行");
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    await user.type(textarea, "第二行");
    expect(textarea).toHaveValue("第一行\n第二行");
    expect(chatRequests).toHaveLength(0);

    // 输入法组词：isComposing=true 时回车是选词，不应发送
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter", isComposing: true });
    expect(chatRequests).toHaveLength(0);
    expect(textarea).toHaveValue("第一行\n第二行");

    await user.keyboard("{Enter}");
    expect(await screen.findByText("收到")).toBeInTheDocument();
    await waitFor(() => expect(chatRequests).toHaveLength(1));
    expect((chatRequests[0]?.body.messages as Array<{ content: string }>)[0]?.content).toBe(
      "第一行\n第二行",
    );
  });

  it("未配置密钥：toast + 面板内可读错误 + 重试 / 去设置入口，用户消息保留", async () => {
    const user = userEvent.setup();
    mockApi(() =>
      jsonResponse(
        {
          ok: false,
          error: {
            code: "not_configured",
            message:
              "AI 对话还没有配置 API Key。请到「设置 → AI 对话」填写 DeepSeek 或 OpenAI 的密钥后再试。",
            details: { reason: "ai_not_configured" },
          },
        },
        503,
      ),
    );
    const textarea = await openPanel(user);

    await user.type(textarea, "你好");
    await user.keyboard("{Enter}");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("AI 对话还没有配置 API Key");
    // toast 由 useAiChat 的 onError 触发
    expect(await screen.findByText("AI 对话出错")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "去设置" })).toBeInTheDocument();
    // 用户消息没有被吞掉，输入框已清空
    expect(screen.getByText("你好")).toBeInTheDocument();
    expect(screen.getByLabelText("输入给 AI 的消息")).toHaveValue("");
  });

  it("TopBar 与 MobileHeader 都有入口；点击打开，Esc 关闭并把焦点还给触发按钮", async () => {
    const user = userEvent.setup();
    mockApi(() => assistantReply("好的"));
    render(
      <MemoryRouter>
        <ToastProvider>
          <TopBar />
          <MobileHeader />
          <AiChatPanel />
        </ToastProvider>
      </MemoryRouter>,
    );

    const triggers = screen.getAllByRole("button", { name: "AI 助手" });
    expect(triggers).toHaveLength(2);
    expect(triggers[0]).toHaveAttribute("aria-pressed", "false");

    await user.click(triggers[0] as HTMLElement);
    await waitFor(() => expect(useUIStore.getState().aiPanelOpen).toBe(true));
    expect(triggers[0]).toHaveAttribute("aria-pressed", "true");
    const textarea = await screen.findByLabelText("输入给 AI 的消息");
    await waitFor(() => expect(textarea).toHaveFocus());

    await user.keyboard("{Escape}");
    await waitFor(() => expect(useUIStore.getState().aiPanelOpen).toBe(false));
    expect(triggers[0]).toHaveAttribute("aria-pressed", "false");
    await waitFor(() => expect(triggers[0]).toHaveFocus());
  });
});
