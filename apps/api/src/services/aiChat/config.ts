import {
  AI_CHAT_LIMITS,
  AI_CHAT_PROVIDERS,
  AI_CHAT_PROVIDER_DEFAULTS,
  type AiChatConfig,
  type AiChatProvider,
} from "@detter/shared";
import type { Db } from "../../db/types";
import { readSettingValues } from "../../repo/settings";
import { presetMeta } from "./prompt";

/**
 * AI 对话的配置读写。
 *
 * 复用 settings 表（与提醒、课程设置同一套同步/掩码机制），不另建配置表：
 * - `ai.chat.apiKey` 在 SECRET_SETTING_KEYS 里，GET /settings 只回掩码；
 * - 其余三个键是可同步的普通设置，换设备后 provider / baseUrl / model 跟着走；
 * - 真实密钥只在服务端内部经 readSettingValues 读取，绝不进 HTTP 响应或日志。
 */

export const AI_CHAT_SETTING_KEYS = {
  provider: "ai.chat.provider",
  apiKey: "ai.chat.apiKey",
  baseUrl: "ai.chat.baseUrl",
  model: "ai.chat.model",
} as const;

/** 默认端点与模型定义在共享契约里（前端占位符用同一份），这里只消费。 */
export { AI_CHAT_PROVIDER_DEFAULTS };

export function normalizeProvider(raw: unknown): AiChatProvider {
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if ((AI_CHAT_PROVIDERS as readonly string[]).includes(trimmed)) {
      return trimmed as AiChatProvider;
    }
  }
  return "deepseek";
}

function trimmedString(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

export interface AiChatRuntimeConfig {
  provider: AiChatProvider;
  /** 生效的 baseUrl（自定义优先，否则 provider 默认） */
  baseUrl: string;
  /** 生效的 model（自定义优先，否则 provider 默认） */
  model: string;
  /** 真实密钥；仅服务端内部使用，不要放进任何 HTTP 响应/日志 */
  apiKey: string;
  customBaseUrl: string | null;
  customModel: string | null;
}

/**
 * 读取运行时配置（含真实密钥）。供路由/服务端调用；不要在 HTTP 响应里直接返回它。
 */
export async function readAiChatRuntimeConfig(
  db: Db,
  userId: string,
): Promise<AiChatRuntimeConfig> {
  const values = await readSettingValues(db, userId, [
    AI_CHAT_SETTING_KEYS.provider,
    AI_CHAT_SETTING_KEYS.apiKey,
    AI_CHAT_SETTING_KEYS.baseUrl,
    AI_CHAT_SETTING_KEYS.model,
  ]);

  const provider = normalizeProvider(values[AI_CHAT_SETTING_KEYS.provider]);
  const defaults = AI_CHAT_PROVIDER_DEFAULTS[provider];
  const customBaseUrl = trimmedString(values[AI_CHAT_SETTING_KEYS.baseUrl]) || null;
  const customModel = trimmedString(values[AI_CHAT_SETTING_KEYS.model]) || null;

  return {
    provider,
    baseUrl: customBaseUrl ?? defaults.baseUrl,
    model: customModel ?? defaults.model,
    apiKey: trimmedString(values[AI_CHAT_SETTING_KEYS.apiKey]),
    customBaseUrl,
    customModel,
  };
}

/** 对外配置：只给「是否已配置密钥」与生效值，密钥本体永不出现在这里。 */
export async function readAiChatConfig(db: Db, userId: string): Promise<AiChatConfig> {
  const runtime = await readAiChatRuntimeConfig(db, userId);
  return {
    provider: runtime.provider,
    baseUrl: runtime.baseUrl,
    model: runtime.model,
    customBaseUrl: runtime.customBaseUrl,
    customModel: runtime.customModel,
    keyConfigured: runtime.apiKey.length > 0,
    presets: presetMeta(),
    limits: {
      maxImages: AI_CHAT_LIMITS.maxImages,
      maxMessages: AI_CHAT_LIMITS.maxMessages,
      maxRequestBytes: AI_CHAT_LIMITS.maxRequestBytes,
    },
  };
}
