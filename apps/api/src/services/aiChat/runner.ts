import {
  AI_CHAT_LIMITS,
  type AiChatMessageInput,
  type AiChatRequest,
  type AiChatResponse,
  type AiChatToolCall,
  type ApiScope,
} from "@detter/shared";
import type { Db } from "../../db/types";
import { ApiError } from "../../lib/errors";
import { McpRpcError, callMcpTool, type McpCallContext } from "../mcp";
import { readAiChatRuntimeConfig } from "./config";
import { buildSystemPrompt, resolvePreset, toolsForPreset, type AiChatPreset } from "./prompt";
import {
  buildUserContent,
  requestChatCompletion,
  type ProviderMessage,
  type ProviderToolCall,
} from "./provider";

/**
 * AI 对话的编排层：拼系统提示词 → 调厂商 → 执行 MCP 工具 → 回填工具结果 → 再调厂商。
 *
 * 关键约束：
 * - 模型能做的全部「平台内部操作」都走 `callMcpTool`（复用命令层与审计），这里不写第二套业务逻辑；
 * - 最多循环 12 轮工具调用，避免模型来回拉扯无限消耗；复杂任务比原来的 5 轮更从容；
 * - 工具失败不中断整轮对话：把错误作为 tool 消息喂回模型，让它自己修正或向用户说明；
 * - 只读预设（今日安排）同时收窄工具清单与 scope，模型不听话也写不了库。
 */

export const MAX_TOOL_ROUNDS = 12;
/** 单条工具结果回填给模型的最大字符数；超长时改为截断预览，避免上下文被一次性列表撑爆。 */
export const MAX_TOOL_RESULT_CHARS = 8_000;

export interface RunAiChatInput {
  db: Db;
  userId: string;
  scopes: ApiScope[];
  /** 审计里的操作者：浏览器会话为 ai:web，API Key 为 ai:apikey */
  actor: string;
  ip: string;
  now: number;
  request: AiChatRequest;
  timezone?: string;
  /** 测试可注入；生产走全局 fetch */
  fetchImpl?: typeof fetch;
  maxToolRounds?: number;
}

/** 请求体 JSON 的 UTF-8 字节数（中文按 3 字节计，不能只看字符串长度）。 */
export function measureAiChatRequestBytes(payload: unknown): number {
  let text: string;
  try {
    text = JSON.stringify(payload) ?? "";
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  return new TextEncoder().encode(text).length;
}

/**
 * 全局限流是 1MB，这里再留 100KB 余量；
 * 不通过时返回 413，让前端明确知道是「图片/文字太大」，而不是笼统的 400。
 */
export function assertAiChatRequestSize(payload: unknown): void {
  const bytes = measureAiChatRequestBytes(payload);
  if (bytes > AI_CHAT_LIMITS.maxRequestBytes) {
    throw new ApiError(
      "payload_too_large",
      `AI 对话请求体过大（约 ${Math.round(bytes / 1024)}KB），请减少图片数量或缩短文字后重试。`,
      { limitBytes: AI_CHAT_LIMITS.maxRequestBytes, actualBytes: bytes },
    );
  }
}

function toProviderMessage(message: AiChatMessageInput): ProviderMessage {
  if (message.role === "assistant") {
    return { role: "assistant", content: message.content };
  }
  return { role: "user", content: buildUserContent(message.content, message.images) };
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function truncate(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 任务（或任何带 title/seq 的实体）的可读标签：T-1 交高数作业。 */
function taskLabel(value: unknown): string | null {
  const task = recordOf(value);
  if (!task || typeof task.title !== "string" || task.title.trim().length === 0) return null;
  const seq = Number(task.seq ?? 0);
  const label = seq > 0 ? `T-${seq} ${task.title}` : task.title;
  // event 不显示在四象限，摘要里明确标出来，避免用户以为任务没创建成功
  return task.kind === "event" ? `${label}（日程）` : label;
}

function countItems(record: Record<string, unknown>, key = "items"): number {
  const value = record[key];
  return Array.isArray(value) ? value.length : 0;
}

/**
 * 给 UI 的工具调用摘要（「已调用 create_task → T-12 交高数作业」）。
 * 只挑对用户有意义的字段，不把整份 payload 塞进气泡。
 */
export function previewToolResult(name: string, data: unknown): string {
  const record = recordOf(data);
  if (!record) {
    if (Array.isArray(data)) return `返回 ${data.length} 条`;
    if (typeof data === "string") return truncate(data);
    return truncate(JSON.stringify(data ?? null) ?? "");
  }

  switch (name) {
    case "create_task":
    case "update_task":
    case "complete_task":
    case "get_task": {
      const label = taskLabel(record);
      if (label) return truncate(label, 160);
      break;
    }
    case "delete_task":
      return "已删除任务";
    case "list_tasks": {
      const first = Array.isArray(record.items) ? taskLabel(record.items[0]) : null;
      const count = countItems(record);
      return first
        ? `返回 ${count} 条任务（首条：${truncate(first, 60)}）`
        : `返回 ${count} 条任务`;
    }
    case "get_agenda": {
      const count = countItems(record);
      const date = typeof record.date === "string" ? `${record.date} ` : "";
      return `${date}共 ${count} 项日程`;
    }
    case "triage_inbox": {
      const label = taskLabel(record.task);
      if (label) return truncate(`已分诊为 ${label}`, 160);
      break;
    }
    case "capture":
      return "已放入收件箱";
    case "list_inbox":
      return `返回 ${countItems(record)} 条收件箱记录`;
    case "add_assessment":
    case "add_assignment": {
      const label = taskLabel(record.task);
      const course = recordOf(record.course);
      const courseName = course && typeof course.name === "string" ? course.name : "";
      if (label) return truncate(courseName ? `${label}（${courseName}）` : label, 160);
      break;
    }
    case "list_courses": {
      const weekNo = record.weekNo;
      const suffix = typeof weekNo === "number" ? `，本周第 ${weekNo} 周` : "";
      return `返回 ${countItems(record)} 门课程${suffix}`;
    }
    case "get_course_plan": {
      const course = recordOf(record.course);
      const courseName = course && typeof course.name === "string" ? course.name : "";
      return courseName ? truncate(`${courseName} 的考核计划`, 160) : "已读取课程计划";
    }
    case "search": {
      const counts = recordOf(record.counts);
      if (counts) {
        return `任务 ${Number(counts.tasks ?? 0)} / 目标 ${Number(counts.goals ?? 0)} / 收件箱 ${Number(counts.inbox ?? 0)}`;
      }
      break;
    }
    case "get_okr":
      return `返回 ${countItems(record, "objectives")} 个目标`;
    case "get_context_pack":
      return "已生成上下文包";
    case "list_goals":
      return `返回 ${countItems(record)} 个目标`;
    case "set_key_result":
      return "已更新关键结果";
    case "log_kpi":
      return "已记录 KPI";
    case "set_semester_start": {
      const start = record.semesterStart;
      if (typeof start === "string") return `学期起点 ${start}`;
      break;
    }
    default:
      break;
  }

  if (Array.isArray(record.items)) return `返回 ${record.items.length} 条`;
  return truncate(JSON.stringify(data) ?? "");
}

/** 喂回模型的工具结果：正常时是完整 JSON，过长时退化成截断预览。 */
function toolMessageContent(data: unknown): string {
  const full = JSON.stringify({ ok: true, data });
  if (typeof full === "string" && full.length <= MAX_TOOL_RESULT_CHARS) return full;
  const preview = (() => {
    try {
      return JSON.stringify(data) ?? "";
    } catch {
      return "";
    }
  })();
  return JSON.stringify({
    ok: true,
    truncated: true,
    dataPreview: preview.slice(0, MAX_TOOL_RESULT_CHARS),
  });
}

interface ExecutedToolCall {
  name: string;
  args: unknown;
  ok: boolean;
  preview: string;
  messageContent: string;
}

async function executeToolCall(
  ctx: McpCallContext,
  allowedNames: ReadonlySet<string>,
  preset: AiChatPreset,
  call: ProviderToolCall,
): Promise<ExecutedToolCall> {
  const name = call.function.name;

  let args: unknown;
  try {
    const raw = call.function.arguments.trim();
    args = raw.length === 0 ? {} : (JSON.parse(raw) as unknown);
  } catch {
    const error = "工具参数不是合法 JSON，请重新调用并传合法 JSON 对象";
    return {
      name,
      args: null,
      ok: false,
      preview: error,
      messageContent: JSON.stringify({ ok: false, error }),
    };
  }

  if (!allowedNames.has(name)) {
    const error = preset.readOnly
      ? `「${preset.name}」是只读预设，不能调用写入工具 ${name}`
      : `未知工具：${name}`;
    return {
      name,
      args,
      ok: false,
      preview: error,
      messageContent: JSON.stringify({ ok: false, error }),
    };
  }

  try {
    const data = await callMcpTool(ctx, name, args);
    return {
      name,
      args,
      ok: true,
      preview: previewToolResult(name, data),
      messageContent: toolMessageContent(data),
    };
  } catch (error) {
    // 不把堆栈或 SQL 喂给模型；只给人类可读的一句话，让它能据此修正参数
    const rawMessage =
      error instanceof McpRpcError
        ? error.message
        : error instanceof ApiError
          ? error.message
          : "工具执行失败";
    const message = rawMessage.replace(/^该 API Key /, "当前凭据 ");
    return {
      name,
      args,
      ok: false,
      preview: message,
      messageContent: JSON.stringify({ ok: false, error: message }),
    };
  }
}

function toolLimitMessage(toolCalls: readonly AiChatToolCall[], maxRounds: number): string {
  const okCount = toolCalls.filter((call) => call.ok).length;
  return `已执行 ${okCount} 次操作，但模型在 ${maxRounds} 轮内没有给出最终回复。请查看上面的操作结果，或让我继续处理。`;
}

/**
 * 跑完一轮对话（含最多 12 轮工具循环）。
 *
 * `request.preset` 未知时回退到默认预设；`request.hint` 追加在预设指令之后。
 */
export async function runAiChat(input: RunAiChatInput): Promise<AiChatResponse> {
  const runtime = await readAiChatRuntimeConfig(input.db, input.userId);
  if (runtime.apiKey.length === 0) {
    throw new ApiError(
      "not_configured",
      "AI 对话还没有配置 API Key。请到「设置 → AI 对话」填写 DeepSeek 或 OpenAI 的密钥后再试。",
      { reason: "ai_not_configured" },
    );
  }

  const preset = resolvePreset(input.request.preset);
  const tools = toolsForPreset(preset);
  const allowedNames = new Set(tools.map((tool) => tool.name));
  const systemPrompt = buildSystemPrompt({
    preset: preset.id,
    now: input.now,
    timezone: input.timezone,
    hint: input.request.hint,
    tools,
  });

  const providerMessages: ProviderMessage[] = [
    { role: "system", content: systemPrompt },
    ...input.request.messages.map(toProviderMessage),
  ];

  const mcpCtx: McpCallContext = {
    db: input.db,
    userId: input.userId,
    // 只读预设在 scope 层再收一道：即使模型绕过工具清单硬调写工具，也会被 callMcpTool 拒绝
    scopes: preset.readOnly ? ["read"] : input.scopes,
    now: input.now,
    actor: input.actor,
    ip: input.ip,
  };

  const toolCalls: AiChatToolCall[] = [];
  const maxRounds = Math.max(1, input.maxToolRounds ?? MAX_TOOL_ROUNDS);
  let finalContent = "";

  for (let round = 0; round < maxRounds; round += 1) {
    const completion = await requestChatCompletion({
      provider: runtime.provider,
      baseUrl: runtime.baseUrl,
      model: runtime.model,
      apiKey: runtime.apiKey,
      messages: providerMessages,
      tools,
      fetchImpl: input.fetchImpl,
    });

    if (completion.toolCalls.length === 0) {
      finalContent = (completion.content ?? "").trim();
      break;
    }

    // 先把带 tool_calls 的 assistant 消息放回去，再逐条追加 tool 结果，
    // 否则厂商会报 "tool_calls must be followed by tool messages"。
    providerMessages.push({
      role: "assistant",
      content: completion.content,
      tool_calls: completion.toolCalls,
    });

    for (const call of completion.toolCalls) {
      const executed = await executeToolCall(mcpCtx, allowedNames, preset, call);
      toolCalls.push({
        name: executed.name,
        args: executed.args,
        ok: executed.ok,
        resultPreview: executed.preview,
      });
      providerMessages.push({
        role: "tool",
        tool_call_id: call.id,
        content: executed.messageContent,
      });
    }

    if (round === maxRounds - 1) {
      // 最后一轮模型还在要工具：工具已执行完，但不再多调一次模型，直接给可读收尾
      finalContent = toolLimitMessage(toolCalls, maxRounds);
    }
  }

  if (finalContent.length === 0) {
    finalContent = "（模型没有返回文本内容，请重试或换一种说法。）";
  }

  return {
    message: { role: "assistant", content: finalContent },
    toolCalls,
    model: runtime.model,
  };
}
