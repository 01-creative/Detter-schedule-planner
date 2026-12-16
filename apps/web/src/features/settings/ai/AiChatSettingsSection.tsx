import { useCallback, useEffect, useState } from "react";
import { Save, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { Badge, Button, Card, Input, useToast } from "@detter/ui";
import { AI_CHAT_PROVIDER_DEFAULTS, type AiChatConfig, type AiChatProvider } from "@detter/shared";
import {
  aiChatErrorMessage,
  clearAiChatApiKey,
  getAiChatConfig,
  saveAiChatSettings,
} from "@/features/ai/ai-chat";

/**
 * 设置页「AI 对话」区块。
 *
 * 只做三件事：选厂商 / 填密钥（只写不回显）/ 可选覆盖 baseUrl 与 model。
 * 密钥走通用 PUT /settings：已配置时留空 = 保持原值；服务端对回传的掩码也会跳过写入；
 * 显式清除才发 null。真实密钥永远不会回到浏览器。
 */

function providerLabel(provider: AiChatProvider): string {
  return provider === "openai" ? "OpenAI" : "DeepSeek 官方";
}

export function AiChatSettingsSection() {
  const { toast } = useToast();
  const [config, setConfig] = useState<AiChatConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [provider, setProvider] = useState<AiChatProvider>("deepseek");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");

  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);

  const applyConfig = useCallback((next: AiChatConfig) => {
    setConfig(next);
    setProvider(next.provider);
    setBaseUrl(next.customBaseUrl ?? "");
    setModel(next.customModel ?? "");
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await getAiChatConfig();
      applyConfig(next);
      setLoadError(null);
    } catch (error) {
      setLoadError(aiChatErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [applyConfig]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const changeProvider = (next: AiChatProvider) => {
    if (next === provider) return;
    setProvider(next);
    // 换厂商时清空自定义 baseUrl/model：沿用上一家的模型名通常会直接 404
    setBaseUrl("");
    setModel("");
  };

  const handleSave = async () => {
    const key = apiKey.trim();
    if (!config?.keyConfigured && key.length === 0) {
      toast({
        title: "请先填写 API Key",
        description: "没有密钥时 AI 助手无法调用模型。",
        tone: "danger",
      });
      return;
    }
    const nextBaseUrl = baseUrl.trim();
    if (nextBaseUrl.length > 0 && !/^https?:\/\//i.test(nextBaseUrl)) {
      toast({
        title: "基础地址格式不对",
        description: "需要以 http:// 或 https:// 开头。",
        tone: "danger",
      });
      return;
    }

    setSaving(true);
    try {
      const patch: Record<string, unknown> = {
        "ai.chat.provider": provider,
        // null = 回到该厂商默认值；空串会存成空值也等价，但显式 null 语义更清楚
        "ai.chat.baseUrl": nextBaseUrl || null,
        "ai.chat.model": model.trim() || null,
      };
      // 只有真的输入了新密钥才写；留空表示保持服务端原值
      if (key.length > 0) patch["ai.chat.apiKey"] = key;

      await saveAiChatSettings(patch);
      const next = await getAiChatConfig();
      applyConfig(next);
      setApiKey("");
      toast({
        title: "AI 对话设置已保存",
        description: "回到页面点击右上角「AI 助手」即可使用。",
        tone: "success",
      });
    } catch (error) {
      toast({ title: "保存失败", description: aiChatErrorMessage(error), tone: "danger" });
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    setClearing(true);
    try {
      await clearAiChatApiKey();
      const next = await getAiChatConfig();
      applyConfig(next);
      setApiKey("");
      toast({
        title: "已清除 API Key",
        description: "AI 助手在重新配置前无法使用。",
        tone: "success",
      });
    } catch (error) {
      toast({ title: "清除失败", description: aiChatErrorMessage(error), tone: "danger" });
    } finally {
      setClearing(false);
    }
  };

  const defaults = AI_CHAT_PROVIDER_DEFAULTS[provider];

  return (
    <Card className="space-y-3" id="ai-chat-settings">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles className="size-4 text-accent" aria-hidden="true" />
        <h2 className="text-h2 text-ink-900">AI 对话</h2>
        <Badge tone="accent">右侧助手</Badge>
        <Badge tone={config?.keyConfigured ? "success" : "neutral"} dot className="ml-auto">
          {config?.keyConfigured ? "已配置密钥" : "未配置密钥"}
        </Badge>
      </div>

      <p className="text-caption text-ink-500">
        页面右上角的「AI 助手」通过本服务端代理调用 DeepSeek 官方或 OpenAI
        兼容接口。密钥只保存在服务端设置里， 接口只回「是否已配置」，不会回显明文。
      </p>
      <p className="text-micro text-ink-300">
        AI 只能通过 MCP 工具操作 Detter 内部数据（任务 / 日程 / 收件箱 / 课程 / OKR /
        KPI），写操作自动记入审计； 「今日安排」预设为只读。
      </p>

      {loadError && !config && (
        <p
          role="status"
          className="rounded-md bg-warning-soft px-3 py-2 text-caption text-warning-ink"
        >
          读取配置失败：{loadError}
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1.5">
          <span className="text-caption text-ink-700">服务商</span>
          <select
            value={provider}
            onChange={(event) => changeProvider(event.target.value as AiChatProvider)}
            className="h-9 w-full rounded-md border border-border-strong bg-surface-solid px-2.5 text-body text-ink-900"
            aria-label="AI 服务商"
          >
            <option value="deepseek">DeepSeek 官方</option>
            <option value="openai">OpenAI</option>
          </select>
          <span className="block text-micro text-ink-300">
            两者都走 OpenAI 兼容的 /chat/completions 协议。
          </span>
        </label>

        <label className="block space-y-1.5">
          <span className="text-caption text-ink-700">API Key</span>
          <Input
            type="password"
            value={apiKey}
            autoComplete="off"
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={
              config?.keyConfigured
                ? "已配置（••••••••，留空保持不变）"
                : "粘贴 DeepSeek 或 OpenAI 的 API Key"
            }
            aria-label="AI API Key"
          />
          <span className="block text-micro text-ink-300">
            保存后不再回显明文；留空保存其它字段不会覆盖已配置的密钥。
          </span>
        </label>

        <label className="block space-y-1.5">
          <span className="text-caption text-ink-700">基础地址（可选）</span>
          <Input
            value={baseUrl}
            autoComplete="off"
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder={defaults.baseUrl}
            aria-label="AI 基础地址"
          />
          <span className="block text-micro text-ink-300">
            留空使用 {defaults.baseUrl}；也支持其它 OpenAI 兼容端点（带不带 /v1 都行）。
          </span>
        </label>

        <label className="block space-y-1.5">
          <span className="text-caption text-ink-700">模型（可选）</span>
          <Input
            value={model}
            autoComplete="off"
            onChange={(event) => setModel(event.target.value)}
            placeholder={defaults.model}
            aria-label="AI 模型"
          />
          <span className="block text-micro text-ink-300">
            留空使用 {defaults.model}；DeepSeek 官方 deepseek-chat 目前不支持图片输入。
          </span>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          loading={saving}
          disabled={loading || clearing}
          onClick={() => void handleSave()}
          leftIcon={<Save className="size-3.5" aria-hidden="true" />}
        >
          保存设置
        </Button>
        {config?.keyConfigured && (
          <Button
            size="sm"
            variant="ghost"
            loading={clearing}
            disabled={saving}
            onClick={() => void handleClearKey()}
            leftIcon={<Trash2 className="size-3.5" aria-hidden="true" />}
          >
            清除密钥
          </Button>
        )}
        <span className="min-w-0 text-micro text-ink-300">
          {config
            ? `当前生效：${providerLabel(config.provider)} · ${config.baseUrl} · ${config.model}`
            : loading
              ? "正在读取配置…"
              : "尚未读取到配置"}
        </span>
      </div>

      <div className="flex items-start gap-1.5 rounded-md bg-surface-sunken px-3 py-2 text-micro text-ink-500">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
        <p>
          浏览器只与本服务通信，密钥不会下发到前端；所有平台内写操作都经 MCP 工具执行并记入
          audit_log， 删除类操作还会要求 AI 先得到你的明确指令。
        </p>
      </div>
    </Card>
  );
}
