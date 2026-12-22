import type { AiChatProvider } from "@detter/shared";
import { ApiError } from "../../lib/errors";
import type { AiChatToolInfo } from "./prompt";

/**
 * OpenAI 兼容的 /chat/completions 客户端（DeepSeek 官方与 OpenAI 共用）。
 *
 * 为什么放在服务端而不是浏览器直连：
 * - 密钥不出服务端，也不受厂商 CORS 限制；
 * - 错误可以统一翻译成用户能看懂的话，并且把厂商回显的密钥擦掉；
 * - 测试可以注入 fetchImpl，不碰外网。
 *
 * 只做非流式：右侧面板要的是「一次完整回复 + 工具调用摘要」，流式并不影响最终体验，
 * 反而会让工具循环、错误归一化和前端状态复杂一大截。
 */

export interface ProviderTextPart {
  type: "text";
  text: string;
}

export interface ProviderImagePart {
  type: "image_url";
  image_url: { url: string };
}

export type ProviderContentPart = ProviderTextPart | ProviderImagePart;
export type ProviderContent = string | ProviderContentPart[];

export interface ProviderToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: ProviderContent | null;
  tool_calls?: ProviderToolCall[];
  tool_call_id?: string;
}

export interface ProviderToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

export interface ProviderCompletion {
  content: string | null;
  toolCalls: ProviderToolCall[];
  finishReason: string | null;
}

export interface ChatCompletionOptions {
  provider: AiChatProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  messages: ProviderMessage[];
  tools: readonly AiChatToolInfo[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** 单次厂商请求超时；12 轮工具循环的最坏耗时由前端请求超时兜底。 */
export const PROVIDER_TIMEOUT_MS = 60_000;

/**
 * 把用户文字 + data URL 图片转成 OpenAI 的 content 片段。
 *
 * 纯文字消息仍用字符串 content（兼容性最好）；带图片时才用片段数组。
 * data URL 直接放进 image_url.url：服务端不下载外链，避免把这里变成 SSRF 入口。
 */
export function buildUserContent(content: string, images?: readonly string[]): ProviderContent {
  if (!images || images.length === 0) return content;
  const parts: ProviderContentPart[] = [];
  if (content.length > 0) parts.push({ type: "text", text: content });
  for (const url of images) parts.push({ type: "image_url", image_url: { url } });
  return parts;
}

/** 兼容用户把完整端点贴进 baseUrl 的情况：已经以 /chat/completions 结尾就不重复拼接。 */
export function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
}

function assertBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw ApiError.validation("AI 基础地址不是合法 URL，请到「设置 → AI 对话」检查。", {
      reason: "ai_bad_base_url",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw ApiError.validation(
      "AI 基础地址必须以 http:// 或 https:// 开头，请到「设置 → AI 对话」检查。",
      {
        reason: "ai_bad_base_url",
      },
    );
  }
  return baseUrl.trim();
}

/** 去掉 NUL / 换行等控制字符（不写成正则，避免触发 no-control-regex）。 */
function stripControlChars(text: string): string {
  let output = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) output += char;
    else output += " ";
  }
  return output;
}

/**
 * 清掉厂商错误里可能回显的密钥与换行，并截断到可读长度。
 * 不记录、不返回任何请求头或完整响应体。
 */
export function sanitizeProviderMessage(raw: string, apiKey: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  if (apiKey.length >= 6) text = text.split(apiKey).join("[密钥已隐藏]");
  // 兜底：厂商有时只回显一部分或换了一种写法
  text = text.replace(/\b(?:sk|dtk)-[A-Za-z0-9._-]{8,}\b/g, "[密钥已隐藏]");
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已隐藏]");
  // 去掉控制字符，避免把日志/响应格式搞乱
  text = stripControlChars(text).replace(/\s+/g, " ").trim();
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

function extractErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      error?: unknown;
      message?: unknown;
    };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error === "object") {
      const message = (parsed.error as { message?: unknown }).message;
      if (typeof message === "string" && message.trim().length > 0) return message;
    }
    if (typeof parsed.message === "string" && parsed.message.trim().length > 0)
      return parsed.message;
  } catch {
    // 不是 JSON（网关 HTML 错误页等）：退回纯文本
  }
  return text.slice(0, 2000);
}

/** 是否像「当前模型不支持图片」的厂商错误（中英文常见措辞都覆盖）。 */
export function looksLikeUnsupportedImage(message: string): boolean {
  return /image_url|image input|image_input|does not support image|unsupported image|images? (?:are|is) not supported|unknown variant [`'"]?image|expected [`'"]?text|vision|multimodal|multi-modal|不支持图[片像]|图[片像].{0,12}不支持/i.test(
    message,
  );
}

function mapHttpError(options: {
  status: number;
  upstreamMessage: string;
  apiKey: string;
  provider: AiChatProvider;
  model: string;
}): ApiError {
  const { status, provider, model } = options;
  const upstreamMessage = sanitizeProviderMessage(options.upstreamMessage, options.apiKey);
  const details = {
    reason: "ai_upstream_error",
    provider,
    upstreamStatus: status,
    upstreamMessage,
  };

  if (status === 401 || status === 403) {
    return new ApiError(
      "not_configured",
      "AI 服务鉴权失败：请到「设置 → AI 对话」检查 API Key 是否正确、是否有该模型的访问权限。",
      { ...details, reason: "ai_auth_failed" },
      503,
    );
  }
  if (status === 404) {
    return new ApiError(
      "not_configured",
      `AI 服务找不到接口或模型（HTTP 404）：请检查基础地址与模型名（当前模型：${model}）。`,
      { ...details, reason: "ai_model_not_found" },
      503,
    );
  }
  if (status === 429) {
    return new ApiError(
      "rate_limited",
      "AI 服务限流或额度不足（HTTP 429），请稍后再试。",
      { ...details, reason: "ai_rate_limited" },
      429,
    );
  }
  if (status === 400 || status === 422) {
    if (looksLikeUnsupportedImage(options.upstreamMessage)) {
      return new ApiError(
        "validation_error",
        "当前模型不支持图片输入：请换用支持视觉的 OpenAI 兼容模型，或改用文字发送。",
        { ...details, reason: "ai_image_unsupported" },
        400,
      );
    }
    return new ApiError(
      "validation_error",
      `AI 服务拒绝了请求（HTTP ${status}）${upstreamMessage ? `：${upstreamMessage}` : "，请检查模型名与参数"}。`,
      { ...details, reason: "ai_bad_request" },
      400,
    );
  }
  if (status >= 500) {
    return new ApiError(
      "internal_error",
      `AI 服务暂时不可用（HTTP ${status}），请稍后再试。`,
      { ...details, reason: "ai_upstream_unavailable" },
      502,
    );
  }
  return new ApiError(
    "internal_error",
    `AI 服务返回异常（HTTP ${status}），请稍后再试。`,
    details,
    502,
  );
}

function normalizeContent(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const text = raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const record = part as { type?: unknown; text?: unknown };
          if (
            (record.type === "text" || record.type === "output_text") &&
            typeof record.text === "string"
          ) {
            return record.text;
          }
        }
        return "";
      })
      .filter((part) => part.length > 0)
      .join("");
    return text.length > 0 ? text : null;
  }
  return null;
}

function normalizeToolCalls(raw: unknown): ProviderToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: ProviderToolCall[] = [];
  raw.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const record = item as {
      id?: unknown;
      type?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const fn = record.function;
    const name = typeof fn?.name === "string" ? fn.name : "";
    const rawArgs = fn?.arguments;
    const args =
      typeof rawArgs === "string"
        ? rawArgs
        : rawArgs === undefined || rawArgs === null
          ? "{}"
          : JSON.stringify(rawArgs);
    calls.push({
      id: typeof record.id === "string" && record.id.length > 0 ? record.id : `call_${index}`,
      type: "function",
      function: { name, arguments: args },
    });
  });
  return calls;
}

/**
 * 发起一次非流式 chat completion。
 *
 * 任何失败都收敛成 ApiError：错误信息是给人看的，details 里带脱敏后的厂商错误与状态码；
 * 响应正文里不会出现 API Key。
 */
export async function requestChatCompletion(
  options: ChatCompletionOptions,
): Promise<ProviderCompletion> {
  const baseUrl = assertBaseUrl(options.baseUrl);
  const url = chatCompletionsUrl(baseUrl);
  const fetchImpl =
    options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;

  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
  };
  if (options.tools.length > 0) {
    body.tools = options.tools.map<ProviderToolDefinition>((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));
    body.tool_choice = "auto";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  let responseText: string;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        // 密钥只出现在发往厂商的请求头里；不写日志、不放进错误响应
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    responseText = await response.text();
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ApiError(
        "internal_error",
        `AI 服务响应超时（${Math.round(timeoutMs / 1000)} 秒），请稍后重试。`,
        { reason: "ai_timeout", provider: options.provider, timeoutMs },
        504,
      );
    }
    throw new ApiError(
      "internal_error",
      "无法连接 AI 服务：请检查服务器网络，或确认「设置 → AI 对话」里的基础地址是否正确。",
      {
        reason: "ai_network_error",
        provider: options.provider,
        // 只留错误类型，不把可能含请求细节的异常原样带出去
        cause: error instanceof Error ? error.name : "unknown",
      },
      502,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const upstreamMessage = extractErrorMessage(responseText);
    throw mapHttpError({
      status: response.status,
      upstreamMessage,
      apiKey: options.apiKey,
      provider: options.provider,
      model: options.model,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    throw new ApiError(
      "internal_error",
      "AI 服务返回了无法解析的响应（不是合法 JSON）。",
      { reason: "ai_bad_response", provider: options.provider, upstreamStatus: response.status },
      502,
    );
  }

  const root = (parsed ?? {}) as { choices?: unknown };
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const choice = choices[0] as { message?: unknown; finish_reason?: unknown } | undefined;
  const rawMessage = choice?.message;
  if (!rawMessage || typeof rawMessage !== "object") {
    throw new ApiError(
      "internal_error",
      "AI 服务返回的响应里没有 choices[0].message，请检查基础地址是否指向 OpenAI 兼容的 /chat/completions 接口。",
      { reason: "ai_bad_response", provider: options.provider },
      502,
    );
  }

  const messageRecord = rawMessage as { content?: unknown; tool_calls?: unknown };
  return {
    content: normalizeContent(messageRecord.content),
    toolCalls: normalizeToolCalls(messageRecord.tool_calls),
    finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
  };
}
