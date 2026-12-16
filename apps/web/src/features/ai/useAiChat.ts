import { useCallback, useEffect, useRef, useState } from "react";
import { AI_CHAT_LIMITS, type AiChatConfig } from "@detter/shared";
import {
  aiChatErrorMessage,
  buildAiChatRequest,
  getAiChatConfig,
  isAiNotConfigured,
  sendAiChat,
} from "./ai-chat";
import { loadStoredHistory, newMessageId, saveStoredHistory, type ChatMessage } from "./history";
import { jsonBytes } from "./image-compress";

/**
 * AI 对话面板的状态机。
 *
 * 职责收在一处：加载/持久化历史、请求配置、发送与重试、错误归类。
 * 面板只负责渲染与输入；这样纯逻辑（消息构造、预算、历史）可以先单测，
 * 组件测试则用假 fetch 驱动整条链路。
 */

export interface UseAiChatOptions {
  presetId: string;
  /** 面板是否打开：每次打开刷新一次配置，设置页改完密钥后不用刷新整页 */
  active: boolean;
  /** 发送失败时回调（面板用它弹 toast）；同一句错误也会写进 state 供面板内展示 */
  onError?: (message: string) => void;
}

export interface SendChatInput {
  text: string;
  images?: string[];
}

export interface SendChatResult {
  ok: boolean;
  /** true = 本地校验失败（没有写入历史），面板应把输入与附件还给用户 */
  keepInput?: boolean;
}

export interface UseAiChatResult {
  messages: ChatMessage[];
  config: AiChatConfig | null;
  configLoading: boolean;
  configError: string | null;
  loading: boolean;
  error: string | null;
  keyMissing: boolean;
  send: (input: SendChatInput) => Promise<SendChatResult>;
  retry: () => Promise<SendChatResult>;
  clear: () => void;
  reloadConfig: () => Promise<void>;
}

export function useAiChat({ presetId, active, onError }: UseAiChatOptions): UseAiChatResult {
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadStoredHistory(presetId));
  const [config, setConfig] = useState<AiChatConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(false);

  const presetRef = useRef(presetId);
  const busyRef = useRef(false);
  const requestSeqRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  /* 切换预设：换成本预设的历史；作废在途请求（面板在加载中会禁用切换，这里是双保险）。 */
  useEffect(() => {
    presetRef.current = presetId;
    requestSeqRef.current += 1;
    busyRef.current = false;
    setLoading(false);
    setMessages(loadStoredHistory(presetId));
    setError(null);
    setKeyMissing(false);
  }, [presetId]);

  const reloadConfig = useCallback(async () => {
    setConfigLoading(true);
    try {
      const next = await getAiChatConfig();
      setConfig(next);
      setKeyMissing((current) => (next.keyConfigured ? false : current));
      setConfigError(null);
    } catch (err) {
      setConfigError(aiChatErrorMessage(err));
    } finally {
      setConfigLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    // 重新打开面板时清掉上一次的旧错误（比如去设置页配好密钥后回来）；历史仍保留
    setError(null);
    void reloadConfig();
  }, [active, reloadConfig]);

  const execute = useCallback(
    async (
      nextMessages: ChatMessage[],
      preset: string,
      appendUser: boolean,
    ): Promise<SendChatResult> => {
      if (busyRef.current) return { ok: false, keepInput: appendUser };

      let request;
      try {
        request = buildAiChatRequest(
          preset,
          nextMessages.map((message) => ({
            role: message.role,
            content: message.content,
            images: message.images,
            imageCount: message.imageCount,
          })),
        );
      } catch (err) {
        const message = aiChatErrorMessage(err);
        setError(message);
        onErrorRef.current?.(message);
        return { ok: false, keepInput: appendUser };
      }

      // 发送前最后一道总大小校验：图片单独有预算，但历史文字也可能把请求撑过 900KB
      const bytes = jsonBytes(request);
      if (bytes > AI_CHAT_LIMITS.maxRequestBytes) {
        const message = `这次发送的内容约 ${Math.round(bytes / 1024)}KB，超过 ${Math.round(
          AI_CHAT_LIMITS.maxRequestBytes / 1024,
        )}KB 上限；请减少图片或缩短文字后再试。`;
        setError(message);
        onErrorRef.current?.(message);
        return { ok: false, keepInput: true };
      }

      busyRef.current = true;
      requestSeqRef.current += 1;
      const seq = requestSeqRef.current;
      setLoading(true);
      setError(null);
      setKeyMissing(false);

      if (appendUser) {
        setMessages(nextMessages);
        saveStoredHistory(preset, nextMessages);
      }

      try {
        const response = await sendAiChat(request);
        if (requestSeqRef.current !== seq || presetRef.current !== preset) return { ok: true };
        const assistant: ChatMessage = {
          id: newMessageId(),
          role: "assistant",
          content: response.message.content,
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
          createdAt: Date.now(),
        };
        const merged = [...nextMessages, assistant];
        setMessages(merged);
        saveStoredHistory(preset, merged);
        // 能成功调通说明密钥可用：顺手清掉「未配置」横幅，不必等下次打开面板
        setConfig((current) =>
          current && !current.keyConfigured ? { ...current, keyConfigured: true } : current,
        );
        return { ok: true };
      } catch (err) {
        if (requestSeqRef.current !== seq || presetRef.current !== preset) return { ok: false };
        const message = aiChatErrorMessage(err);
        setError(message);
        setKeyMissing(isAiNotConfigured(err));
        onErrorRef.current?.(message);
        return { ok: false };
      } finally {
        if (requestSeqRef.current === seq) {
          busyRef.current = false;
          setLoading(false);
        }
      }
    },
    [],
  );

  const send = useCallback(
    async ({ text, images = [] }: SendChatInput): Promise<SendChatResult> => {
      const trimmed = text.trim();
      const cleanImages = images.filter((url) => url.length > 0);
      if (trimmed.length === 0 && cleanImages.length === 0) {
        onErrorRef.current?.("写点什么，或贴一张图片再发送。");
        return { ok: false, keepInput: true };
      }
      if (trimmed.length > AI_CHAT_LIMITS.maxMessageChars) {
        const message = `单条消息最多 ${AI_CHAT_LIMITS.maxMessageChars} 字，当前 ${trimmed.length} 字；请精简后再发送。`;
        setError(message);
        onErrorRef.current?.(message);
        return { ok: false, keepInput: true };
      }
      if (busyRef.current) return { ok: false, keepInput: true };

      const userMessage: ChatMessage = {
        id: newMessageId(),
        role: "user",
        content: trimmed,
        ...(cleanImages.length > 0 ? { images: cleanImages, imageCount: cleanImages.length } : {}),
        createdAt: Date.now(),
      };
      return execute([...messages, userMessage], presetId, true);
    },
    [execute, messages, presetId],
  );

  const retry = useCallback(async (): Promise<SendChatResult> => {
    if (busyRef.current) return { ok: false };
    const last = messages[messages.length - 1];
    if (!last || last.role !== "user") return { ok: false };
    return execute(messages, presetId, false);
  }, [execute, messages, presetId]);

  const clear = useCallback(() => {
    if (busyRef.current) return;
    requestSeqRef.current += 1;
    setMessages([]);
    saveStoredHistory(presetId, []);
    setError(null);
    setKeyMissing(false);
  }, [presetId]);

  return {
    messages,
    config,
    configLoading,
    configError,
    loading,
    error,
    keyMissing,
    send,
    retry,
    clear,
    reloadConfig,
  };
}
