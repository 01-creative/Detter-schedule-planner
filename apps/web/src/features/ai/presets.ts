import {
  CalendarDays,
  Inbox,
  ListPlus,
  MessageSquare,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import {
  AI_CHAT_PRESET_IDS,
  DEFAULT_AI_CHAT_PRESET,
  type AiChatConfig,
  type AiChatPresetId,
  type AiChatPresetMeta,
} from "@detter/shared";

/**
 * 预设的「界面元数据」。
 *
 * 提示词正文只在服务端（apps/api/src/services/aiChat/prompt.ts），这里绝不复制 prompt；
 * 这里只放 UI 需要而服务端不关心的东西：图标组件、placeholder、空状态文案、示例句。
 * 预设的 id/name/description 以 GET /ai/chat/config 返回为准，FALLBACK_PRESETS 仅在配置
 * 还没加载完或请求失败时兜底，id 与共享契约 AI_CHAT_PRESET_IDS 对齐。
 */

export const DEFAULT_PRESET_ID = DEFAULT_AI_CHAT_PRESET;

export interface PresetUi {
  icon: LucideIcon;
  /** 输入框 placeholder：默认预设强调「直接贴通知/截图」 */
  placeholder: string;
  emptyTitle: string;
  emptyDescription: string;
  examples: readonly string[];
}

const PRESET_UI: Record<AiChatPresetId, PresetUi> = {
  "add-task": {
    icon: ListPlus,
    placeholder: "把通知文字粘进来，或直接贴截图（Enter 发送）",
    emptyTitle: "把通知或截图变成任务",
    emptyDescription:
      "不用解释要做什么：直接把通知文字粘进来，或按 Ctrl+V 贴截图。我会提取标题、时间、地点与课程，判断象限后建好任务并列出确认。",
    examples: [
      "明天下午 3 点前交高数作业",
      "周五前完成英语小组展示，地点 A203",
      "下周一上午 9 点 期中考试 教三 201",
    ],
  },
  "triage-inbox": {
    icon: Inbox,
    placeholder: "说「整理收件箱」或直接点发送…",
    emptyTitle: "整理收件箱",
    emptyDescription:
      "我会逐条读取收件箱里的待办，把能确定的事项整理成任务或日程，并汇报哪些还需要你确认。",
    examples: ["帮我整理收件箱", "把收件箱里今天的待办都分诊掉"],
  },
  "plan-today": {
    icon: CalendarDays,
    placeholder: "问「今天怎么安排？」，或直接点发送…",
    emptyTitle: "看看今天的安排",
    emptyDescription:
      "只读查询今天的日程与任务，按时间顺序给你一份简短安排建议；不会修改任何数据。",
    examples: ["今天怎么安排？", "今天有哪些事最该先做？"],
  },
  free: {
    icon: MessageSquare,
    placeholder: "问点什么，或让我帮你改任务…",
    emptyTitle: "自由对话",
    emptyDescription:
      "按你的要求查询或操作 Detter 内部数据，比如找任务、改时间、标记完成；删除等破坏性操作会先确认。",
    examples: ["这周还有哪些任务没完成？", "把 T-3 改到明天下午", "帮我找一下和论文相关的任务"],
  },
};

const GENERIC_UI: PresetUi = {
  icon: MessageSquare,
  placeholder: "输入消息…",
  emptyTitle: "AI 助手",
  emptyDescription: "把想处理的事情告诉 AI。",
  examples: [],
};

export function isKnownPresetId(id: string): id is AiChatPresetId {
  return (AI_CHAT_PRESET_IDS as readonly string[]).includes(id);
}

export function normalizePresetId(id: string | null | undefined): AiChatPresetId {
  return id && isKnownPresetId(id) ? id : DEFAULT_PRESET_ID;
}

/** 未知 id 用通用文案，不要误用「记为任务」的 placeholder 误导用户。 */
export function presetUi(id: string): PresetUi {
  return isKnownPresetId(id) ? PRESET_UI[id] : GENERIC_UI;
}

const ICON_BY_NAME: Record<string, LucideIcon> = {
  "list-plus": ListPlus,
  inbox: Inbox,
  "calendar-days": CalendarDays,
  "message-square": MessageSquare,
  sparkles: Sparkles,
};

/** 服务端返回 icon 字段名 → lucide 组件；认不出来时按预设 id 兜底。 */
export function presetIcon(meta: Pick<AiChatPresetMeta, "id" | "icon">): LucideIcon {
  const named = ICON_BY_NAME[meta.icon];
  if (named) return named;
  return presetUi(meta.id).icon;
}

const FALLBACK_META: Record<AiChatPresetId, Omit<AiChatPresetMeta, "id" | "default">> = {
  "add-task": {
    name: "记为任务",
    description: "把通知文字或截图发来，自动提取并建成任务",
    icon: "list-plus",
  },
  "triage-inbox": {
    name: "整理收件箱",
    description: "把收件箱里的待办整理成任务与日程，并汇报结果",
    icon: "inbox",
  },
  "plan-today": {
    name: "今日安排",
    description: "只读查看今天的日程与任务，给出简短安排建议",
    icon: "calendar-days",
  },
  free: {
    name: "自由对话",
    description: "按你的要求查询或操作 Detter 内部数据",
    icon: "message-square",
  },
};

/** 配置请求失败/未完成时的兜底列表；名字与后端 PRESETS 保持一致，但不含任何 prompt。 */
export const FALLBACK_PRESETS: readonly AiChatPresetMeta[] = AI_CHAT_PRESET_IDS.map((id) => ({
  id,
  ...FALLBACK_META[id],
  default: id === DEFAULT_PRESET_ID,
}));

/** 服务端返回的 presets 为准（新增预设无需改前端即可出现在切换条里）。 */
export function presetsFromConfig(config: AiChatConfig | null): AiChatPresetMeta[] {
  if (config && config.presets.length > 0) return config.presets;
  return [...FALLBACK_PRESETS];
}
