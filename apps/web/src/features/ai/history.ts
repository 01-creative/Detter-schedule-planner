import type { AiChatToolCall } from "@detter/shared";

/**
 * AI 对话历史（浏览器本地）。
 *
 * 取舍：
 * - 按预设分开存：不同预设的上下文互不污染，切换预设等于切换一段对话；
 * - 最多保留最近 40 条；图片是 data URL，写进 localStorage 很快撑爆配额，
 *   而且刷新后重新发送旧图也没有意义——只保留「曾经有几张图」的提示，不存图片本体；
 * - 纯函数集中在这里，便于单测「上限 / 不持久化图片 / 损坏数据兜底」。
 */

export const AI_CHAT_STORAGE_KEY = "detter.aiChat.history.v1";
export const AI_CHAT_MAX_STORED_MESSAGES = 40;

export interface PersistedChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** 这条消息曾经附带几张图片（图片本体不持久化）；刷新后据此提示 */
  imageCount?: number;
  /** 助手消息附带的工具调用摘要 */
  toolCalls?: AiChatToolCall[];
  createdAt: number;
}

export interface ChatMessage extends PersistedChatMessage {
  /** 本次会话内保留的原图 data URL；不会写进 localStorage */
  images?: string[];
}

export type StoredHistories = Record<string, PersistedChatMessage[]>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeToolCalls(raw: unknown): AiChatToolCall[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const calls: AiChatToolCall[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.name !== "string" || typeof item.resultPreview !== "string") continue;
    calls.push({
      name: item.name,
      args: item.args,
      ok: item.ok === true,
      resultPreview: item.resultPreview,
    });
  }
  return calls.length > 0 ? calls : undefined;
}

function sanitizePersistedMessage(raw: unknown, index: number): PersistedChatMessage | null {
  if (!isRecord(raw)) return null;
  const role = raw.role === "user" || raw.role === "assistant" ? raw.role : null;
  if (!role || typeof raw.content !== "string") return null;
  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
  const imageCount =
    typeof raw.imageCount === "number" && Number.isFinite(raw.imageCount) && raw.imageCount > 0
      ? Math.trunc(raw.imageCount)
      : undefined;
  const toolCalls = role === "assistant" ? sanitizeToolCalls(raw.toolCalls) : undefined;
  return {
    id: typeof raw.id === "string" && raw.id.length > 0 ? raw.id : `restored-${index}-${createdAt}`,
    role,
    content: raw.content,
    ...(imageCount === undefined ? {} : { imageCount }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    createdAt,
  };
}

/** 读全部预设的历史（损坏/被手改过的数据静默降级为空，不让面板打不开）。 */
export function readStoredHistories(): StoredHistories {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(AI_CHAT_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const histories: StoredHistories = {};
    for (const [presetId, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      const messages = list
        .map((item, index) => sanitizePersistedMessage(item, index))
        .filter((item): item is PersistedChatMessage => item !== null)
        .slice(-AI_CHAT_MAX_STORED_MESSAGES);
      if (messages.length > 0) histories[presetId] = messages;
    }
    return histories;
  } catch {
    return {};
  }
}

/** 读某个预设的历史（图片本就不在存储里，返回的消息不会带 images）。 */
export function loadStoredHistory(presetId: string): ChatMessage[] {
  return (readStoredHistories()[presetId] ?? []).map((message) => ({ ...message }));
}

function toPersisted(message: ChatMessage): PersistedChatMessage {
  const { images, ...rest } = message;
  const imageCount = images && images.length > 0 ? images.length : rest.imageCount;
  return {
    ...rest,
    ...(imageCount !== undefined && imageCount > 0 ? { imageCount } : {}),
  };
}

/** 写某个预设的历史；最多保留最近 40 条，空对话会删掉该预设的键。 */
export function saveStoredHistory(presetId: string, messages: readonly ChatMessage[]): void {
  if (typeof window === "undefined") return;
  try {
    const histories = readStoredHistories();
    const persisted = messages.slice(-AI_CHAT_MAX_STORED_MESSAGES).map(toPersisted);
    if (persisted.length === 0) delete histories[presetId];
    else histories[presetId] = persisted;
    window.localStorage.setItem(AI_CHAT_STORAGE_KEY, JSON.stringify(histories));
  } catch {
    // 隐私模式 / 配额满：历史只留在内存里，不能因此让对话失败
  }
}

export function clearStoredHistory(presetId: string): void {
  saveStoredHistory(presetId, []);
}

let fallbackSeq = 0;

/** 消息 id：优先 crypto.randomUUID，退化时用时间 + 自增序号。 */
export function newMessageId(now: number = Date.now()): string {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  fallbackSeq += 1;
  return `m-${now.toString(36)}-${fallbackSeq}`;
}
