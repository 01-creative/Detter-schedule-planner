import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, ClipboardEvent, KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  ChevronDown,
  CircleAlert,
  Eraser,
  ImagePlus,
  LoaderCircle,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { Button, cn, useToast } from "@detter/ui";
import type { AiChatToolCall } from "@detter/shared";
import { useUIStore } from "@/stores/ui";
import {
  DEFAULT_PRESET_ID,
  presetIcon,
  presetUi,
  presetsFromConfig,
  type PresetUi,
} from "./presets";
import { useAiChat } from "./useAiChat";
import type { ChatMessage } from "./history";
import {
  IMAGE_BUDGET_BYTES,
  MAX_ATTACHMENTS,
  dataUrlBytes,
  extractClipboardImages,
  isImageFile,
  prepareImageFiles,
} from "./image-compress";

/**
 * 右侧可弹出的 AI 助手抽屉。
 *
 * 形态：
 * - 桌面 420px 从右侧滑出；<640px 全宽。带半透明遮罩，点遮罩 / Esc / 右上角关闭；
 * - 打开时焦点进输入框，Tab 在抽屉内循环；不锁 body 滚动（和现有 Sheet 的锁滚动不同，
 *   这里刻意让用户能对照页面内容，比如把通知贴进来时还能看到原页面）；
 * - 组件常驻挂载（由 AppShell 挂），关闭只切可见性：再打开时对话历史、输入草稿都还在。
 *
 * 面板本身不碰业务逻辑与 prompt：发送走 useAiChat → /api/v1/ai/chat，
 * 工具调用摘要由服务端返回；所有「平台内部操作」都在服务端经 MCP 工具完成。
 */

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="file"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const THINKING_HINTS = ["正在理解你的消息…", "正在调用工具、整理内容…", "快好了，正在组织回复…"];

function formatArgs(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2) ?? String(args);
  } catch {
    return String(args);
  }
}

function providerLabel(provider: string): string {
  return provider === "openai" ? "OpenAI" : "DeepSeek";
}

export function AiChatPanel() {
  const open = useUIStore((state) => state.aiPanelOpen);
  const setOpen = useUIStore((state) => state.setAiPanelOpen);
  const navigate = useNavigate();
  const { toast } = useToast();

  const [presetId, setPresetId] = useState<string>(DEFAULT_PRESET_ID);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [preparingImages, setPreparingImages] = useState(false);

  const panelRef = useRef<HTMLElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  const handleError = useCallback(
    (message: string) => {
      toast({ title: "AI 对话出错", description: message, tone: "danger" });
    },
    [toast],
  );

  const { messages, config, configError, loading, error, keyMissing, send, retry, clear } =
    useAiChat({ presetId, active: open, onError: handleError });

  const presets = useMemo(() => presetsFromConfig(config), [config]);
  const ui = presetUi(presetId);

  /* 服务端预设清单更新后，如果当前 id 已不存在（旧缓存/旧前端），回到默认预设 */
  useEffect(() => {
    if (
      config &&
      config.presets.length > 0 &&
      !config.presets.some((preset) => preset.id === presetId)
    ) {
      setPresetId(DEFAULT_PRESET_ID);
    }
  }, [config, presetId]);

  /* 打开：记录原焦点 → 焦点进输入框；Esc 关闭；Tab 在抽屉内循环；关闭后还原焦点。 */
  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => textareaRef.current?.focus(), 0);

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.isComposing) return;
        event.preventDefault();
        setOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (!first || !last) return;
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown);
      restoreFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [open, setOpen]);

  /* 新消息 / 加载态出现时滚到底部（对话流最常用的视口位置）。 */
  useEffect(() => {
    const container = messagesRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [messages.length, loading, error, open]);

  const addFiles = useCallback(
    async (files: File[]) => {
      if (loading || preparingImages) return;
      const imageFiles = files.filter(isImageFile);
      if (imageFiles.length === 0) {
        toast({
          title: "只能添加图片",
          description: "支持 PNG / JPG / WebP / GIF 截图。",
          tone: "info",
        });
        return;
      }
      const remaining = MAX_ATTACHMENTS - attachments.length;
      if (remaining <= 0) {
        toast({
          title: `最多添加 ${MAX_ATTACHMENTS} 张图片`,
          description: "发送后再加，或先移除已有图片。",
          tone: "info",
        });
        return;
      }
      const accepted = imageFiles.slice(0, remaining);
      if (imageFiles.length > remaining) {
        toast({
          title: `最多 ${MAX_ATTACHMENTS} 张图片，已忽略多出的 ${imageFiles.length - remaining} 张`,
          tone: "info",
        });
      }
      setPreparingImages(true);
      try {
        const existingBytes = attachments.reduce((sum, url) => sum + dataUrlBytes(url), 0);
        const urls = await prepareImageFiles(accepted, {
          budgetBytes: IMAGE_BUDGET_BYTES - existingBytes,
        });
        setAttachments((current) => [...current, ...urls].slice(0, MAX_ATTACHMENTS));
        textareaRef.current?.focus();
      } catch (err) {
        toast({
          title: "图片处理失败",
          description: err instanceof Error ? err.message : "请换一张图片试试。",
          tone: "danger",
        });
      } finally {
        setPreparingImages(false);
      }
    },
    [attachments, loading, preparingImages, toast],
  );

  const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // 清空 value 才能连续选同一张图
    event.target.value = "";
    if (files.length > 0) void addFiles(files);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardImages(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  };

  const handleSend = useCallback(async () => {
    if (loading || preparingImages) return;
    const textToSend = text;
    const imagesToSend = [...attachments];
    if (textToSend.trim().length === 0 && imagesToSend.length === 0) {
      textareaRef.current?.focus();
      return;
    }
    setText("");
    setAttachments([]);
    const result = await send({ text: textToSend, images: imagesToSend });
    // 本地校验失败（如请求体超限）时没有落历史，把输入与图片还给用户
    if (!result.ok && result.keepInput) {
      setText(textToSend);
      setAttachments(imagesToSend);
    }
    textareaRef.current?.focus();
  }, [attachments, loading, preparingImages, send, text]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法组词时，回车是「选词」不是发送
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  const switchPreset = (id: string) => {
    if (loading || id === presetId) return;
    setPresetId(id);
    setAttachments([]);
  };

  const handleClear = () => {
    if (loading) return;
    clear();
    setText("");
    setAttachments([]);
    textareaRef.current?.focus();
  };

  const handleRetry = () => {
    if (loading) return;
    void retry();
  };

  const goSettings = () => {
    setOpen(false);
    navigate("/settings");
  };

  const applyExample = (example: string) => {
    setText(example);
    textareaRef.current?.focus();
  };

  if (typeof document === "undefined") return null;

  const showKeyBanner = !error && (keyMissing || Boolean(config && !config.keyConfigured));
  const canRetry = messages[messages.length - 1]?.role === "user";
  const canSend =
    !loading && !preparingImages && (text.trim().length > 0 || attachments.length > 0);

  return createPortal(
    <div className={cn("fixed inset-0 z-50", open ? "" : "pointer-events-none")}>
      <div
        className={cn(
          "absolute inset-0 transition-opacity duration-200",
          open ? "opacity-100" : "opacity-0",
        )}
        style={{ backgroundColor: "var(--scrim)" }}
        onClick={() => setOpen(false)}
        aria-hidden="true"
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal={open ? "true" : undefined}
        aria-hidden={!open}
        aria-label="AI 助手"
        tabIndex={-1}
        className={cn(
          "absolute inset-y-0 right-0 flex w-full flex-col border-l border-border bg-surface-solid shadow-3 outline-none transition-[transform,visibility] duration-[var(--dur-3)] ease-out sm:w-[420px]",
          open ? "visible translate-x-0" : "invisible translate-x-full",
        )}
      >
        {/* 顶部：标题 + 清空 + 设置 + 关闭 */}
        <header className="flex shrink-0 items-start gap-2.5 border-b border-border px-4 py-3">
          <span
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent"
            aria-hidden="true"
          >
            <Sparkles className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-h2 text-ink-900">AI 助手</h2>
            <p className="truncate text-micro text-ink-300">
              {config ? `${providerLabel(config.provider)} · ${config.model}` : "正在读取配置…"}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              aria-label="清空对话"
              title="清空对话"
              disabled={loading || messages.length === 0}
              onClick={handleClear}
              className="relative flex size-8 items-center justify-center rounded-md text-ink-500 transition-colors duration-[var(--dur-1)] after:absolute after:-inset-1.5 after:content-[''] hover:bg-surface-sunken hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Eraser className="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="AI 助手设置"
              title="AI 助手设置"
              onClick={goSettings}
              className="relative flex size-8 items-center justify-center rounded-md text-ink-500 transition-colors duration-[var(--dur-1)] after:absolute after:-inset-1.5 after:content-[''] hover:bg-surface-sunken hover:text-ink-900"
            >
              <Settings className="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="关闭 AI 助手"
              title="关闭"
              onClick={() => setOpen(false)}
              className="relative flex size-8 items-center justify-center rounded-md text-ink-500 transition-colors duration-[var(--dur-1)] after:absolute after:-inset-1.5 after:content-[''] hover:bg-surface-sunken hover:text-ink-900"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* 预设切换 */}
        <div
          role="tablist"
          aria-label="对话预设"
          className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border px-3 py-2"
        >
          {presets.map((preset) => {
            const selected = preset.id === presetId;
            const Icon = presetIcon(preset);
            return (
              <button
                key={preset.id}
                type="button"
                role="tab"
                aria-selected={selected}
                disabled={loading}
                onClick={() => switchPreset(preset.id)}
                className={cn(
                  "flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-caption transition-colors duration-[var(--dur-1)] disabled:cursor-not-allowed disabled:opacity-60",
                  selected
                    ? "border-accent/30 bg-accent-soft text-accent"
                    : "border-border bg-surface-solid text-ink-500 hover:border-border-strong hover:text-ink-900",
                )}
              >
                <Icon className="size-3.5" aria-hidden="true" />
                {preset.name}
              </button>
            );
          })}
        </div>

        {showKeyBanner && (
          <div className="mx-3 mt-2 flex shrink-0 items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-caption text-warning-ink">
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p className="min-w-0 flex-1">
              {config && !config.keyConfigured
                ? "还没有配置 AI 的 API Key。"
                : "AI 服务密钥不可用或未配置。"}
              <button
                type="button"
                onClick={goSettings}
                className="ml-1 font-strong underline underline-offset-2 hover:text-ink-900"
              >
                去设置填写
              </button>
            </p>
          </div>
        )}

        {/* 消息区 */}
        <div
          ref={messagesRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
        >
          {configError && !config && (
            <p
              role="status"
              className="mb-3 rounded-md bg-warning-soft px-3 py-2 text-micro text-warning-ink"
            >
              读取 AI 配置失败：{configError}。仍可直接发送，服务端会返回具体原因。
            </p>
          )}

          {messages.length === 0 && !loading ? (
            <EmptyState ui={ui} onPickExample={applyExample} />
          ) : (
            <ol className="space-y-4">
              {messages.map((message) => (
                <li key={message.id}>
                  {message.role === "user" ? (
                    <UserBubble message={message} />
                  ) : (
                    <AssistantBubble message={message} />
                  )}
                </li>
              ))}
            </ol>
          )}

          {loading && (
            <div className="mt-3">
              <TypingIndicator />
            </div>
          )}
        </div>

        {/* 错误提示：面板内可读 + 重试 / 去设置；同时 useAiChat 会触发 toast */}
        {error && (
          <div
            role="alert"
            className="mx-3 mb-2 flex shrink-0 items-start gap-2 rounded-md border border-danger/20 bg-danger-soft px-3 py-2 text-caption text-danger-ink"
          >
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="break-words">{error}</p>
              <div className="flex flex-wrap gap-2">
                {canRetry && (
                  <button
                    type="button"
                    onClick={handleRetry}
                    disabled={loading}
                    className="inline-flex items-center gap-1 rounded-md border border-danger/25 bg-surface-solid px-2 py-0.5 text-micro font-strong text-danger-ink hover:bg-surface-sunken disabled:opacity-50"
                  >
                    <RotateCcw className="size-3" aria-hidden="true" />
                    重试
                  </button>
                )}
                {(keyMissing || (config && !config.keyConfigured)) && (
                  <button
                    type="button"
                    onClick={goSettings}
                    className="inline-flex items-center gap-1 rounded-md border border-danger/25 bg-surface-solid px-2 py-0.5 text-micro font-strong text-danger-ink hover:bg-surface-sunken"
                  >
                    <Settings className="size-3" aria-hidden="true" />
                    去设置
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 输入区 */}
        <div className="shrink-0 border-t border-border bg-surface-solid px-3 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          {attachments.length > 0 && (
            <ul className="mb-2 flex gap-2 overflow-x-auto pb-1" aria-label="待发送图片">
              {attachments.map((url, index) => (
                <li key={`${index}-${url.slice(-16)}`} className="relative shrink-0">
                  <img
                    src={url}
                    alt={`待发送图片 ${index + 1}`}
                    className="size-16 rounded-md border border-border object-cover"
                  />
                  <button
                    type="button"
                    aria-label={`移除图片 ${index + 1}`}
                    onClick={() =>
                      setAttachments((current) =>
                        current.filter((_, itemIndex) => itemIndex !== index),
                      )
                    }
                    className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-surface-solid text-ink-500 shadow-1 hover:text-ink-900"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="rounded-lg border border-border-strong bg-surface-solid focus-within:border-accent focus-within:ring-4 focus-within:ring-accent/15">
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={ui.placeholder}
              aria-label="输入给 AI 的消息"
              rows={2}
              className="block max-h-40 min-h-[52px] w-full resize-none bg-transparent px-3 pt-2 text-body text-ink-900 outline-none placeholder:text-ink-300"
            />
            <div className="flex items-center gap-1.5 px-2 pb-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={onPickFiles}
              />
              <button
                type="button"
                aria-label="添加图片"
                title="添加图片"
                disabled={loading || preparingImages || attachments.length >= MAX_ATTACHMENTS}
                onClick={() => fileInputRef.current?.click()}
                className="relative flex size-8 items-center justify-center rounded-md text-ink-500 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {preparingImages ? (
                  <LoaderCircle className="size-4 animate-driven-spin" aria-hidden="true" />
                ) : (
                  <ImagePlus className="size-4" aria-hidden="true" />
                )}
              </button>
              <span className="min-w-0 flex-1 truncate text-micro text-ink-300">
                {loading ? "AI 正在回复…" : "Enter 发送 · Shift+Enter 换行 · 可直接粘贴截图"}
              </span>
              <Button
                type="button"
                size="sm"
                onClick={() => void handleSend()}
                loading={loading}
                disabled={!canSend}
                aria-label="发送"
                leftIcon={<Send className="size-3.5" aria-hidden="true" />}
              >
                发送
              </Button>
            </div>
          </div>
        </div>
      </aside>
    </div>,
    document.body,
  );
}

function EmptyState({
  ui,
  onPickExample,
}: {
  ui: PresetUi;
  onPickExample: (example: string) => void;
}) {
  const Icon = ui.icon;
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-3 px-2 py-6 text-center">
      <span
        className="flex size-11 items-center justify-center rounded-xl bg-accent-soft text-accent"
        aria-hidden="true"
      >
        <Icon className="size-5" />
      </span>
      <div className="space-y-1">
        <p className="text-body font-strong text-ink-900">{ui.emptyTitle}</p>
        <p className="mx-auto max-w-[320px] text-caption text-ink-500">{ui.emptyDescription}</p>
      </div>
      {ui.examples.length > 0 && (
        <div className="flex w-full flex-wrap justify-center gap-1.5 pt-1">
          {ui.examples.map((example) => (
            <button
              key={example}
              type="button"
              onClick={() => onPickExample(example)}
              className="rounded-full border border-border bg-surface-solid px-2.5 py-1 text-micro text-ink-700 transition-colors duration-[var(--dur-1)] hover:border-border-strong hover:text-ink-900"
            >
              {example}
            </button>
          ))}
        </div>
      )}
      <p className="pt-1 text-micro text-ink-300">点示例可填入输入框，再按 Enter 发送</p>
    </div>
  );
}

function UserBubble({ message }: { message: ChatMessage }) {
  const images = message.images ?? [];
  const droppedCount = images.length === 0 ? (message.imageCount ?? 0) : 0;
  return (
    <div className="flex flex-col items-end gap-1.5">
      {images.length > 0 && (
        <div className="flex max-w-[88%] flex-wrap justify-end gap-1.5">
          {images.map((url, index) => (
            <img
              key={`${message.id}-${index}`}
              src={url}
              alt={`发送的图片 ${index + 1}`}
              className="max-h-36 max-w-[160px] rounded-md border border-border object-contain"
            />
          ))}
        </div>
      )}
      {droppedCount > 0 && (
        <p className="text-micro text-ink-300">含 {droppedCount} 张图片（刷新后不保留）</p>
      )}
      {message.content.length > 0 && (
        <div className="max-w-[88%] rounded-[var(--r-lg)] rounded-br-sm bg-accent-soft px-3 py-2 text-body whitespace-pre-wrap break-words text-ink-900">
          {message.content}
        </div>
      )}
    </div>
  );
}

function AssistantBubble({ message }: { message: ChatMessage }) {
  const toolCalls = message.toolCalls ?? [];
  return (
    <div className="flex gap-2.5">
      <span
        className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent"
        aria-hidden="true"
      >
        <Sparkles className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        {message.content.length > 0 && (
          <div className="text-body whitespace-pre-wrap break-words text-ink-900">
            {message.content}
          </div>
        )}
        {toolCalls.length > 0 && (
          <div className="space-y-1.5" aria-label="工具调用">
            {toolCalls.map((call, index) => (
              <ToolCallRow key={`${message.id}-${index}`} call={call} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** 工具调用折叠条：默认只显示「已调用 create_task · 摘要」，点开看参数与结果摘要。 */
function ToolCallRow({ call }: { call: AiChatToolCall }) {
  const [expanded, setExpanded] = useState(false);
  const label = call.ok ? "已调用" : "调用失败";
  return (
    <div
      className={cn(
        "overflow-hidden rounded-md border",
        call.ok ? "border-border bg-surface-sunken/50" : "border-danger/20 bg-danger-soft",
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-micro"
      >
        <Wrench
          className={cn("size-3.5 shrink-0", call.ok ? "text-ink-300" : "text-danger-ink")}
          aria-hidden="true"
        />
        <span className={cn("shrink-0 font-strong", call.ok ? "text-ink-700" : "text-danger-ink")}>
          {label} {call.name}
        </span>
        <span className="min-w-0 flex-1 truncate text-ink-300">{call.resultPreview}</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-ink-300 transition-transform duration-[var(--dur-1)]",
            expanded && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>
      {expanded && (
        <div className="space-y-1.5 border-t border-border px-2.5 py-2 text-micro text-ink-500">
          <div>
            <p className="text-ink-300">参数</p>
            <pre className="mt-1 max-h-32 overflow-auto rounded bg-surface-solid p-1.5 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all text-ink-700">
              {formatArgs(call.args)}
            </pre>
          </div>
          <div>
            <p className="text-ink-300">结果摘要</p>
            <p className="mt-0.5 break-words text-ink-700">{call.resultPreview}</p>
          </div>
        </div>
      )}
    </div>
  );
}

/** 等待回复时的动态提示：三点呼吸 + 轮换文案（工具循环可能持续数秒，别让用户以为卡死）。 */
function TypingIndicator() {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % THINKING_HINTS.length);
    }, 1800);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 py-1 text-caption text-ink-500"
    >
      <span className="flex items-center gap-1" aria-hidden="true">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="size-1.5 animate-pulse rounded-full bg-accent"
            style={{ animationDelay: `${dot * 160}ms` }}
          />
        ))}
      </span>
      {THINKING_HINTS[index]}
    </div>
  );
}
