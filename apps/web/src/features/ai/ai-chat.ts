import {
  AI_CHAT_LIMITS,
  type AiChatConfig,
  type AiChatMessageInput,
  type AiChatRequest,
  type AiChatResponse,
} from "@detter/shared";
import { ApiError, NetworkFailure, api } from "@/lib/api";

/**
 * 右侧 AI 助手的浏览器端请求层。
 *
 * 只与自家服务端通信（/api/v1/ai/chat*），由 `@/lib/api` 自动带 Cookie 与 CSRF 头；
 * 厂商密钥、系统提示词、工具定义全部留在服务端，这里只发「预设 id + 对话消息」。
 */

/** 服务端单次厂商调用 60s、最多 12 轮；前端按最坏 12×60s 再加工具时间给足 15 分钟。 */
export const AI_CHAT_TIMEOUT_MS = 900_000;

export interface AiChatClientMessage {
  role: "user" | "assistant";
  content: string;
  images?: string[];
  /** 历史里曾经附带的图片张数（刷新后 images 不存在，但需要据此生成占位文字） */
  imageCount?: number;
}

/**
 * 构造请求消息。
 *
 * 两个关键取舍：
 * - 只保留最近 maxMessages 条（与 localStorage 的 40 条上限对齐）；
 * - 图片只跟随「最新一条用户消息」发送：历史图片继续带上会让请求体迅速超过 900KB，
 *   而模型已经在前一轮回复里消化过它们；历史文字保留即可维持上下文。
 */
export function buildAiChatRequest(
  preset: string,
  messages: readonly AiChatClientMessage[],
  options: { hint?: string; maxMessages?: number } = {},
): AiChatRequest {
  const maxMessages = Math.min(
    options.maxMessages ?? AI_CHAT_LIMITS.maxMessages,
    AI_CHAT_LIMITS.maxMessages,
  );
  const recent = messages.slice(-maxMessages);
  if (recent.length === 0) throw new Error("没有可发送的消息");

  let lastUserIndex = -1;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    if (recent[index]?.role === "user") {
      lastUserIndex = index;
      break;
    }
  }

  const requestMessages: AiChatMessageInput[] = recent.map((message, index) => {
    const isLatestUser = message.role === "user" && index === lastUserIndex;
    const images = isLatestUser ? (message.images ?? []).slice(-AI_CHAT_LIMITS.maxImages) : [];
    /*
     * 纯图片消息的文字是空串。图片只在最新一条用户消息里发送，历史里的空用户消息
     * 如果原样发出去会被服务端契约拒绝（用户消息至少要有文字或图片）。
     * 这里补一句占位说明：既保持消息序列合法，也告诉模型那一轮是图片消息。
     */
    const content =
      message.role === "user" && message.content.trim().length === 0 && images.length === 0
        ? (message.imageCount ?? 0) > 0
          ? "（上一轮发送的图片）"
          : "（上一条消息为空）"
        : message.content;
    return {
      role: message.role,
      content,
      ...(images.length > 0 ? { images } : {}),
    };
  });

  const hint = options.hint?.trim();
  return {
    preset,
    messages: requestMessages,
    ...(hint ? { hint: hint.slice(0, AI_CHAT_LIMITS.maxHintChars) } : {}),
  };
}

export async function getAiChatConfig(): Promise<AiChatConfig> {
  return api.get<AiChatConfig>("/ai/chat/config", { timeoutMs: 10_000 });
}

export async function sendAiChat(request: AiChatRequest): Promise<AiChatResponse> {
  return api.post<AiChatResponse>("/ai/chat", request, { timeoutMs: AI_CHAT_TIMEOUT_MS });
}

/** 设置页用：PUT /settings 是通用设置接口，密钥掩码由服务端处理（回传掩码不会覆盖原值）。 */
export async function saveAiChatSettings(patch: Record<string, unknown>): Promise<number> {
  const data = await api.request<{ saved: number }>("/settings", {
    method: "PUT",
    body: patch,
    timeoutMs: 15_000,
  });
  return data.saved;
}

/** 显式清除密钥：PUT null（不能传空串以外的掩码，掩码表示保持不变）。 */
export async function clearAiChatApiKey(): Promise<void> {
  await saveAiChatSettings({ "ai.chat.apiKey": null });
}

/** 是否属于「去设置里配一下就能解决」的错误（未配置密钥 / 密钥失效 / 模型名不对）。 */
export function isAiNotConfigured(error: unknown): boolean {
  return error instanceof ApiError && error.code === "not_configured";
}

/** 把未知异常翻成一句能直接展示给用户的话（超时不要显示成「稍后自动重试」）。 */
export function aiChatErrorMessage(error: unknown): string {
  if (error instanceof NetworkFailure) {
    if (error.code === "timeout") {
      return `AI 响应超时（超过 ${Math.round(AI_CHAT_TIMEOUT_MS / 1000)} 秒），请稍后重试或换一种更简短的说法。`;
    }
    return "连不上服务器：请检查网络，或确认后端服务已启动。";
  }
  if (error instanceof ApiError && error.message) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "AI 请求失败，请稍后重试。";
}
