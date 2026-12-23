import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AI_CHAT_PRESET_IDS, type AiChatConfig, type AiChatResponse } from "@detter/shared";
import {
  DEFAULT_PRESET_ID,
  PRESETS,
  PRESET_IDS_MATCH_SHARED,
  buildSystemPrompt,
  presetIds,
  resolvePreset,
} from "../src/services/aiChat/prompt";
import { requestChatCompletion } from "../src/services/aiChat/provider";
import { call, createTestServer, setupUser, type TestServer } from "./helpers";

/**
 * 右侧 AI 助手的服务端验收。
 *
 * 不碰外网：把 global fetch 换成假厂商，逐条断言发出去的请求体与落库结果。
 * 覆盖：
 * - 工具循环（assistant.tool_calls → callMcpTool → role=tool 回填 → 最终文本）；
 * - 密钥掩码 / PUT 回传掩码不覆盖 / 显式清除；
 * - 未配置密钥、厂商 401、图片不支持等错误归一化且不回显密钥；
 * - 图片消息 → image_url 内容片段；
 * - 未知预设回退默认、只读预设（今日安排）硬性写保护、12 轮上限；
 * - 请求体大小 / 图片数量限制；
 * - 系统提示词纯函数（当前时间、工具清单、预设差异）。
 */

const NOW = Date.UTC(2026, 10, 25, 2, 0, 0); // 2026-11-25 10:00:00 Asia/Shanghai（星期三）
const TEST_KEY = "sk-test-secret-key-1234567890";
const TINY_IMAGE = "data:image/jpeg;base64,AAAA";
const DEEPSEEK_BASE = "https://api.deepseek.test";

type FakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
  rawBody: string;
}

const fetchMock = vi.fn<FakeFetch>();
let captured: CapturedRequest[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function completionResponse(
  message: { content?: string | null; tool_calls?: Array<Record<string, unknown>> },
  finishReason = message.tool_calls?.length ? "tool_calls" : "stop",
): Response {
  return jsonResponse({
    id: "chatcmpl-test",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: message.content ?? null,
          ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
  });
}

function toolCall(name: string, args: unknown, id = "call_1"): Record<string, unknown> {
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/** 把假厂商收到的请求记录下来，并交给各用例的 responder 决定返回什么。 */
function mockProvider(responder: (request: CapturedRequest, index: number) => Response): void {
  fetchMock.mockImplementation(async (input, init) => {
    const request: CapturedRequest = {
      url: requestUrl(input),
      headers: new Headers(init?.headers),
      rawBody: String(init?.body ?? ""),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    captured.push(request);
    return responder(request, captured.length - 1);
  });
}

interface ProviderMessage {
  role: string;
  content: unknown;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

function providerMessages(index: number): ProviderMessage[] {
  return (captured[index]?.body.messages as ProviderMessage[] | undefined) ?? [];
}

function providerTools(index: number): Array<{ type: string; function: { name: string } }> {
  return (
    (captured[index]?.body.tools as
      Array<{ type: string; function: { name: string } }> | undefined) ?? []
  );
}

async function configureAi(
  server: TestServer,
  cookie: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const result = await call(server, "PUT", "/api/v1/settings", {
    cookie,
    body: {
      "ai.chat.provider": "deepseek",
      "ai.chat.apiKey": TEST_KEY,
      "ai.chat.baseUrl": DEEPSEEK_BASE,
      "ai.chat.model": "deepseek-chat",
      ...overrides,
    },
  });
  expect(result.status).toBe(200);
}

beforeEach(() => {
  captured = [];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AI 对话服务端 · 工具循环", () => {
  it("create_task 建的是日程时，结果摘要标明（日程）", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    mockProvider((_request, index) => {
      if (index === 0) {
        return completionResponse({
          content: null,
          tool_calls: [
            toolCall("create_task", {
              title: "暖心行动围巾提交",
              kind: "event",
              startAt: NOW,
              endAt: NOW + 6 * 3_600_000,
            }),
          ],
        });
      }
      return completionResponse({ content: "已创建日程「暖心行动围巾提交」。" });
    });

    const result = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: {
        preset: "add-task",
        messages: [{ role: "user", content: "12/27 16:00-22:00 暖心行动围巾提交" }],
      },
    });

    expect(result.status).toBe(200);
    expect(result.body.data?.toolCalls[0]).toMatchObject({ name: "create_task", ok: true });
    expect(result.body.data?.toolCalls[0]?.resultPreview).toContain("暖心行动围巾提交");
    expect(result.body.data?.toolCalls[0]?.resultPreview).toContain("（日程）");
  });

  it("第一轮返回 create_task → 服务端执行 → 第二轮拿到工具结果并给出最终文本", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    const dueAt = NOW + 5 * 3_600_000; // 今天 15:00
    mockProvider((_request, index) => {
      if (index === 0) {
        return completionResponse({
          content: null,
          tool_calls: [toolCall("create_task", { title: "交高数作业", quadrant: 1, dueAt })],
        });
      }
      return completionResponse({ content: "已创建任务「交高数作业」（Q1，截止今天 15:00）。" });
    });

    const result = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: {
        preset: "add-task",
        messages: [{ role: "user", content: "今天下午 3 点前交高数作业" }],
      },
    });

    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    const data = result.body.data;
    if (!data) throw new Error(`响应缺少 data：${JSON.stringify(result.body)}`);

    expect(data.message).toEqual({
      role: "assistant",
      content: "已创建任务「交高数作业」（Q1，截止今天 15:00）。",
    });
    expect(data.toolCalls).toHaveLength(1);
    expect(data.toolCalls[0]).toMatchObject({
      name: "create_task",
      ok: true,
      args: { title: "交高数作业" },
    });
    expect(data.toolCalls[0]?.resultPreview).toContain("交高数作业");
    expect(data.model).toBe("deepseek-chat");

    // 请求侧：URL / 鉴权头 / system prompt / 工具 schema / 第二轮工具回填
    expect(captured).toHaveLength(2);
    expect(captured[0]?.url).toBe(`${DEEPSEEK_BASE}/chat/completions`);
    expect(captured[0]?.headers.get("authorization")).toBe(`Bearer ${TEST_KEY}`);
    const firstMessages = providerMessages(0);
    expect(firstMessages[0]?.role).toBe("system");
    const systemPrompt = String(firstMessages[0]?.content ?? "");
    expect(systemPrompt).toContain("当前预设：记为任务");
    expect(systemPrompt).toContain("### create_task");
    expect(systemPrompt).toContain(`当前毫秒时间戳：${NOW}`);
    expect(providerTools(0).some((tool) => tool.function.name === "create_task")).toBe(true);
    expect(captured[0]?.body.model).toBe("deepseek-chat");
    expect(captured[0]?.body.tool_choice).toBe("auto");

    const secondMessages = providerMessages(1);
    const assistantToolMessage = secondMessages.find(
      (message) => message.role === "assistant" && Array.isArray(message.tool_calls),
    );
    expect(assistantToolMessage).toBeDefined();
    const toolMessage = secondMessages.find((message) => message.role === "tool");
    expect(toolMessage?.tool_call_id).toBe("call_1");
    expect(String(toolMessage?.content ?? "")).toContain("交高数作业");
    expect(String(toolMessage?.content ?? "")).toContain('"ok":true');

    // 落库：任务真的多了一条（source=ai），写操作进审计
    const taskRows = await server.db.all<{ payload: string }>(
      "SELECT payload FROM tasks WHERE deleted_at IS NULL",
    );
    expect(taskRows).toHaveLength(1);
    const task = JSON.parse(taskRows[0]?.payload ?? "{}") as Record<string, unknown>;
    expect(task).toMatchObject({
      title: "交高数作业",
      quadrant: 1,
      dueAt,
      source: "ai",
      status: "todo",
    });
    const audits = await server.db.all<{ action: string; actor: string }>(
      "SELECT action, actor FROM audit_log WHERE action = 'mcp.create_task'",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor).toBe("ai:web");
  });

  it("模型连续 12 轮都只调工具时停下并给出收尾文本（不会无限循环）", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    mockProvider((_request, index) =>
      completionResponse({
        content: null,
        tool_calls: [toolCall("list_tasks", {}, `call_${index}`)],
      }),
    );

    const result = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "free", messages: [{ role: "user", content: "把任务都列出来" }] },
    });

    expect(result.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(12);
    const data = result.body.data;
    expect(data?.toolCalls).toHaveLength(12);
    expect(data?.toolCalls.every((item) => item.name === "list_tasks" && item.ok)).toBe(true);
    expect(data?.message.content).toContain("12 轮");
  });

  it("工具失败不中断对话：错误作为 tool 消息回填，模型可继续给出说明", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    mockProvider((_request, index) => {
      if (index === 0) {
        // 缺 title：MCP 参数校验失败（-32602）
        return completionResponse({
          content: null,
          tool_calls: [toolCall("create_task", { quadrant: 1 })],
        });
      }
      return completionResponse({ content: "创建失败：缺少任务标题，请补充标题。" });
    });

    const result = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "add-task", messages: [{ role: "user", content: "记一下这件事" }] },
    });

    expect(result.status).toBe(200);
    const data = result.body.data;
    expect(data?.toolCalls).toHaveLength(1);
    expect(data?.toolCalls[0]).toMatchObject({ name: "create_task", ok: false });
    expect(data?.toolCalls[0]?.resultPreview).toContain("title");
    // 失败的工具调用也要把错误交给模型，而不是直接 500
    const toolMessage = providerMessages(1).find((message) => message.role === "tool");
    expect(String(toolMessage?.content ?? "")).toContain('"ok":false');
    const taskRows = await server.db.all("SELECT id FROM tasks");
    expect(taskRows).toHaveLength(0);
  });
});

describe("AI 对话服务端 · 配置与密钥", () => {
  it("未配置 API Key：503 + 明确提示，且不会请求厂商", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);

    const result = await call(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "add-task", messages: [{ role: "user", content: "明天交作业" }] },
    });

    expect(result.status).toBe(503);
    expect(result.body.ok).toBe(false);
    expect(result.body.error?.code).toBe("not_configured");
    expect(result.body.error?.details).toMatchObject({ reason: "ai_not_configured" });
    expect(result.body.error?.message).toContain("API Key");
    expect(result.body.error?.message).toContain("设置");
    expect(fetchMock).not.toHaveBeenCalled();

    const config = await call<AiChatConfig>(server, "GET", "/api/v1/ai/chat/config", { cookie });
    expect(config.status).toBe(200);
    expect(config.body.data).toMatchObject({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      keyConfigured: false,
    });
    expect(config.body.data?.presets.map((preset) => preset.id)).toEqual([...AI_CHAT_PRESET_IDS]);
    expect(config.body.data?.presets.find((preset) => preset.id === "add-task")?.default).toBe(
      true,
    );
  });

  it("密钥只回掩码；PUT 回传掩码不覆盖真实密钥；显式 null 才清除", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    const settings = await call<Record<string, unknown>>(server, "GET", "/api/v1/settings", {
      cookie,
    });
    expect(settings.status).toBe(200);
    expect(settings.body.data?.["ai.chat.apiKey"]).toBe("••••••••");
    expect(settings.body.data?.["ai.chat.provider"]).toBe("deepseek");
    expect(JSON.stringify(settings.body)).not.toContain(TEST_KEY);

    // 设置页保存其它字段时把整份表单（含掩码）带回来：不能覆盖真实值
    const rePut = await call(server, "PUT", "/api/v1/settings", {
      cookie,
      body: { "ai.chat.apiKey": "••••••••", "ai.chat.model": "deepseek-chat" },
    });
    expect(rePut.status).toBe(200);
    const row = await server.db.first<{ payload: string }>(
      "SELECT payload FROM settings WHERE key = 'ai.chat.apiKey' AND deleted_at IS NULL",
    );
    expect(JSON.parse(row?.payload ?? "{}")).toMatchObject({ value: TEST_KEY });

    const config = await call<AiChatConfig>(server, "GET", "/api/v1/ai/chat/config", { cookie });
    expect(config.body.data?.keyConfigured).toBe(true);
    expect(JSON.stringify(config.body)).not.toContain(TEST_KEY);

    // 真正发起对话：厂商收到的仍是原密钥
    mockProvider(() => completionResponse({ content: "好的" }));
    const chat = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "free", messages: [{ role: "user", content: "你好" }] },
    });
    expect(chat.status).toBe(200);
    expect(captured[0]?.headers.get("authorization")).toBe(`Bearer ${TEST_KEY}`);

    // 显式清除：null 写入后配置变为未配置
    const cleared = await call(server, "PUT", "/api/v1/settings", {
      cookie,
      body: { "ai.chat.apiKey": null },
    });
    expect(cleared.status).toBe(200);
    const afterClear = await call<AiChatConfig>(server, "GET", "/api/v1/ai/chat/config", {
      cookie,
    });
    expect(afterClear.body.data?.keyConfigured).toBe(false);
    const blocked = await call(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "free", messages: [{ role: "user", content: "你好" }] },
    });
    expect(blocked.status).toBe(503);
  });

  it("厂商 401 映射成清晰错误，厂商回显的密钥被擦掉", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    mockProvider(() =>
      jsonResponse(
        {
          error: {
            message: `Incorrect API key provided: ${TEST_KEY}. You can find your API key at ...`,
            type: "invalid_request_error",
          },
        },
        401,
      ),
    );

    const result = await call(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "free", messages: [{ role: "user", content: "你好" }] },
    });

    expect(result.status).toBe(503);
    expect(result.body.error?.code).toBe("not_configured");
    expect(result.body.error?.details).toMatchObject({
      reason: "ai_auth_failed",
      upstreamStatus: 401,
    });
    expect(result.body.error?.message).toContain("鉴权失败");
    const serialized = JSON.stringify(result.body);
    expect(serialized).not.toContain(TEST_KEY);
    expect(serialized).not.toContain("sk-test");
    expect(serialized).toContain("[密钥已隐藏]");
  });

  it("厂商 429 映射成 rate_limited；请求超时映射成可读的 504", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    mockProvider(() => jsonResponse({ error: { message: "Rate limit reached" } }, 429));
    const limited = await call(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "free", messages: [{ role: "user", content: "你好" }] },
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error?.code).toBe("rate_limited");
    expect(limited.body.error?.message).toContain("限流");

    // 超时不等 60 秒：直接调 provider 层，注入永不 resolve 的 fetch 与 10ms 超时
    const timedOut = requestChatCompletion({
      provider: "deepseek",
      baseUrl: DEEPSEEK_BASE,
      model: "deepseek-chat",
      apiKey: TEST_KEY,
      messages: [{ role: "user", content: "你好" }],
      tools: [],
      // 真实 fetch 在 signal 触发时会 reject；这里用最小桩复现同一行为
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
      timeoutMs: 10,
    });
    await expect(timedOut).rejects.toMatchObject({
      code: "internal_error",
      status: 504,
      message: expect.stringContaining("超时"),
    });
  });
});

describe("AI 对话服务端 · 图片与限制", () => {
  it("图片消息转成 image_url 内容片段；纯文字消息保持字符串 content", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);
    mockProvider(() => completionResponse({ content: "看到了" }));

    const withImage = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: {
        preset: "add-task",
        messages: [
          { role: "assistant", content: "上一轮我已经说过" },
          { role: "user", content: "把截图里这件事记成任务", images: [TINY_IMAGE] },
        ],
      },
    });
    expect(withImage.status).toBe(200);

    const messages = providerMessages(0);
    const userMessage = messages.find((message) => message.role === "user");
    expect(userMessage?.content).toEqual([
      { type: "text", text: "把截图里这件事记成任务" },
      { type: "image_url", image_url: { url: TINY_IMAGE } },
    ]);
    const assistantMessage = messages.find((message) => message.role === "assistant");
    expect(assistantMessage?.content).toBe("上一轮我已经说过");

    captured = [];
    const textOnly = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "free", messages: [{ role: "user", content: "只发文字" }] },
    });
    expect(textOnly.status).toBe(200);
    const textUserMessage = providerMessages(0).find((message) => message.role === "user");
    expect(textUserMessage?.content).toBe("只发文字");
  });

  it("图片消息 content 为空时仍能以 image_url 片段发送", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);
    mockProvider(() => completionResponse({ content: "收到图片" }));

    const result = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "add-task", messages: [{ role: "user", content: "", images: [TINY_IMAGE] }] },
    });
    expect(result.status).toBe(200);
    const userMessage = providerMessages(0).find((message) => message.role === "user");
    expect(userMessage?.content).toEqual([{ type: "image_url", image_url: { url: TINY_IMAGE } }]);
  });

  it("厂商报不支持图片时翻译成可读提示（不吞错、不泄漏密钥）", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);
    mockProvider(() =>
      jsonResponse(
        {
          error: {
            message:
              "Failed to deserialize the JSON body into the target type: messages[1]: unknown variant `image_url`, expected `text`",
          },
        },
        400,
      ),
    );

    const result = await call(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: {
        preset: "add-task",
        messages: [{ role: "user", content: "看图", images: [TINY_IMAGE] }],
      },
    });

    expect(result.status).toBe(400);
    expect(result.body.error?.code).toBe("validation_error");
    expect(result.body.error?.details).toMatchObject({ reason: "ai_image_unsupported" });
    expect(result.body.error?.message).toContain("不支持图片输入");
    expect(JSON.stringify(result.body)).not.toContain(TEST_KEY);
  });

  it("超过 4 张图片返回 400；请求体超过 900KB 返回 413", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    const tooMany = await call(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: {
        preset: "add-task",
        messages: [
          { role: "user", content: "很多图", images: Array.from({ length: 5 }, () => TINY_IMAGE) },
        ],
      },
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error?.code).toBe("validation_error");

    const bigImage = `data:image/jpeg;base64,${"A".repeat(500_000)}`;
    const tooBig = await call(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: {
        preset: "add-task",
        messages: [{ role: "user", content: "大图", images: [bigImage, bigImage] }],
      },
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error?.code).toBe("payload_too_large");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("AI 对话服务端 · 预设与只读保护", () => {
  it("未知预设回退默认（记为任务），不报 400；hint 追加到提示词末尾", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);
    mockProvider(() => completionResponse({ content: "好的" }));

    const result = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: {
        preset: "not-a-real-preset",
        hint: "只建一条，别拆太细",
        messages: [{ role: "user", content: "明天交作业" }],
      },
    });

    expect(result.status).toBe(200);
    const systemprompt = String(providerMessages(0)[0]?.content ?? "");
    expect(systemprompt).toContain("当前预设：记为任务");
    expect(systemprompt).not.toContain("当前预设：今日安排");
    expect(systemprompt).toContain("用户本次补充说明");
    expect(systemprompt).toContain("只建一条，别拆太细");
  });

  it("今日安排是只读预设：不暴露写工具；模型硬调 create_task 也不会写库", async () => {
    const server = await createTestServer({ now: () => NOW });
    const cookie = await setupUser(server);
    await configureAi(server, cookie);

    mockProvider((_request, index) => {
      if (index === 0) {
        return completionResponse({
          content: null,
          tool_calls: [toolCall("create_task", { title: "只读预设不该创建" })],
        });
      }
      return completionResponse({ content: "今天没有日程；另外我不会在只读预设里创建任务。" });
    });

    const result = await call<AiChatResponse>(server, "POST", "/api/v1/ai/chat", {
      cookie,
      body: { preset: "plan-today", messages: [{ role: "user", content: "今天有什么安排？" }] },
    });

    expect(result.status).toBe(200);
    const data = result.body.data;
    expect(data?.toolCalls).toHaveLength(1);
    expect(data?.toolCalls[0]).toMatchObject({ name: "create_task", ok: false });
    expect(data?.toolCalls[0]?.resultPreview).toContain("只读");

    const names = providerTools(0).map((tool) => tool.function.name);
    expect(names).toContain("get_agenda");
    expect(names).toContain("list_tasks");
    expect(names).toContain("list_mind_maps");
    expect(names).toContain("get_mind_map");
    expect(names).not.toContain("create_mind_map");
    expect(names).not.toContain("create_task");
    expect(names).not.toContain("delete_task");
    const systemPrompt = String(providerMessages(0)[0]?.content ?? "");
    expect(systemPrompt).toContain("当前预设：今日安排");
    expect(systemPrompt).not.toContain("### create_task");

    const taskRows = await server.db.all("SELECT id FROM tasks");
    expect(taskRows).toHaveLength(0);
  });
});

describe("系统提示词（纯函数）", () => {
  const timezone = "Asia/Shanghai";

  it("默认预设包含“记为任务”指令、当前时间（含毫秒时间戳）与由工具注册表生成的清单", () => {
    const prompt = buildSystemPrompt({ preset: "add-task", now: NOW, timezone });

    expect(prompt).toContain("当前预设：记为任务");
    expect(prompt).toContain("分别调用 create_task 建多条任务");
    expect(prompt).toContain("course:<courseId>");
    expect(prompt).toContain("2026-11-25 10:00:00");
    expect(prompt).toContain("星期三");
    expect(prompt).toContain(`当前毫秒时间戳：${NOW}`);
    expect(prompt).toContain("Asia/Shanghai");
    expect(prompt).toContain("## 身份与边界");
    expect(prompt).toContain("## 工具使用规则");
    expect(prompt).toContain("## 决策规则");
    expect(prompt).toContain("## 回复风格");
    expect(prompt).toContain("### create_task");
    expect(prompt).toContain("### list_courses");
    expect(prompt).toContain("### add_assessment");
    expect(prompt).toContain("### get_mind_map");
    expect(prompt).toContain("### create_mind_node");
    expect(prompt).toContain("思维导图是独立的数据源");
    expect(prompt).toContain("不要在没有调用工具的情况下声称");
  });

  it("不同预设内容不同：今日安排只读、整理收件箱走 inbox 工具、自由对话不同", () => {
    const base = buildSystemPrompt({ preset: "add-task", now: NOW, timezone });
    const plan = buildSystemPrompt({ preset: "plan-today", now: NOW, timezone });
    const triage = buildSystemPrompt({ preset: "triage-inbox", now: NOW, timezone });
    const free = buildSystemPrompt({ preset: "free", now: NOW, timezone });

    expect(plan).not.toBe(base);
    expect(plan).toContain("当前预设：今日安排");
    expect(plan).toContain("只读预设");
    expect(plan).toContain("### get_agenda");
    expect(plan).not.toContain("### create_task");
    expect(plan).not.toContain("### delete_task");

    expect(triage).toContain("当前预设：整理收件箱");
    expect(triage).toContain("list_inbox");
    expect(triage).toContain("triage_inbox");

    expect(free).toContain("当前预设：自由对话");
    expect(free).not.toBe(base);
    expect(free).not.toBe(plan);
    expect(free).not.toBe(triage);
  });

  it("未知预设回退默认；预设 id 与共享契约一致；hint 只追加不替换预设", () => {
    expect(resolvePreset("nope").id).toBe(DEFAULT_PRESET_ID);
    expect(resolvePreset(undefined).id).toBe("add-task");
    expect(PRESET_IDS_MATCH_SHARED).toBe(true);
    expect(presetIds()).toEqual([...AI_CHAT_PRESET_IDS]);
    expect(PRESETS.find((preset) => preset.default)?.id).toBe("add-task");
    expect(PRESETS.every((preset) => preset.systemAddendum.length > 20)).toBe(true);

    const withHint = buildSystemPrompt({
      preset: "add-task",
      now: NOW,
      timezone,
      hint: "这次只处理数学作业",
    });
    expect(withHint).toContain("当前预设：记为任务");
    expect(withHint.indexOf("## 用户本次补充说明")).toBeGreaterThan(
      withHint.indexOf("## 当前预设：记为任务"),
    );
    expect(withHint).toContain("这次只处理数学作业");
  });

  it("时区不同则挂钟时间不同（不依赖服务器本地时区）", () => {
    const shanghai = buildSystemPrompt({ preset: "free", now: NOW, timezone: "Asia/Shanghai" });
    const utc = buildSystemPrompt({ preset: "free", now: NOW, timezone: "UTC" });
    expect(shanghai).toContain("2026-11-25 10:00:00");
    expect(utc).toContain("2026-11-25 02:00:00");
    expect(utc).toContain("当前毫秒时间戳：1795572000000");
  });
});
