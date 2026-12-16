import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastProvider } from "@detter/ui";
import { AiChatSettingsSection } from "@/features/settings/ai/AiChatSettingsSection";

/**
 * 设置页「AI 对话」区块：保存语义（不提交掩码/未改动的密钥、填了新密钥才提交、清除发 null）。
 * 密钥写回与掩码保护的服务端行为在 apps/api/tests/aiChat.test.ts 里验证。
 */

type FakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const fetchMock = vi.fn<FakeFetch>();
let putBodies: Array<Record<string, unknown>> = [];

interface ConfigState {
  provider: string;
  baseUrl: string;
  model: string;
  customBaseUrl: string | null;
  customModel: string | null;
  keyConfigured: boolean;
}

let configState: ConfigState;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const PRESETS = [
  {
    id: "add-task",
    name: "记为任务",
    description: "把通知文字或截图发来，自动提取并建成任务",
    icon: "list-plus",
    default: true,
  },
];

function configPayload(): Record<string, unknown> {
  return {
    ...configState,
    presets: PRESETS,
    limits: { maxImages: 4, maxMessages: 40, maxRequestBytes: 921_600 },
  };
}

beforeEach(() => {
  putBodies = [];
  configState = {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    customBaseUrl: null,
    customModel: "deepseek-chat",
    keyConfigured: true,
  };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.endsWith("/api/v1/ai/chat/config")) {
      return jsonResponse({ ok: true, data: configPayload() });
    }
    if (method === "PUT" && url.endsWith("/api/v1/settings")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      putBodies.push(body);
      const provider =
        typeof body["ai.chat.provider"] === "string"
          ? body["ai.chat.provider"]
          : configState.provider;
      const customBaseUrl =
        typeof body["ai.chat.baseUrl"] === "string" ? body["ai.chat.baseUrl"] : null;
      const customModel = typeof body["ai.chat.model"] === "string" ? body["ai.chat.model"] : null;
      const keyConfigured =
        "ai.chat.apiKey" in body ? body["ai.chat.apiKey"] !== null : configState.keyConfigured;
      configState = {
        provider,
        baseUrl:
          customBaseUrl ??
          (provider === "openai" ? "https://api.openai.com/v1" : "https://api.deepseek.com"),
        model: customModel ?? (provider === "openai" ? "gpt-4o-mini" : "deepseek-chat"),
        customBaseUrl,
        customModel,
        keyConfigured,
      };
      return jsonResponse({ ok: true, data: { saved: Object.keys(body).length } });
    }
    throw new Error(`测试里出现了未预期的请求：${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSection() {
  return render(
    <ToastProvider>
      <AiChatSettingsSection />
    </ToastProvider>,
  );
}

describe("AI 对话设置区块", () => {
  it("留空密钥保存其它字段：不提交 apiKey；填了新密钥才提交", async () => {
    const user = userEvent.setup();
    renderSection();

    // 等配置加载：已配置的密钥只显示占位提示，不回显
    expect(await screen.findByText("已配置密钥")).toBeInTheDocument();
    const modelInput = screen.getByLabelText("AI 模型");
    await waitFor(() => expect(modelInput).toHaveValue("deepseek-chat"));
    expect(screen.getByLabelText("AI API Key")).toHaveValue("");

    await user.clear(modelInput);
    await user.type(modelInput, "deepseek-reasoner");
    await user.click(screen.getByRole("button", { name: "保存设置" }));

    expect(await screen.findByText("AI 对话设置已保存")).toBeInTheDocument();
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      "ai.chat.provider": "deepseek",
      "ai.chat.baseUrl": null,
      "ai.chat.model": "deepseek-reasoner",
    });
    expect(putBodies[0]).not.toHaveProperty("ai.chat.apiKey");
    // 服务端返回的回显值里不应出现密钥
    expect(JSON.stringify(putBodies[0])).not.toContain("••••");

    // 填写新密钥后再保存：apiKey 才出现在请求体里；保存后输入框清空
    await user.type(screen.getByLabelText("AI API Key"), "sk-new-secret");
    await user.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() => expect(putBodies).toHaveLength(2));
    expect(putBodies[1]?.["ai.chat.apiKey"]).toBe("sk-new-secret");
    await waitFor(() => expect(screen.getByLabelText("AI API Key")).toHaveValue(""));
  });

  it("清除密钥发送 null，并把状态切回未配置", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByText("已配置密钥");

    await user.click(screen.getByRole("button", { name: "清除密钥" }));
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({ "ai.chat.apiKey": null });
    expect(await screen.findByText("未配置密钥")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清除密钥" })).not.toBeInTheDocument();
  });

  it("未配置密钥时保存会被拦下并提示先填 Key（不发请求）", async () => {
    const user = userEvent.setup();
    configState = { ...configState, keyConfigured: false };
    renderSection();
    await screen.findByText("未配置密钥");

    await user.click(screen.getByRole("button", { name: "保存设置" }));
    expect(await screen.findByText("请先填写 API Key")).toBeInTheDocument();
    expect(putBodies).toHaveLength(0);
  });
});
