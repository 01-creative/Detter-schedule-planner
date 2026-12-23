import {
  ASSESSMENT_KINDS,
  ASSESSMENT_STATUSES,
  ASSIGNMENT_STATUSES,
  GOAL_KINDS,
  GOAL_STATUSES,
  INBOX_STATUSES,
  MIND_NODE_KINDS,
  OKR_PERIODS,
  PLANE_RULE_ANCHORS,
  TASK_KINDS,
  TASK_STATUSES,
  courseWeekNo,
  dayKey,
  endOfWeek,
  parseLooseDate,
  startOfWeek,
} from "@detter/shared";
import type { ApiScope, McpToolName } from "@detter/shared";
import { CommandError } from "@detter/shared";
import { ZodError } from "zod";
import type { Db } from "../db/types";
import { ApiError } from "../lib/errors";
import { uuidv7 } from "../lib/ids";
import { hasScope } from "../auth/middleware";
import {
  createEntity,
  listPayloads,
  readPayload,
  softDeleteEntity,
  updateEntity,
} from "../repo/crud";
import { createdEntity, executeCommand as runCommand, findRow } from "../commands/executor";
import {
  coursePlan,
  courseSummaries,
  createAssignment,
  ensureCourse,
  findCourseByName,
  listCourses,
  normalizeAssessmentArgs,
  resolveSemesterStart,
  setSemesterStart,
} from "./courses";
import {
  buildContextPack,
  readActiveGoals,
  resolveDayEnd,
  resolveDayStart,
  suggestGoals,
  summarizeKpis,
} from "./context";
import type { CaptureResult } from "./context";

/**
 * MCP 工具实现（JSON-RPC over HTTP，见 docs/architecture/06-AI-INTEGRATION.md §3）。
 *
 * 三条铁律：
 * 1. 所有读写都走 repo 层（createEntity / listPayloads / …），不在这里写第二套 SQL 写入逻辑；
 * 2. 每个工具声明自己需要 read 还是 write scope，`tools/call` 统一校验，调用方无法绕过；
 * 3. 写工具成功后统一写 `audit_log`（actor = apikey:<prefix>），单点记录，不分散在各 handler 里。
 *
 * 错误只返回人类可读的一句话（不含堆栈 / SQL），错误码：
 *   -32601 方法不存在、-32602 参数错误、-32000 业务错误（由 routes/mcp.ts 组装）。
 */

type JsonObject = Record<string, unknown>;

interface ToolOutcome {
  data: unknown;
  audit?: { entity: string; entityId?: string | null; extra?: JsonObject };
}

interface ToolInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
}

export interface McpToolDef {
  name: McpToolName;
  description: string;
  inputSchema: ToolInputSchema;
  /** true → 需要 write scope 并写审计；false → 只需要 read */
  write: boolean;
  run: (ctx: McpCallContext, args: JsonObject) => Promise<ToolOutcome>;
}

export interface McpCallContext {
  db: Db;
  userId: string;
  scopes: ApiScope[];
  now: number;
  /** apikey:<8 位前缀>；MCP 只接受 API Key，所以这里不会是 session */
  actor: string;
  ip: string;
}

/* -------------------------------------------------------------------------- */
/*                              参数读取 / 错误                                 */
/* -------------------------------------------------------------------------- */

/** 参数错误与业务错误在服务层抛，transport 层负责翻成 JSON-RPC error。 */
export class McpRpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "McpRpcError";
    this.code = code;
  }
}

export const JSON_RPC_ERRORS = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  SERVER: -32000,
} as const;

function invalidParams(message: string): McpRpcError {
  return new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, message);
}

function hasArg(args: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined;
}

function requireStringArg(args: JsonObject, key: string, max = 500): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidParams(`缺少参数 ${key}（非空字符串）`);
  }
  if (value.length > max) throw invalidParams(`参数 ${key} 超过 ${max} 字符`);
  return value.trim();
}

function optionalStringArg(args: JsonObject, key: string, max = 500): string | null | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (value === null) return null;
  if (typeof value !== "string") throw invalidParams(`参数 ${key} 必须是字符串`);
  if (value.length > max) throw invalidParams(`参数 ${key} 超过 ${max} 字符`);
  return value;
}

function optionalNumberArg(args: JsonObject, key: string): number | null | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidParams(`参数 ${key} 必须是数字（毫秒时间戳）`);
  }
  return Math.trunc(value);
}

/**
 * 允许小数的数字参数（学分、权重这类）。
 *
 * 不能复用 optionalNumberArg：它会对时间戳做 Math.trunc，把 3.5 学分变成 3 学分。
 */
function optionalFloatArg(args: JsonObject, key: string): number | null | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidParams(`参数 ${key} 必须是数字`);
  }
  return value;
}

function requireNumberArg(args: JsonObject, key: string): number {
  const value = args[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidParams(`缺少参数 ${key}（数字）`);
  }
  return value;
}

function optionalIntArg(
  args: JsonObject,
  key: string,
  min: number,
  max: number,
): number | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidParams(`参数 ${key} 必须是整数`);
  }
  const parsed = Math.trunc(value);
  if (parsed < min || parsed > max) throw invalidParams(`参数 ${key} 取值范围 ${min}..${max}`);
  return parsed;
}

/** 允许 null 清空的整数参数（例如导图节点的计划用时）。 */
function optionalNullableIntArg(
  args: JsonObject,
  key: string,
  min: number,
  max: number,
): number | null | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidParams(`参数 ${key} 必须是整数`);
  }
  const parsed = Math.trunc(value);
  if (parsed < min || parsed > max) throw invalidParams(`参数 ${key} 取值范围 ${min}..${max}`);
  return parsed;
}

function optionalBooleanArg(args: JsonObject, key: string): boolean | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (typeof value !== "boolean") throw invalidParams(`参数 ${key} 必须是布尔值`);
  return value;
}

function optionalStringArrayArg(args: JsonObject, key: string): string[] | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw invalidParams(`参数 ${key} 必须是字符串数组`);
  }
  return value as string[];
}

function optionalEnumArg<T extends string>(
  args: JsonObject,
  key: string,
  allowed: readonly T[],
): T | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw invalidParams(`参数 ${key} 取值必须是：${allowed.join(" / ")}`);
  }
  return value as T;
}

function optionalSideArg(args: JsonObject): 1 | -1 | null | undefined {
  if (!hasArg(args, "side")) return undefined;
  const value = args.side;
  if (value === null) return null;
  if (value !== 1 && value !== -1) {
    throw invalidParams("参数 side 只能是 -1（左）、1（右）或 null");
  }
  return value;
}

function requireRecordArg(args: JsonObject, key: string): JsonObject {
  const value = args[key];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidParams(`参数 ${key} 必须是对象`);
  }
  return value as JsonObject;
}

/** 解析四象限显示时间规则（相对日期）；null 表示清空。 */
function optionalPlaneRuleArg(
  args: JsonObject,
  key: string,
): { anchor: (typeof PLANE_RULE_ANCHORS)[number]; offsetDays: number } | null | undefined {
  if (!hasArg(args, key)) return undefined;
  const value = args[key];
  if (value === null) return null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidParams(`参数 ${key} 必须是对象或 null`);
  }
  const record = value as JsonObject;
  const anchor = record.anchor;
  if (typeof anchor !== "string" || !PLANE_RULE_ANCHORS.includes(anchor as never)) {
    throw invalidParams(`参数 ${key}.anchor 取值必须是：${PLANE_RULE_ANCHORS.join(" / ")}`);
  }
  const offsetDays = record.offsetDays;
  if (typeof offsetDays !== "number" || !Number.isFinite(offsetDays)) {
    throw invalidParams(`参数 ${key}.offsetDays 必须是整数`);
  }
  const parsed = Math.trunc(offsetDays);
  if (parsed < -3650 || parsed > 3650) {
    throw invalidParams(`参数 ${key}.offsetDays 取值范围 -3650..3650`);
  }
  return { anchor: anchor as (typeof PLANE_RULE_ANCHORS)[number], offsetDays: parsed };
}

function asRecordId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const id = (payload as JsonObject).id;
  return typeof id === "string" ? id : null;
}

/**
 * 把任意异常收敛成 JSON-RPC 错误：业务错误 -32000，参数错误 -32602，其余 -32603。
 *
 * 命令层的错误也在这里翻译一次：MCP 工具不再自己判断「该报哪个码」。
 */
export function toRpcError(error: unknown): McpRpcError {
  if (error instanceof McpRpcError) return error;
  if (error instanceof CommandError) {
    // 入参/字段级错误是「调用方参数错」；业务状态问题按服务端错误返回（与改造前一致）
    if (error.code === "validation_error" || error.code === "unknown_command") {
      return invalidParams(error.message);
    }
    return new McpRpcError(JSON_RPC_ERRORS.SERVER, error.message);
  }
  if (error instanceof ApiError) {
    if (error.code === "validation_error") return invalidParams(error.message);
    return new McpRpcError(JSON_RPC_ERRORS.SERVER, error.message);
  }
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return invalidParams(`参数不合法：${path}`);
  }
  return new McpRpcError(JSON_RPC_ERRORS.INTERNAL, "工具执行失败");
}

/* -------------------------------------------------------------------------- */
/*                                  审计                                       */
/* -------------------------------------------------------------------------- */

const AUDIT_STRING_MAX = 120;

/** 审计只留「谁在什么时候对什么做了什么」，参数做截断，避免把长文本/隐私写进日志。 */
function summarizeArgs(args: JsonObject): JsonObject {
  const summary: JsonObject = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      summary[key] =
        value.length > AUDIT_STRING_MAX ? `${value.slice(0, AUDIT_STRING_MAX)}…` : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      summary[key] = value;
    } else if (Array.isArray(value)) {
      summary[key] = value.slice(0, 10);
    } else if (typeof value === "object") {
      const text = JSON.stringify(value);
      summary[key] =
        text.length > AUDIT_STRING_MAX * 2 ? `${text.slice(0, AUDIT_STRING_MAX * 2)}…` : text;
    }
  }
  return summary;
}

async function recordAudit(
  ctx: McpCallContext,
  def: McpToolDef,
  args: JsonObject,
  outcome: ToolOutcome,
): Promise<void> {
  const audit = outcome.audit;
  const meta: JsonObject = { tool: def.name, args: summarizeArgs(args) };
  if (audit?.extra) Object.assign(meta, audit.extra);
  await ctx.db.run(
    `INSERT INTO audit_log (id, user_id, actor, action, entity, entity_id, ip, meta, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidv7(ctx.now),
      ctx.userId,
      ctx.actor,
      `mcp.${def.name}`,
      audit?.entity ?? null,
      audit?.entityId ?? null,
      ctx.ip,
      JSON.stringify(meta),
      ctx.now,
    ],
  );
}

/* -------------------------------------------------------------------------- */
/*                              工具实现：任务                                  */
/* -------------------------------------------------------------------------- */

const MAX_LIST = 200;

/**
 * MCP 工具 → 命令执行器的唯一桥梁。
 *
 * deviceId 传空串：MCP 写入的 deviceId 一直如此（REST 同理），
 * 同步协议里 deviceId 只用于 LWW 的并列判定，空串是「机器写入」的既有约定。
 */
function commandContext(ctx: McpCallContext) {
  return { db: ctx.db, userId: ctx.userId, deviceId: "", now: ctx.now };
}

async function handleListTasks(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const query: Record<string, string | undefined> = {};
  const status = optionalEnumArg(args, "status", TASK_STATUSES);
  if (status) query.status = status;
  const quadrant = optionalIntArg(args, "quadrant", 1, 4);
  if (quadrant !== undefined) query.quadrant = String(quadrant);
  const from = optionalNumberArg(args, "from");
  if (from !== undefined && from !== null) query.from = String(from);
  const to = optionalNumberArg(args, "to");
  if (to !== undefined && to !== null) query.to = String(to);
  const goalId = optionalStringArg(args, "goalId", 200);
  if (goalId) query.goalId = goalId;

  const limit = optionalIntArg(args, "limit", 1, MAX_LIST) ?? 50;
  const { items } = await listPayloads(ctx.db, "task", ctx.userId, { limit, query });
  return { data: { items, count: items.length } };
}

async function handleGetTask(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = await resolveTaskRef(ctx, requireStringArg(args, "id", 200));
  const task = await readPayload(ctx.db, "task", ctx.userId, id);
  if (!task) throw ApiError.notFound("任务不存在");
  return { data: task };
}

async function handleCreateTask(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const title = requireStringArg(args, "title", 500);
  // 参数映射（args → 命令输入）留在工具里；业务规则（象限、完成时间、软删除）在命令里。
  const input: JsonObject = { title, source: "ai" };

  const quadrant = optionalIntArg(args, "quadrant", 1, 4);
  if (quadrant !== undefined) input.quadrant = quadrant;
  for (const key of ["startAt", "endAt", "dueAt"] as const) {
    const value = optionalNumberArg(args, key);
    if (value !== undefined) input[key] = value;
  }
  const notes = optionalStringArg(args, "notes", 20_000);
  if (notes !== undefined) input.notes = notes;
  const location = optionalStringArg(args, "location", 200);
  if (location !== undefined) input.location = location;
  const goalId = optionalStringArg(args, "goalId", 200);
  if (goalId !== undefined) input.goalId = goalId;
  const tags = optionalStringArrayArg(args, "tags");
  if (tags !== undefined) input.tags = tags.slice(0, 20);
  const kind = optionalEnumArg(args, "kind", TASK_KINDS);
  if (kind) input.kind = kind;
  const estimateMin = optionalIntArg(args, "estimateMin", 0, 100_000);
  if (estimateMin !== undefined) input.estimateMin = estimateMin;
  const allDay = optionalBooleanArg(args, "allDay");
  if (allDay !== undefined) input.allDay = allDay;
  for (const key of ["planeShowFrom", "planeHideAt"] as const) {
    const value = optionalNumberArg(args, key);
    if (value !== undefined) input[key] = value;
  }
  for (const key of ["planeShowRule", "planeHideRule"] as const) {
    const value = optionalPlaneRuleArg(args, key);
    if (value !== undefined) input[key] = value;
  }

  const result = await runCommand(commandContext(ctx), "task.create", input);
  const task = findRow(result, "task")?.payload;
  if (!task) throw new Error("task.create 没有产出任务");
  return {
    data: task,
    audit: { entity: "task", entityId: asRecordId(task), extra: { title } },
  };
}

async function handleUpdateTask(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = await resolveTaskRef(ctx, requireStringArg(args, "id", 200));
  const patch: JsonObject = {};

  const title = optionalStringArg(args, "title", 500);
  if (title !== undefined && title !== null) patch.title = title;
  const notes = optionalStringArg(args, "notes", 20_000);
  if (notes !== undefined) patch.notes = notes;
  const status = optionalEnumArg(args, "status", TASK_STATUSES);
  if (status) patch.status = status;
  const quadrant = optionalIntArg(args, "quadrant", 1, 4);
  if (quadrant !== undefined) {
    patch.quadrant = quadrant;
    // 显式给象限 = 人工决定，之后不再由坐标推导
    patch.manualQuadrant = true;
  }
  for (const key of ["startAt", "endAt", "dueAt"] as const) {
    const value = optionalNumberArg(args, key);
    if (value !== undefined) patch[key] = value;
  }
  const goalId = optionalStringArg(args, "goalId", 200);
  if (goalId !== undefined) patch.goalId = goalId;
  const tags = optionalStringArrayArg(args, "tags");
  if (tags !== undefined) patch.tags = tags.slice(0, 20);
  const estimateMin = optionalIntArg(args, "estimateMin", 0, 100_000);
  if (estimateMin !== undefined) patch.estimateMin = estimateMin;
  const pinned = optionalBooleanArg(args, "pinned");
  if (pinned !== undefined) patch.pinned = pinned;
  for (const key of ["planeShowFrom", "planeHideAt"] as const) {
    const value = optionalNumberArg(args, key);
    if (value !== undefined) patch[key] = value;
  }
  for (const key of ["planeShowRule", "planeHideRule"] as const) {
    const value = optionalPlaneRuleArg(args, key);
    if (value !== undefined) patch[key] = value;
  }

  if (Object.keys(patch).length === 0) {
    throw invalidParams("update_task 至少要提供一个要修改的字段");
  }

  const result = await runCommand(commandContext(ctx), "task.update", { id, ...patch });
  const task = findRow(result, "task")?.payload;
  if (!task) throw ApiError.notFound("任务不存在");
  return { data: task, audit: { entity: "task", entityId: id } };
}

async function handleCompleteTask(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = await resolveTaskRef(ctx, requireStringArg(args, "id", 200));
  const result = await runCommand(commandContext(ctx), "task.complete", { id });
  // 已经完成时命令不写库（幂等），这里补读一次当前版本
  const task =
    findRow(result, "task")?.payload ?? (await readPayload(ctx.db, "task", ctx.userId, id));
  if (!task) throw ApiError.notFound("任务不存在");
  return { data: task, audit: { entity: "task", entityId: id } };
}

async function handleDeleteTask(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = await resolveTaskRef(ctx, requireStringArg(args, "id", 200));
  const result = await runCommand(commandContext(ctx), "task.delete", { id });
  const task = findRow(result, "task")?.payload;
  return {
    data: { id, deletedAt: task?.deletedAt ?? ctx.now },
    audit: { entity: "task", entityId: id },
  };
}

async function listAllTasks(ctx: McpCallContext): Promise<JsonObject[]> {
  const items: JsonObject[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await listPayloads(ctx.db, "task", ctx.userId, { limit: 500, cursor });
    items.push(...(result.items as JsonObject[]));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return items;
}

function hasPlaneWindowFields(task: JsonObject): boolean {
  return (
    task.planeShowFrom != null ||
    task.planeShowRule != null ||
    task.planeHideAt != null ||
    task.planeHideRule != null
  );
}

/**
 * 与页面「日程当天显示」一致：未完成、有开始时间且没有截止时间的日程点（含重复日程）
 * 且尚未配置显示时间的，设为「当天 00:00 显示、当天结束后隐藏」；已有自定义设置的跳过。
 */
async function handleApplyDayVisibility(
  ctx: McpCallContext,
  args: JsonObject,
): Promise<ToolOutcome> {
  const dryRun = optionalBooleanArg(args, "dryRun") ?? false;
  const tasks = await listAllTasks(ctx);
  const candidates = tasks.filter(
    (task) =>
      task.status !== "done" &&
      task.status !== "dropped" &&
      typeof task.startAt === "number" &&
      task.dueAt == null &&
      !hasPlaneWindowFields(task),
  );
  if (dryRun) {
    return {
      data: {
        dryRun: true,
        updated: 0,
        count: candidates.length,
        tasks: candidates.map((task) => ({
          id: String(task.id ?? ""),
          seq: Number(task.seq ?? 0),
          title: String(task.title ?? ""),
        })),
      },
    };
  }
  const updated: Array<{ id: string; seq: number; title: string }> = [];
  for (const task of candidates) {
    const id = typeof task.id === "string" ? task.id : "";
    if (!id) continue;
    await runCommand(commandContext(ctx), "task.update", {
      id,
      planeShowFrom: null,
      planeShowRule: { anchor: "occurrence", offsetDays: 0 },
      planeHideAt: null,
      planeHideRule: { anchor: "occurrence", offsetDays: 0 },
    });
    updated.push({
      id,
      seq: Number(task.seq ?? 0),
      title: String(task.title ?? ""),
    });
  }
  return {
    data: { dryRun: false, updated: updated.length, count: updated.length, tasks: updated },
    audit: { entity: "task", entityId: null, extra: { updated: updated.length } },
  };
}

/* -------------------------------------------------------------------------- */
/*                              工具实现：目标                                  */
/* -------------------------------------------------------------------------- */

async function handleListGoals(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const query: Record<string, string | undefined> = {};
  const status = optionalEnumArg(args, "status", GOAL_STATUSES);
  if (status) query.status = status;
  const kind = optionalEnumArg(args, "kind", GOAL_KINDS);
  if (kind) query.kind = kind;

  const { items } = await listPayloads(ctx.db, "goal", ctx.userId, { limit: 100, query });
  return { data: { items, count: items.length } };
}

async function handleCreateGoal(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const title = requireStringArg(args, "title", 200);
  const input: JsonObject = { title, deviceId: "" };
  const kind = optionalEnumArg(args, "kind", GOAL_KINDS);
  if (kind) input.kind = kind;
  const horizon = optionalEnumArg(args, "horizon", [
    "none",
    "week",
    "month",
    "quarter",
    "year",
  ] as const);
  if (horizon) input.horizon = horizon;
  const rrule = optionalStringArg(args, "rrule", 500);
  if (rrule !== undefined) input.rrule = rrule;
  const description = optionalStringArg(args, "description", 2000);
  if (description !== undefined) input.description = description;

  const goal = await createEntity(ctx.db, "goal", ctx.userId, {
    input,
    deviceId: "",
    now: ctx.now,
  });
  return { data: goal, audit: { entity: "goal", entityId: asRecordId(goal), extra: { title } } };
}

async function handleUpdateGoal(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  const patch: JsonObject = {};

  const title = optionalStringArg(args, "title", 200);
  if (title !== undefined && title !== null) patch.title = title;
  const description = optionalStringArg(args, "description", 2000);
  if (description !== undefined) patch.description = description;
  const status = optionalEnumArg(args, "status", GOAL_STATUSES);
  if (status) patch.status = status;
  const horizon = optionalEnumArg(args, "horizon", [
    "none",
    "week",
    "month",
    "quarter",
    "year",
  ] as const);
  if (horizon) patch.horizon = horizon;
  const rrule = optionalStringArg(args, "rrule", 500);
  if (rrule !== undefined) patch.rrule = rrule;

  if (hasArg(args, "milestones")) {
    const raw = args.milestones;
    if (!Array.isArray(raw)) throw invalidParams("参数 milestones 必须是数组");
    patch.milestones = raw.map((item, index) => {
      if (typeof item !== "object" || item === null) {
        throw invalidParams(`milestones[${index}] 必须是对象`);
      }
      const record = item as JsonObject;
      const milestoneTitle = optionalStringArg(record, "title", 200);
      if (!milestoneTitle) throw invalidParams(`milestones[${index}].title 不能为空`);
      return {
        id: typeof record.id === "string" ? record.id : uuidv7(ctx.now),
        title: milestoneTitle,
        done: optionalBooleanArg(record, "done") ?? false,
      };
    });
  }

  if (Object.keys(patch).length === 0) {
    throw invalidParams("update_goal 至少要提供一个要修改的字段");
  }

  const goal = await updateEntity(ctx.db, "goal", ctx.userId, id, patch, ctx.now);
  if (!goal) throw ApiError.notFound("目标不存在");
  return { data: goal, audit: { entity: "goal", entityId: id } };
}

/* -------------------------------------------------------------------------- */
/*                          工具实现：捕获 / 收件箱                              */
/* -------------------------------------------------------------------------- */

async function handleCapture(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const text = requireStringArg(args, "text", 4000);
  // 捕获走 capture.add 命令（与网页 /capture 同一条实现），这里只负责补「可能关联的目标」建议
  const result = await runCommand(commandContext(ctx), "capture.add", { text, source: "ai" });
  const inbox = findRow(result, "inbox")?.payload;
  if (!inbox) throw new Error("capture.add 没有产出收件箱条目");

  const goals = await readActiveGoals(ctx.db, ctx.userId);
  const draft = (inbox.parsed ?? {}) as CaptureResult["draft"];
  const suggestions = suggestGoals(draft, goals);

  return {
    data: { inboxId: String(inbox.id), draft, suggestions },
    audit: {
      entity: "inbox",
      entityId: String(inbox.id),
      extra: { suggestions: suggestions.length },
    },
  };
}

async function handleListInbox(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const status = optionalEnumArg(args, "status", INBOX_STATUSES) ?? "pending";
  const { items } = await listPayloads(ctx.db, "inbox", ctx.userId, {
    limit: 100,
    query: { status },
  });
  return { data: { items, count: items.length } };
}

async function handleTriageInbox(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  const patch = hasArg(args, "patch") ? requireRecordArg(args, "patch") : {};

  // 只做参数映射：默认值（标题回落到原文、象限回落到解析结果…）全在命令里，
  // 与网页的分诊面板共用同一份规则。
  const triagePatch: JsonObject = {};
  const title = optionalStringArg(patch, "title", 500);
  if (title !== undefined) triagePatch.title = title;
  const notes = optionalStringArg(patch, "notes", 20_000);
  if (notes !== undefined) triagePatch.notes = notes;
  const quadrant = optionalIntArg(patch, "quadrant", 1, 4);
  if (quadrant !== undefined) triagePatch.quadrant = quadrant;
  for (const key of ["startAt", "endAt", "dueAt"] as const) {
    const value = optionalNumberArg(patch, key);
    if (value !== undefined) triagePatch[key] = value;
  }
  const allDay = optionalBooleanArg(patch, "allDay");
  if (allDay !== undefined) triagePatch.allDay = allDay;
  const tags = optionalStringArrayArg(patch, "tags");
  if (tags !== undefined) triagePatch.tags = tags;
  const goalId = optionalStringArg(patch, "goalId", 200);
  if (goalId !== undefined) triagePatch.goalId = goalId;
  const location = optionalStringArg(patch, "location", 200);
  if (location !== undefined) triagePatch.location = location;

  const result = await runCommand(commandContext(ctx), "inbox.triage", {
    id,
    patch: triagePatch,
  });
  const task = findRow(result, "task")?.payload;
  if (!task) throw new Error("inbox.triage 没有产出任务");

  return {
    data: { inboxId: id, task },
    audit: { entity: "inbox", entityId: id, extra: { taskId: asRecordId(task) } },
  };
}

/* -------------------------------------------------------------------------- */
/*                           工具实现：OKR / KPI                               */
/* -------------------------------------------------------------------------- */

async function handleGetOkr(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const query: Record<string, string | undefined> = { status: "active" };
  const period = optionalEnumArg(args, "period", OKR_PERIODS);
  if (period) query.period = period;
  const periodStart = optionalStringArg(args, "periodStart", 40);
  if (periodStart) query.periodStart = periodStart;

  const { items } = await listPayloads(ctx.db, "okr", ctx.userId, { limit: 20, query });
  const ids = items.map((item) => String(item.id));
  const krRows = ids.length
    ? await ctx.db.all<{ payload: string }>(
        `SELECT payload FROM key_results
          WHERE user_id = ? AND deleted_at IS NULL AND okr_id IN (${ids.map(() => "?").join(", ")})
          ORDER BY json_extract(payload, '$.sortIndex') ASC, updated_at ASC`,
        [ctx.userId, ...ids],
      )
    : [];
  const krsByOkr = new Map<string, JsonObject[]>();
  for (const row of krRows) {
    const kr = JSON.parse(row.payload) as JsonObject;
    const okrId = String(kr.okrId ?? "");
    const list = krsByOkr.get(okrId) ?? [];
    list.push(kr);
    krsByOkr.set(okrId, list);
  }

  const objectives = items.map((okr) => ({
    ...okr,
    // 文档里 OKR 的自然语言名字段叫 objective；实体 schema 用 title，这里两者都给
    objective: typeof okr.title === "string" ? okr.title : "",
    krs: krsByOkr.get(String(okr.id)) ?? [],
  }));
  return { data: { objectives, count: objectives.length } };
}

async function handleSetKeyResult(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const krId = requireStringArg(args, "krId", 200);
  const currentValue = requireNumberArg(args, "currentValue");
  const current = await readPayload(ctx.db, "kr", ctx.userId, krId);
  if (!current) throw ApiError.notFound("关键结果不存在");

  const kr = await updateEntity(ctx.db, "kr", ctx.userId, krId, { currentValue }, ctx.now);
  if (!kr) throw ApiError.notFound("关键结果不存在");
  return { data: kr, audit: { entity: "kr", entityId: krId } };
}

function resolveDateKey(raw: unknown, now: number): string {
  if (typeof raw === "number" && Number.isFinite(raw)) return dayKey(Math.trunc(raw));
  if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (raw === undefined || raw === null) return dayKey(now);
  throw invalidParams("参数 date 必须是毫秒时间戳或 YYYY-MM-DD");
}

async function handleLogKpi(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const kpiId = requireStringArg(args, "kpiId", 200);
  const value = requireNumberArg(args, "value");
  const kpi = await readPayload(ctx.db, "kpi", ctx.userId, kpiId);
  if (!kpi) throw ApiError.notFound("KPI 不存在");

  const date = resolveDateKey(args.date, ctx.now);
  const note = optionalStringArg(args, "note", 500) ?? "";
  const entry = await createEntity(ctx.db, "kpiEntry", ctx.userId, {
    input: { kpiId, date, value, note, source: "manual", deviceId: "" },
    deviceId: "",
    now: ctx.now,
  });
  return {
    data: { entry, kpi: { id: kpiId, name: kpi.name ?? "" } },
    audit: { entity: "kpiEntry", entityId: asRecordId(entry), extra: { kpiId, date } },
  };
}

async function handleGetKpiSummary(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const fromRaw = optionalNumberArg(args, "from");
  const toRaw = optionalNumberArg(args, "to");
  const start = fromRaw ?? startOfWeek(ctx.now);
  const end = toRaw ?? endOfWeek(ctx.now);
  if (start > end) throw invalidParams("参数 from 必须早于 to");

  const items = await summarizeKpis(ctx.db, ctx.userId, { start, end });
  return {
    data: {
      from: start,
      to: end,
      periodLabel: `${dayKey(start)} ~ ${dayKey(end)}`,
      items,
      count: items.length,
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                          工具实现：日程 / 上下文                              */
/* -------------------------------------------------------------------------- */

function resolveAgendaDay(raw: unknown, now: number): number {
  if (raw === undefined || raw === null) return resolveDayStart(now, now);
  if (typeof raw === "number" && Number.isFinite(raw)) return resolveDayStart(raw, now);
  if (typeof raw === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return resolveDayStart(raw, now);
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return resolveDayStart(parsed, now);
  }
  throw invalidParams("参数 date 必须是毫秒时间戳或 YYYY-MM-DD");
}

async function handleGetAgenda(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const dayStart = resolveAgendaDay(args.date, ctx.now);
  const dayEnd = resolveDayEnd(dayStart);
  const { items } = await listPayloads(ctx.db, "task", ctx.userId, {
    limit: MAX_LIST,
    query: { from: String(dayStart), to: String(dayEnd) },
  });
  const tasks = items
    .filter((task) => task.status !== "dropped")
    .sort((left, right) => {
      const a = Number(left.startAt ?? left.dueAt ?? 0);
      const b = Number(right.startAt ?? right.dueAt ?? 0);
      return a - b;
    });
  return { data: { date: dayKey(dayStart), items: tasks, count: tasks.length } };
}

async function handleGetContextPack(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const range =
    optionalEnumArg(args, "range", ["today", "week", "month", "quarter"] as const) ?? "week";
  const pack = await buildContextPack(ctx.db, ctx.userId, { range, now: ctx.now });
  return { data: pack };
}

/* -------------------------------------------------------------------------- */
/*                              工具实现：搜索                                  */
/* -------------------------------------------------------------------------- */

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (match) => `\\${match}`);
}

async function handleSearch(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const q = requireStringArg(args, "q", 200);
  const limit = optionalIntArg(args, "limit", 1, 50) ?? 20;
  const pattern = `%${escapeLike(q)}%`;
  // 标签也是用户会搜的东西：「#数学」和「数学」都应命中同一个标签
  const tagNeedle = q.trim().replace(/^#+/, "");
  const tagPattern = `%${escapeLike(tagNeedle.length > 0 ? tagNeedle : q)}%`;

  const taskRows = await ctx.db.all<{ payload: string }>(
    `SELECT payload FROM tasks
      WHERE user_id = ? AND deleted_at IS NULL
        AND (json_extract(payload, '$.title') LIKE ? ESCAPE '\\'
          OR json_extract(payload, '$.notes') LIKE ? ESCAPE '\\'
          OR json_extract(payload, '$.tags') LIKE ? ESCAPE '\\')
      ORDER BY updated_at DESC LIMIT ?`,
    [ctx.userId, pattern, pattern, tagPattern, limit],
  );
  const goalRows = await ctx.db.all<{ payload: string }>(
    `SELECT payload FROM goals
      WHERE user_id = ? AND deleted_at IS NULL AND json_extract(payload, '$.title') LIKE ? ESCAPE '\\'
      ORDER BY updated_at DESC LIMIT ?`,
    [ctx.userId, pattern, limit],
  );
  const inboxRows = await ctx.db.all<{ payload: string }>(
    `SELECT payload FROM inbox_items
      WHERE user_id = ? AND deleted_at IS NULL AND json_extract(payload, '$.rawText') LIKE ? ESCAPE '\\'
      ORDER BY captured_at DESC LIMIT ?`,
    [ctx.userId, pattern, limit],
  );
  const mindMapRows = await ctx.db.all<{ payload: string }>(
    `SELECT payload FROM mind_maps
      WHERE user_id = ? AND deleted_at IS NULL AND json_extract(payload, '$.title') LIKE ? ESCAPE '\\'
      ORDER BY updated_at DESC LIMIT ?`,
    [ctx.userId, pattern, limit],
  );
  const mindNodeRows = await ctx.db.all<{ payload: string }>(
    `SELECT payload FROM mind_nodes
      WHERE user_id = ? AND deleted_at IS NULL
        AND (json_extract(payload, '$.text') LIKE ? ESCAPE '\\'
          OR json_extract(payload, '$.notes') LIKE ? ESCAPE '\\')
      ORDER BY updated_at DESC LIMIT ?`,
    [ctx.userId, pattern, pattern, limit],
  );

  const parse = (rows: Array<{ payload: string }>): unknown[] =>
    rows.map((row) => JSON.parse(row.payload) as unknown);
  const tasks = parse(taskRows);
  const goals = parse(goalRows);
  const inbox = parse(inboxRows);
  const mindMaps = parse(mindMapRows);
  const mindNodes = parse(mindNodeRows);

  return {
    data: {
      query: q,
      tasks,
      goals,
      inbox,
      mindMaps,
      mindNodes,
      counts: {
        tasks: tasks.length,
        goals: goals.length,
        inbox: inbox.length,
        mindMaps: mindMaps.length,
        mindNodes: mindNodes.length,
      },
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                              工具实现：课程                                  */
/* -------------------------------------------------------------------------- */

function courseServiceContext(ctx: McpCallContext) {
  return { db: ctx.db, userId: ctx.userId, now: ctx.now };
}

function toDayKeyOrThrow(raw: string, field: string): string {
  const parsed = parseLooseDate(raw);
  if (parsed === null) throw invalidParams(`参数 ${field} 必须是 YYYY-MM-DD 或可解析的日期`);
  return dayKey(parsed);
}

/** 读课程引用参数：`courseId` 优先，其次 `course` / `courseName`。 */
function courseRefArgs(args: JsonObject): { courseId?: string; courseName?: string } {
  const courseId = optionalStringArg(args, "courseId", 200) ?? undefined;
  const courseName =
    optionalStringArg(args, "course", 200) ??
    optionalStringArg(args, "courseName", 200) ??
    undefined;
  if (!courseId && !courseName) throw invalidParams("需要提供 courseId 或课程名（course）");
  return { courseId, courseName };
}

/** 更新类工具只认已存在的课程：找不到就报 not_found，不静默新建。 */
async function resolveExistingCourse(
  ctx: McpCallContext,
  args: JsonObject,
): Promise<{ id: string; name: string }> {
  const courseId =
    optionalStringArg(args, "courseId", 200) ?? optionalStringArg(args, "id", 200) ?? undefined;
  const courseName =
    optionalStringArg(args, "course", 200) ??
    optionalStringArg(args, "courseName", 200) ??
    undefined;
  if (!courseId && !courseName) throw invalidParams("需要提供 courseId 或课程名（course）");
  if (courseId) {
    const payload = await readPayload(ctx.db, "course", ctx.userId, courseId);
    if (!payload) throw ApiError.notFound("课程不存在");
    return { id: String(payload.id), name: typeof payload.name === "string" ? payload.name : "" };
  }
  const courses = await listCourses(courseServiceContext(ctx), { includeArchived: true });
  const found = findCourseByName(courses, courseName ?? "");
  if (!found) throw ApiError.notFound(`没有找到课程「${courseName}」`);
  return { id: found.id, name: found.name };
}

async function handleListCourses(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const includeArchived = optionalBooleanArg(args, "includeArchived") ?? false;
  const summaries = await courseSummaries(courseServiceContext(ctx), { includeArchived });
  const weekNo = summaries.find((item) => item.weekNo !== null)?.weekNo ?? null;
  return {
    data: {
      items: summaries,
      count: summaries.length,
      /** 所有课程共用同一个学期起点时，这里就是本周周次 */
      weekNo,
      missingHomework: summaries.filter((item) => item.homeworkMissing).length,
    },
  };
}

async function handleCreateCourse(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const name = requireStringArg(args, "name", 200);
  const input: JsonObject = { name, deviceId: "" };

  const code = optionalStringArg(args, "code", 40);
  if (code !== undefined) input.code = code;
  const teacher = optionalStringArg(args, "teacher", 200);
  if (teacher !== undefined) input.teacher = teacher;
  const note = optionalStringArg(args, "note", 4000);
  if (note !== undefined) input.note = note;
  const color = optionalStringArg(args, "color", 40);
  if (color !== undefined) input.color = color;
  const goalId = optionalStringArg(args, "goalId", 200);
  if (goalId !== undefined) input.goalId = goalId;

  const credits = optionalFloatArg(args, "credits");
  if (credits !== undefined) input.credits = credits;
  const weeklyHomework = optionalBooleanArg(args, "weeklyHomework");
  if (weeklyHomework !== undefined) input.weeklyHomework = weeklyHomework;
  const semesterStart = optionalStringArg(args, "semesterStart", 40);
  if (semesterStart !== undefined && semesterStart !== null) {
    input.semesterStart = toDayKeyOrThrow(semesterStart, "semesterStart");
  }

  const course = await createEntity(ctx.db, "course", ctx.userId, {
    input,
    deviceId: "",
    now: ctx.now,
  });
  return {
    data: course,
    audit: { entity: "course", entityId: asRecordId(course), extra: { name } },
  };
}

async function handleUpdateCourse(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const target = await resolveExistingCourse(ctx, args);
  const patch: JsonObject = {};

  const name = optionalStringArg(args, "name", 200);
  if (name !== undefined && name !== null) patch.name = name;
  const code = optionalStringArg(args, "code", 40);
  if (code !== undefined) patch.code = code;
  const teacher = optionalStringArg(args, "teacher", 200);
  if (teacher !== undefined) patch.teacher = teacher;
  const note = optionalStringArg(args, "note", 4000);
  if (note !== undefined) patch.note = note;
  const color = optionalStringArg(args, "color", 40);
  if (color !== undefined) patch.color = color;
  const goalId = optionalStringArg(args, "goalId", 200);
  if (goalId !== undefined) patch.goalId = goalId;

  const credits = optionalFloatArg(args, "credits");
  if (credits !== undefined) patch.credits = credits;
  const weeklyHomework = optionalBooleanArg(args, "weeklyHomework");
  if (weeklyHomework !== undefined) patch.weeklyHomework = weeklyHomework;
  const archived = optionalBooleanArg(args, "archived");
  if (archived !== undefined) patch.archived = archived;
  const semesterStart = optionalStringArg(args, "semesterStart", 40);
  if (semesterStart !== undefined) {
    patch.semesterStart =
      semesterStart === null ? null : toDayKeyOrThrow(semesterStart, "semesterStart");
  }

  if (Object.keys(patch).length === 0) {
    throw invalidParams("update_course 至少要提供一个要修改的字段");
  }

  const course = await updateEntity(ctx.db, "course", ctx.userId, target.id, patch, ctx.now);
  if (!course) throw ApiError.notFound("课程不存在");
  return { data: course, audit: { entity: "course", entityId: target.id } };
}

async function handleAddAssessment(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const title = requireStringArg(args, "title", 200);
  const { courseId, courseName } = courseRefArgs(args);
  // AI 的宽松格式（"30%" / "2026-12-01"）在工具边界解析；命令只接受归一化后的值
  const { weight, dueAt } = normalizeAssessmentArgs({ weight: args.weight, date: args.date });
  const kind = optionalEnumArg(args, "kind", ASSESSMENT_KINDS);
  const status = optionalEnumArg(args, "status", ASSESSMENT_STATUSES);
  const note = optionalStringArg(args, "note", 4000) ?? "";

  const result = await runCommand(commandContext(ctx), "course.addAssessment", {
    courseId,
    courseName,
    title,
    dueAt: dueAt ?? null,
    note,
    taskSource: "ai",
    // 自动建课时不开「每周有作业」：避免全站横幅喊「N 门课还没记作业」
    courseDefaults: { weeklyHomework: false },
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
    ...(weight === undefined ? {} : { weight }),
  });

  const assessment = findRow(result, "assessment")?.payload;
  const task = findRow(result, "task")?.payload;
  if (!assessment || !task) throw new Error("course.addAssessment 产出不完整");

  // 课程可能是复用的（plan 里没有 course.create），此时课程 id 以考核项上的 courseId 为准
  const courseIdFinal = String(assessment.courseId);
  const created = createdEntity(result, "course") !== null;
  const courseRow =
    findRow(result, "course")?.payload ??
    (await readPayload(ctx.db, "course", ctx.userId, courseIdFinal));

  return {
    data: {
      course: {
        id: courseIdFinal,
        name: String(courseRow?.name ?? ""),
        // 课程是这条命令顺带建的（plan 里有 course.create）才算 created
        created,
      },
      assessment,
      task: { id: task.id, title: task.title, dueAt: task.dueAt, startAt: task.startAt },
      /** 课程当前的权重合计，AI 可以据此提醒用户「已经 110% 了」 */
      weight: (await coursePlan(courseServiceContext(ctx), courseIdFinal)).weight,
    },
    audit: {
      entity: "assessment",
      entityId: String(assessment.id),
      extra: { courseId: courseIdFinal, title, weight: assessment.weight },
    },
  };
}

async function handleAddAssignment(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const title = requireStringArg(args, "title", 200);
  const { courseId, courseName } = courseRefArgs(args);

  // 通过「加作业」自动建出来的课程，本身就是有每周作业的课
  const ensured = await ensureCourse(courseServiceContext(ctx), {
    courseId,
    courseName,
    weeklyHomework: true,
  });

  const dateRaw = args.date;
  const dueAt =
    dateRaw === undefined || dateRaw === null
      ? null
      : (() => {
          const parsed = parseLooseDate(dateRaw, { endOfDay: true });
          if (parsed === null) throw invalidParams(`参数 date 无法解析：${String(dateRaw)}`);
          return parsed;
        })();

  const semesterStart = await resolveSemesterStart(courseServiceContext(ctx), ensured.course);
  let weekNo = optionalIntArg(args, "weekNo", 1, 60);
  if (weekNo === undefined && dueAt !== null) {
    const derived = courseWeekNo(semesterStart, dueAt);
    if (derived !== null) weekNo = derived;
  }
  if (weekNo === undefined) {
    const current = courseWeekNo(semesterStart, ctx.now);
    if (current === null)
      throw invalidParams("无法判断第几周：请提供 weekNo，或先用 set_semester_start 设置学期起点");
    weekNo = current;
  }

  const status = optionalEnumArg(args, "status", ASSIGNMENT_STATUSES);
  const note = optionalStringArg(args, "note", 4000) ?? "";

  const { assignment, task } = await createAssignment(
    courseServiceContext(ctx),
    ensured.course,
    { title, weekNo, dueAt, status, note },
    { source: "ai" },
  );

  return {
    data: {
      course: { id: ensured.course.id, name: ensured.course.name, created: ensured.created },
      assignment,
      task: { id: task.id, title: task.title, dueAt: task.dueAt },
    },
    audit: {
      entity: "assignment",
      entityId: assignment.id,
      extra: { courseId: ensured.course.id, title, weekNo },
    },
  };
}

async function handleGetCoursePlan(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const target = await resolveExistingCourse(ctx, args);
  const plan = await coursePlan(courseServiceContext(ctx), target.id);
  return { data: plan };
}

async function handleSetSemesterStart(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const raw = requireStringArg(args, "date", 40);
  const hasCourse =
    hasArg(args, "courseId") || hasArg(args, "course") || hasArg(args, "courseName");
  const course = hasCourse ? await resolveExistingCourse(ctx, args) : null;
  const result = await setSemesterStart(courseServiceContext(ctx), raw, course ?? undefined);
  return {
    data: { ...result, course: course ? { id: course.id, name: course.name } : null },
    audit: {
      entity: "course",
      entityId: course?.id ?? null,
      extra: { date: result.semesterStart },
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                              工具实现：思维导图                              */
/* -------------------------------------------------------------------------- */

async function listAllMindNodes(ctx: McpCallContext, mapId?: string): Promise<JsonObject[]> {
  const items: JsonObject[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await listPayloads(ctx.db, "mindNode", ctx.userId, {
      limit: 500,
      cursor,
      ...(mapId ? { query: { mapId } } : {}),
    });
    items.push(...(result.items as JsonObject[]));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return items;
}

async function readMindMapOrThrow(ctx: McpCallContext, id: string): Promise<JsonObject> {
  const map = await readPayload(ctx.db, "mindMap", ctx.userId, id);
  if (!map) throw ApiError.notFound("思维导图不存在");
  return map as JsonObject;
}

async function readMindNodeOrThrow(ctx: McpCallContext, id: string): Promise<JsonObject> {
  const node = await readPayload(ctx.db, "mindNode", ctx.userId, id);
  if (!node) throw ApiError.notFound("导图节点不存在");
  return node as JsonObject;
}

async function readGoalOrThrow(ctx: McpCallContext, id: string): Promise<JsonObject> {
  const goal = await readPayload(ctx.db, "goal", ctx.userId, id);
  if (!goal) throw ApiError.notFound("目标不存在");
  return goal as JsonObject;
}

async function validateMindNodeRef(
  ctx: McpCallContext,
  kind: string,
  refId: string | null,
): Promise<void> {
  if (!refId || !["goal", "task", "kr"].includes(kind)) return;
  const entity: "goal" | "task" | "kr" = kind === "goal" ? "goal" : kind === "task" ? "task" : "kr";
  const found = await readPayload(ctx.db, entity, ctx.userId, refId);
  if (!found) {
    throw ApiError.notFound(
      kind === "goal"
        ? "关联目标不存在"
        : kind === "task"
          ? "关联任务不存在"
          : "关联关键结果不存在",
    );
  }
}

function mindNodeView(
  node: JsonObject,
  depth: number,
  childCount: number,
  includePositions: boolean,
): JsonObject {
  const view: JsonObject = {
    id: node.id,
    parentId: node.parentId ?? null,
    depth,
    text: node.text ?? "",
    kind: node.kind ?? "idea",
    refId: node.refId ?? null,
    notes: node.notes ?? "",
    estimateMin: node.estimateMin ?? null,
    color: node.color ?? null,
    collapsed: Boolean(node.collapsed),
    locked: Boolean(node.locked),
    side: node.side ?? null,
    sortIndex: node.sortIndex ?? 0,
    childCount,
    updatedAt: node.updatedAt ?? null,
  };
  if (includePositions) {
    view.x = node.x ?? 0;
    view.y = node.y ?? 0;
    view.offsetX = node.offsetX ?? 0;
    view.offsetY = node.offsetY ?? 0;
    view.pinned = Boolean(node.pinned);
  }
  return view;
}

/** 按父级分组做先序遍历；遇到多根或环时也保证每个节点只出现一次。 */
function buildMindNodeViews(nodes: JsonObject[], includePositions: boolean): JsonObject[] {
  const byId = new Map<string, JsonObject>();
  for (const node of nodes) {
    if (typeof node.id === "string") byId.set(node.id, node);
  }
  const children = new Map<string | null, JsonObject[]>();
  for (const node of nodes) {
    const parent =
      typeof node.parentId === "string" && byId.has(node.parentId) ? node.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(node);
    children.set(parent, list);
  }
  const compare = (a: JsonObject, b: JsonObject): number => {
    const sort = Number(a.sortIndex ?? 0) - Number(b.sortIndex ?? 0);
    if (sort !== 0) return sort;
    const created = Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0);
    if (created !== 0) return created;
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  };
  for (const list of children.values()) list.sort(compare);

  const out: JsonObject[] = [];
  const seen = new Set<string>();
  const visit = (node: JsonObject, depth: number): void => {
    const id = typeof node.id === "string" ? node.id : "";
    if (!id || seen.has(id)) return;
    seen.add(id);
    const kids = children.get(id) ?? [];
    out.push(mindNodeView(node, depth, kids.length, includePositions));
    for (const child of kids) visit(child, depth + 1);
  };
  for (const root of children.get(null) ?? []) visit(root, 0);
  for (const node of [...nodes].sort(compare)) visit(node, 0);
  return out;
}

/**
 * 页面新建子/兄弟节点或翻侧后会把直接子节点对齐到父节点的软偏移。
 * MCP 没有画布层，这里用同一份数据结构补上这一步；硬固定/旧 pinned 节点保持不动。
 */
async function alignMindChildrenOffsets(
  ctx: McpCallContext,
  mapId: string,
  parent: JsonObject,
): Promise<void> {
  if (parent.locked === true || parent.pinned === true) return;
  const nodes = await listAllMindNodes(ctx, mapId);
  const parentId = typeof parent.id === "string" ? parent.id : "";
  if (!parentId) return;
  const childrenByParent = new Map<string, JsonObject[]>();
  for (const node of nodes) {
    if (typeof node.parentId !== "string") continue;
    const list = childrenByParent.get(node.parentId) ?? [];
    list.push(node);
    childrenByParent.set(node.parentId, list);
  }
  const parentOffsetX = Number(parent.offsetX ?? 0);
  const parentOffsetY = Number(parent.offsetY ?? 0);
  const moves: JsonObject[] = [];
  const seen = new Set<string>();
  for (const child of childrenByParent.get(parentId) ?? []) {
    if (child.locked === true || child.pinned === true) continue;
    const childId = typeof child.id === "string" ? child.id : "";
    if (!childId) continue;
    const dx = parentOffsetX - Number(child.offsetX ?? 0);
    const dy = parentOffsetY - Number(child.offsetY ?? 0);
    if (dx === 0 && dy === 0) continue;
    const stack = [childId];
    while (stack.length > 0) {
      const currentId = stack.pop() as string;
      if (seen.has(currentId)) continue;
      const current = nodes.find((node) => node.id === currentId);
      if (!current || current.locked === true || current.pinned === true) continue;
      seen.add(currentId);
      moves.push({
        id: currentId,
        x: Number(current.x ?? 0),
        y: Number(current.y ?? 0),
        pinned: false,
        locked: false,
        offsetX: Number(current.offsetX ?? 0) + dx,
        offsetY: Number(current.offsetY ?? 0) + dy,
      });
      for (const grandchild of childrenByParent.get(currentId) ?? []) {
        if (typeof grandchild.id === "string") stack.push(grandchild.id);
      }
    }
  }
  if (moves.length === 0) return;
  await runCommand(commandContext(ctx), "mindmap.move-nodes", { mapId, moves });
}

/** 翻侧时把整支后代统一继承新侧、统一使用父节点偏移（locked 子树保持不动）。 */
async function flipMindSubtreeOffsets(
  ctx: McpCallContext,
  mapId: string,
  parent: JsonObject,
): Promise<void> {
  if (parent.locked === true || parent.pinned === true) return;
  const nodes = await listAllMindNodes(ctx, mapId);
  const parentId = typeof parent.id === "string" ? parent.id : "";
  if (!parentId) return;
  const childrenByParent = new Map<string, JsonObject[]>();
  for (const node of nodes) {
    if (typeof node.parentId !== "string") continue;
    const list = childrenByParent.get(node.parentId) ?? [];
    list.push(node);
    childrenByParent.set(node.parentId, list);
  }
  const offsetX = Number(parent.offsetX ?? 0);
  const offsetY = Number(parent.offsetY ?? 0);
  const moves: JsonObject[] = [];
  const stack = [...(childrenByParent.get(parentId) ?? [])];
  while (stack.length > 0) {
    const child = stack.pop() as JsonObject;
    if (child.locked === true || child.pinned === true) continue;
    const childId = typeof child.id === "string" ? child.id : "";
    if (!childId) continue;
    moves.push({
      id: childId,
      x: Number(child.x ?? 0),
      y: Number(child.y ?? 0),
      pinned: false,
      locked: false,
      side: null,
      offsetX,
      offsetY,
    });
    for (const grandchild of childrenByParent.get(childId) ?? []) {
      stack.push(grandchild);
    }
  }
  if (moves.length === 0) return;
  await runCommand(commandContext(ctx), "mindmap.move-nodes", { mapId, moves });
}

async function handleListMindMaps(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const goalId = optionalStringArg(args, "goalId", 200);
  const limit = optionalIntArg(args, "limit", 1, 200) ?? 100;
  const query: Record<string, string | undefined> = {};
  if (goalId) query.goalId = goalId;
  const { items } = await listPayloads(ctx.db, "mindMap", ctx.userId, { limit, query });
  const allNodes = await listAllMindNodes(ctx);
  const counts = new Map<string, number>();
  for (const node of allNodes) {
    const mapId = typeof node.mapId === "string" ? node.mapId : "";
    if (mapId) counts.set(mapId, (counts.get(mapId) ?? 0) + 1);
  }
  const maps = (items as JsonObject[]).map((map) => ({
    ...map,
    nodeCount: counts.get(String(map.id)) ?? 0,
  }));
  return { data: { items: maps, count: maps.length } };
}

async function handleGetMindMap(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  const includePositions = optionalBooleanArg(args, "includePositions") ?? false;
  const map = await readMindMapOrThrow(ctx, id);
  const nodes = await listAllMindNodes(ctx, id);
  const views = buildMindNodeViews(nodes, includePositions);
  return { data: { map, nodes: views, count: views.length } };
}

async function handleCreateMindMap(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const title = requireStringArg(args, "title", 200);
  const goalId = optionalStringArg(args, "goalId", 200);
  const rootText = optionalStringArg(args, "rootText", 500);
  const goal = goalId ? await readGoalOrThrow(ctx, goalId) : null;
  const map = await createEntity(ctx.db, "mindMap", ctx.userId, {
    input: { title, goalId: goalId ?? null },
    deviceId: "",
    now: ctx.now,
  });
  const text =
    rootText !== undefined && rootText !== null && rootText.trim().length > 0
      ? rootText.trim()
      : goal
        ? String(goal.title ?? title)
        : title;
  const root = await createEntity(ctx.db, "mindNode", ctx.userId, {
    input: {
      mapId: map.id,
      parentId: null,
      text,
      kind: goal ? "goal" : "idea",
      refId: goal ? goalId : null,
      sortIndex: 0,
    },
    deviceId: "",
    now: ctx.now,
  });
  return {
    data: { map, root },
    audit: { entity: "mindMap", entityId: asRecordId(map), extra: { title } },
  };
}

async function handleUpdateMindMap(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  const patch: JsonObject = {};
  const title = optionalStringArg(args, "title", 200);
  if (title !== undefined) {
    if (title === null || title.trim().length === 0) {
      throw invalidParams("参数 title 不能为空");
    }
    patch.title = title.trim();
  }
  const goalId = optionalStringArg(args, "goalId", 200);
  if (goalId !== undefined) {
    if (goalId !== null) await readGoalOrThrow(ctx, goalId);
    patch.goalId = goalId;
  }
  if (Object.keys(patch).length === 0) {
    throw invalidParams("update_mind_map 至少要提供一个要修改的字段");
  }
  const map = await updateEntity(ctx.db, "mindMap", ctx.userId, id, patch, ctx.now);
  if (!map) throw ApiError.notFound("思维导图不存在");
  return { data: map, audit: { entity: "mindMap", entityId: id } };
}

async function handleDeleteMindMap(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  await readMindMapOrThrow(ctx, id);
  const nodes = await listAllMindNodes(ctx, id);
  for (const node of nodes) {
    const nodeId = asRecordId(node);
    if (nodeId) await softDeleteEntity(ctx.db, "mindNode", ctx.userId, nodeId, ctx.now);
  }
  const map = await softDeleteEntity(ctx.db, "mindMap", ctx.userId, id, ctx.now);
  return {
    data: {
      id,
      deletedAt: map?.deletedAt ?? ctx.now,
      deletedNodes: nodes.length,
    },
    audit: { entity: "mindMap", entityId: id },
  };
}

async function handleCreateMindNode(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const mapId = requireStringArg(args, "mapId", 200);
  await readMindMapOrThrow(ctx, mapId);
  const text = requireStringArg(args, "text", 500);
  const parentArg = optionalStringArg(args, "parentId", 200);
  const nodes = await listAllMindNodes(ctx, mapId);

  let parentId: string | null;
  if (parentArg === undefined || parentArg === null) {
    parentId = null;
    if (nodes.some((node) => node.parentId === null || node.parentId === undefined)) {
      throw invalidParams("这张导图已经有根节点；新建子节点请传 parentId");
    }
  } else {
    parentId = parentArg;
    if (!nodes.some((node) => node.id === parentId)) {
      throw invalidParams("父节点不在当前导图中");
    }
  }

  const kind = optionalEnumArg(args, "kind", MIND_NODE_KINDS) ?? "idea";
  const refId = optionalStringArg(args, "refId", 200) ?? null;
  await validateMindNodeRef(ctx, kind, refId);

  const sideArg = optionalSideArg(args);
  const autoSide = sideArg === undefined || sideArg === null;
  let side: 1 | -1 | null = sideArg === undefined ? null : sideArg;
  if (parentId === null) {
    side = null;
  } else if (autoSide) {
    const root = nodes.find((node) => node.parentId === null || node.parentId === undefined);
    if (root && parentId === root.id) {
      let right = 0;
      let left = 0;
      for (const child of nodes.filter((node) => node.parentId === root.id)) {
        const childSide =
          child.side === 1 || child.side === -1
            ? child.side
            : Number(child.sortIndex ?? 0) % 2 === 0
              ? 1
              : -1;
        if (childSide === 1) right += 1;
        else left += 1;
      }
      side = right <= left ? 1 : -1;
    }
  }

  const sortArg = optionalFloatArg(args, "sortIndex");
  if (sortArg === null) throw invalidParams("参数 sortIndex 必须是数字");
  let sortIndex = sortArg;
  if (sortIndex === undefined) {
    const siblings = nodes.filter((node) => (node.parentId ?? null) === parentId);
    sortIndex =
      siblings.length === 0
        ? 0
        : Math.max(...siblings.map((node) => Number(node.sortIndex ?? 0))) + 1;
  }

  const locked = optionalBooleanArg(args, "locked") ?? false;
  const xArg = optionalFloatArg(args, "x");
  const yArg = optionalFloatArg(args, "y");
  if (xArg === null || yArg === null) {
    throw invalidParams("参数 x/y 必须是数字");
  }
  if (locked && (xArg === undefined || yArg === undefined)) {
    throw invalidParams("locked=true 时需要同时提供 x 和 y 作为固定坐标");
  }
  if (!locked && (xArg !== undefined || yArg !== undefined)) {
    throw invalidParams("x/y 只在 locked=true 时生效；软节点请用 offsetX/offsetY");
  }
  const node = await createEntity(ctx.db, "mindNode", ctx.userId, {
    input: {
      mapId,
      parentId,
      text,
      kind,
      refId,
      side,
      sortIndex,
      notes: optionalStringArg(args, "notes", 20_000) ?? "",
      estimateMin: optionalNullableIntArg(args, "estimateMin", 0, 100_000) ?? null,
      color: optionalStringArg(args, "color", 50) ?? null,
      collapsed: optionalBooleanArg(args, "collapsed") ?? false,
      locked,
      pinned: locked,
      x: xArg ?? 0,
      y: yArg ?? 0,
      offsetX: optionalFloatArg(args, "offsetX") ?? 0,
      offsetY: optionalFloatArg(args, "offsetY") ?? 0,
    },
    deviceId: "",
    now: ctx.now,
  });
  if (parentId !== null) {
    const parent = nodes.find((item) => item.id === parentId);
    if (parent) {
      try {
        await alignMindChildrenOffsets(ctx, mapId, parent);
      } catch {
        // 位置已写入；对齐失败不把整个创建操作判失败
      }
    }
  }
  return {
    data: node,
    audit: { entity: "mindNode", entityId: asRecordId(node), extra: { mapId, text } },
  };
}

async function handleUpdateMindNode(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  const current = await readMindNodeOrThrow(ctx, id);
  const mapId = String(current.mapId ?? "");
  const nodes = await listAllMindNodes(ctx, mapId);
  const patch: JsonObject = {};

  const text = optionalStringArg(args, "text", 500);
  if (text !== undefined) {
    if (text === null || text.trim().length === 0) {
      throw invalidParams("参数 text 不能为空");
    }
    patch.text = text.trim();
  }
  const notes = optionalStringArg(args, "notes", 20_000);
  if (notes !== undefined) patch.notes = notes ?? "";
  const estimateMin = optionalNullableIntArg(args, "estimateMin", 0, 100_000);
  if (estimateMin !== undefined) patch.estimateMin = estimateMin;
  const color = optionalStringArg(args, "color", 50);
  if (color !== undefined) patch.color = color;
  const collapsed = optionalBooleanArg(args, "collapsed");
  if (collapsed !== undefined) patch.collapsed = collapsed;

  const kindArg = optionalEnumArg(args, "kind", MIND_NODE_KINDS);
  const refProvided = hasArg(args, "refId");
  const refArg = optionalStringArg(args, "refId", 200);
  if (kindArg !== undefined) patch.kind = kindArg;
  if (refProvided) patch.refId = refArg ?? null;
  if (kindArg !== undefined && !refProvided && (kindArg === "idea" || kindArg === "note")) {
    patch.refId = null;
  }
  const finalKind = kindArg ?? (typeof current.kind === "string" ? current.kind : "idea");
  const finalRef = refProvided
    ? (refArg ?? null)
    : patch.refId !== undefined
      ? patch.refId
      : (current.refId ?? null);
  if (typeof finalRef === "string") await validateMindNodeRef(ctx, finalKind, finalRef);

  const parentArg = optionalStringArg(args, "parentId", 200);
  const sortArg = optionalFloatArg(args, "sortIndex");
  if (parentArg !== undefined) {
    if (parentArg === null) {
      if (
        nodes.some(
          (node) => node.id !== id && (node.parentId === null || node.parentId === undefined),
        )
      ) {
        throw invalidParams("这张导图已经有根节点");
      }
      patch.parentId = null;
      if (sortArg === undefined) patch.sortIndex = 0;
    } else {
      if (parentArg === id) throw invalidParams("不能把节点挂到自己下面");
      if (!nodes.some((node) => node.id === parentArg)) {
        throw invalidParams("父节点不在当前导图中");
      }
      const childrenByParent = new Map<string, string[]>();
      for (const node of nodes) {
        if (typeof node.parentId !== "string") continue;
        const list = childrenByParent.get(node.parentId) ?? [];
        list.push(String(node.id));
        childrenByParent.set(node.parentId, list);
      }
      const descendants = new Set<string>();
      const stack = [id];
      while (stack.length > 0) {
        const currentId = stack.pop() as string;
        for (const childId of childrenByParent.get(currentId) ?? []) {
          if (!descendants.has(childId)) {
            descendants.add(childId);
            stack.push(childId);
          }
        }
      }
      if (descendants.has(parentArg)) {
        throw invalidParams("不能把节点挂到自己的子树下面");
      }
      patch.parentId = parentArg;
      if (sortArg === undefined) {
        const siblings = nodes.filter((node) => node.id !== id && node.parentId === parentArg);
        patch.sortIndex =
          siblings.length === 0
            ? 0
            : Math.max(...siblings.map((node) => Number(node.sortIndex ?? 0))) + 1;
      }
    }
  }
  if (sortArg !== undefined) {
    if (sortArg === null) throw invalidParams("参数 sortIndex 必须是数字");
    patch.sortIndex = sortArg;
  }
  const sideArg = optionalSideArg(args);
  if (sideArg !== undefined) patch.side = sideArg;
  const sideChanged = sideArg !== undefined && sideArg !== current.side;

  const locked = optionalBooleanArg(args, "locked");
  const xArg = optionalFloatArg(args, "x");
  const yArg = optionalFloatArg(args, "y");
  const offsetXArg = optionalFloatArg(args, "offsetX");
  const offsetYArg = optionalFloatArg(args, "offsetY");
  if (xArg === null || yArg === null || offsetXArg === null || offsetYArg === null) {
    throw invalidParams("参数 x/y/offsetX/offsetY 必须是数字");
  }
  const finalLocked = locked ?? current.locked === true;
  if ((xArg !== undefined || yArg !== undefined) && finalLocked !== true) {
    throw invalidParams("x/y 只在 locked=true 时生效；软节点请用 offsetX/offsetY");
  }
  if (locked !== undefined) {
    if (locked && current.locked !== true) {
      if (xArg === undefined || yArg === undefined) {
        throw invalidParams("locked=true 时需要同时提供 x 和 y 作为固定坐标");
      }
    }
    if (!locked && current.locked === true) {
      if (offsetXArg === undefined || offsetYArg === undefined) {
        throw invalidParams(
          "取消硬固定会回到自动布局位置；如需保持当前位置，请同时提供 offsetX 和 offsetY",
        );
      }
    }
    patch.locked = locked;
    patch.pinned = locked;
  }
  if (xArg !== undefined) patch.x = xArg;
  if (yArg !== undefined) patch.y = yArg;
  if (offsetXArg !== undefined) patch.offsetX = offsetXArg;
  if (offsetYArg !== undefined) patch.offsetY = offsetYArg;
  if (Object.keys(patch).length === 0) {
    throw invalidParams("update_mind_node 至少要提供一个要修改的字段");
  }

  const node = await updateEntity(ctx.db, "mindNode", ctx.userId, id, patch, ctx.now);
  if (!node) throw ApiError.notFound("导图节点不存在");
  if (sideChanged) {
    try {
      await flipMindSubtreeOffsets(ctx, mapId, node);
    } catch {
      // 节点本身已更新；对齐失败不回滚整个修改
    }
  }
  return { data: node, audit: { entity: "mindNode", entityId: id } };
}

async function handleDeleteMindNode(ctx: McpCallContext, args: JsonObject): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  const node = await readMindNodeOrThrow(ctx, id);
  const mapId = String(node.mapId ?? "");
  const nodes = await listAllMindNodes(ctx, mapId);
  const childrenByParent = new Map<string, string[]>();
  for (const item of nodes) {
    if (typeof item.parentId !== "string") continue;
    const list = childrenByParent.get(item.parentId) ?? [];
    list.push(String(item.id));
    childrenByParent.set(item.parentId, list);
  }
  const deletedIds: string[] = [];
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length > 0) {
    const currentId = stack.pop() as string;
    if (seen.has(currentId)) continue;
    seen.add(currentId);
    deletedIds.push(currentId);
    for (const childId of childrenByParent.get(currentId) ?? []) stack.push(childId);
  }
  for (const nodeId of deletedIds) {
    await softDeleteEntity(ctx.db, "mindNode", ctx.userId, nodeId, ctx.now);
  }
  return {
    data: { id, deletedCount: deletedIds.length, deletedIds },
    audit: { entity: "mindNode", entityId: id, extra: { mapId } },
  };
}

function resolveMindNodeGoalId(
  map: JsonObject,
  node: JsonObject,
  nodes: JsonObject[],
): string | null {
  const byId = new Map<string, JsonObject>();
  for (const item of nodes) {
    if (typeof item.id === "string") byId.set(item.id, item);
  }
  const seen = new Set<string>();
  let current: JsonObject | undefined = node;
  while (current) {
    const currentId = typeof current.id === "string" ? current.id : "";
    if (currentId && seen.has(currentId)) break;
    if (currentId) seen.add(currentId);
    if (current.kind === "goal" && typeof current.refId === "string" && current.refId) {
      return current.refId;
    }
    const parentId: string | null = typeof current.parentId === "string" ? current.parentId : null;
    current = parentId ? byId.get(parentId) : undefined;
  }
  return typeof map.goalId === "string" ? map.goalId : null;
}

async function handleConvertMindNodeToTask(
  ctx: McpCallContext,
  args: JsonObject,
): Promise<ToolOutcome> {
  const id = requireStringArg(args, "id", 200);
  const node = await readMindNodeOrThrow(ctx, id);
  if (node.kind === "task" && typeof node.refId === "string") {
    const existing = await readPayload(ctx.db, "task", ctx.userId, node.refId);
    if (existing) throw invalidParams("该节点已经关联任务");
  }
  const mapId = String(node.mapId ?? "");
  const map = await readMindMapOrThrow(ctx, mapId);
  const nodes = await listAllMindNodes(ctx, mapId);
  const goalId = resolveMindNodeGoalId(map, node, nodes);
  const title = (
    typeof node.text === "string" && node.text.trim().length > 0 ? node.text.trim() : "未命名任务"
  ).slice(0, 500);
  const result = await runCommand(commandContext(ctx), "task.create", {
    title,
    quadrant: 2,
    manualQuadrant: true,
    goalId,
    source: "goal",
  });
  const task = findRow(result, "task")?.payload;
  if (!task) throw new Error("task.create 没有产出任务");
  const taskId = asRecordId(task);
  const updated = await updateEntity(
    ctx.db,
    "mindNode",
    ctx.userId,
    id,
    { kind: "task", refId: taskId },
    ctx.now,
  );
  return {
    data: { task, node: updated },
    audit: { entity: "task", entityId: taskId, extra: { nodeId: id } },
  };
}

async function handleGenerateMindMapFromGoal(
  ctx: McpCallContext,
  args: JsonObject,
): Promise<ToolOutcome> {
  const goalId = requireStringArg(args, "goalId", 200);
  const goal = await readGoalOrThrow(ctx, goalId);
  const tasks: JsonObject[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await listPayloads(ctx.db, "task", ctx.userId, {
      limit: 500,
      cursor,
      query: { goalId },
    });
    tasks.push(...(result.items as JsonObject[]));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  const picked = tasks
    .filter((task) => task.status !== "dropped")
    .sort((a, b) => {
      const sort = Number(a.sortIndex ?? 0) - Number(b.sortIndex ?? 0);
      if (sort !== 0) return sort;
      return Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0);
    })
    .slice(0, 12);

  const title = String(goal.title ?? "思维导图").slice(0, 200);
  const map = await createEntity(ctx.db, "mindMap", ctx.userId, {
    input: { title, goalId },
    deviceId: "",
    now: ctx.now,
  });
  const root = await createEntity(ctx.db, "mindNode", ctx.userId, {
    input: {
      mapId: map.id,
      parentId: null,
      text: title,
      kind: "goal",
      refId: goalId,
      sortIndex: 0,
    },
    deviceId: "",
    now: ctx.now,
  });
  const children: JsonObject[] = [];
  for (let index = 0; index < picked.length; index += 1) {
    const task = picked[index] as JsonObject;
    const child = await createEntity(ctx.db, "mindNode", ctx.userId, {
      input: {
        mapId: map.id,
        parentId: root.id,
        text: String(task.title ?? "未命名任务").slice(0, 500),
        kind: "task",
        refId: task.id,
        sortIndex: index,
      },
      deviceId: "",
      now: ctx.now,
    });
    children.push(child as JsonObject);
  }
  return {
    data: { map, root, children },
    audit: {
      entity: "mindMap",
      entityId: asRecordId(map),
      extra: { goalId, children: children.length },
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                              工具清单 / 调用                                 */
/* -------------------------------------------------------------------------- */

const TIME_NOTE = "时间参数一律用毫秒时间戳（本地时区 Asia/Shanghai）";

function schema(properties: Record<string, unknown>, required?: string[]): ToolInputSchema {
  return required ? { type: "object", properties, required } : { type: "object", properties };
}

const str = (description: string): Record<string, unknown> => ({ type: "string", description });
const nullableStr = (description: string): Record<string, unknown> => ({
  type: ["string", "null"],
  description,
});
const num = (description: string): Record<string, unknown> => ({ type: "number", description });
const int = (description: string, minimum?: number, maximum?: number): Record<string, unknown> => ({
  type: "integer",
  description,
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const nullableInt = (
  description: string,
  minimum?: number,
  maximum?: number,
): Record<string, unknown> => ({
  type: ["integer", "null"],
  description,
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const sideProp = (description: string): Record<string, unknown> => ({
  type: ["integer", "null"],
  enum: [-1, 1, null],
  description,
});
const bool = (description: string): Record<string, unknown> => ({ type: "boolean", description });
const strArray = (description: string): Record<string, unknown> => ({
  type: "array",
  items: { type: "string" },
  description,
});
const oneOf = (values: readonly string[], description: string): Record<string, unknown> => ({
  type: "string",
  enum: [...values],
  description,
});
const planeRuleProp = (description: string): Record<string, unknown> => ({
  type: ["object", "null"],
  description,
  properties: {
    anchor: {
      type: "string",
      enum: [...PLANE_RULE_ANCHORS],
      description:
        "锚点：start=开始时间，due=截止时间，created=创建时间，completed=完成时间，occurrence=日程当天（重复按每次）",
    },
    offsetDays: {
      type: "integer",
      minimum: -3650,
      maximum: 3650,
      description: "相对锚点当天的天数；负=提前，正=延后",
    },
  },
  required: ["anchor", "offsetDays"],
  additionalProperties: false,
});

const ID_DESC = "实体 ID（uuidv7 字符串）；任务也可以直接传人类可读编号，如 T-12";
const QUADRANT_DESC = "四象限：1=重要且紧急，2=重要不紧急，3=紧急不重要，4=不重要不紧急";

export const MCP_TOOL_DEFS: McpToolDef[] = [
  {
    name: "list_tasks",
    description: `查询任务列表。${TIME_NOTE}。from/to 命中任务的开始时间或截止时间；不传 status 时包含全部状态（含已完成）。`,
    write: false,
    inputSchema: schema({
      from: num("起始时间，毫秒时间戳（含）"),
      to: num("结束时间，毫秒时间戳（含）"),
      status: oneOf(TASK_STATUSES, "任务状态"),
      quadrant: int(QUADRANT_DESC, 1, 4),
      goalId: str("按关联目标过滤"),
      limit: int("最多返回多少条，默认 50", 1, MAX_LIST),
    }),
    run: handleListTasks,
  },
  {
    name: "get_task",
    description: "按 ID 查询一条任务的完整详情。",
    write: false,
    inputSchema: schema({ id: str(ID_DESC) }, ["id"]),
    run: handleGetTask,
  },
  {
    name: "create_task",
    description: `在 Detter 中创建一条任务。${TIME_NOTE}。${QUADRANT_DESC}。不传 quadrant 时默认 Q2。`,
    write: true,
    inputSchema: schema(
      {
        title: str("任务标题，必填"),
        quadrant: int(QUADRANT_DESC, 1, 4),
        startAt: num("开始时间，毫秒时间戳"),
        endAt: num("结束时间，毫秒时间戳"),
        dueAt: num("截止时间，毫秒时间戳"),
        goalId: str("关联的目标 ID"),
        tags: strArray('标签，如 ["作业","高数"]'),
        notes: str("备注"),
        kind: oneOf(TASK_KINDS, "task=待办，event=日程事件"),
        estimateMin: int("预计耗时（分钟）", 0, 100_000),
        allDay: bool("是否全天"),
        location: str("地点"),
        planeShowFrom: num("四象限显示起点（毫秒时间戳）；null 表示不限制"),
        planeShowRule: planeRuleProp("四象限相对显示规则；null 表示不限制"),
        planeHideAt: num("四象限隐藏起点（毫秒时间戳）；null 表示不限制"),
        planeHideRule: planeRuleProp("四象限相对隐藏规则；null 表示不限制"),
      },
      ["title"],
    ),
    run: handleCreateTask,
  },
  {
    name: "update_task",
    description: `修改任务。只传要改的字段。${TIME_NOTE}。status=done 时会自动写完成时间。可用 planeShowFrom/planeShowRule/planeHideAt/planeHideRule 设置四象限显示时间；occurrence 锚点表示「日程当天」，重复日程按每次发生计算。`,
    write: true,
    inputSchema: schema(
      {
        id: str(ID_DESC),
        title: str("新标题"),
        quadrant: int(QUADRANT_DESC, 1, 4),
        status: oneOf(TASK_STATUSES, "新状态"),
        startAt: num("开始时间，毫秒时间戳，null 表示清空"),
        endAt: num("结束时间，毫秒时间戳，null 表示清空"),
        dueAt: num("截止时间，毫秒时间戳，null 表示清空"),
        goalId: str("关联目标 ID，null 表示取消关联"),
        tags: strArray("标签（整体替换）"),
        notes: str("备注（整体替换）"),
        estimateMin: int("预计耗时（分钟）", 0, 100_000),
        pinned: bool("是否置顶"),
        planeShowFrom: num("四象限显示起点（毫秒时间戳），null 清空"),
        planeShowRule: planeRuleProp("四象限相对显示规则，null 清空"),
        planeHideAt: num("四象限隐藏起点（毫秒时间戳），null 清空"),
        planeHideRule: planeRuleProp("四象限相对隐藏规则，null 清空"),
      },
      ["id"],
    ),
    run: handleUpdateTask,
  },
  {
    name: "complete_task",
    description: "把任务标记为已完成（幂等）。",
    write: true,
    inputSchema: schema({ id: str(ID_DESC) }, ["id"]),
    run: handleCompleteTask,
  },
  {
    name: "delete_task",
    description: "软删除任务（保留变更记录，可被同步恢复）。",
    write: true,
    inputSchema: schema({ id: str(ID_DESC) }, ["id"]),
    run: handleDeleteTask,
  },
  {
    name: "apply_day_visibility",
    description:
      "把所有未完成、有开始时间且没有截止时间的日程点的四象限显示时间设为「当天 00:00 显示、当天结束后隐藏」；重复日程按每次发生计算。已有自定义显示时间的日程会跳过。与页面上的「日程当天显示」一致。",
    write: true,
    inputSchema: schema({
      dryRun: bool("只统计将影响的日程，不写入；默认 false"),
    }),
    run: handleApplyDayVisibility,
  },
  {
    name: "list_goals",
    description: "查询目标列表，可按状态与类型过滤。",
    write: false,
    inputSchema: schema({
      status: oneOf(GOAL_STATUSES, "目标状态"),
      kind: oneOf(GOAL_KINDS, "目标类型：once=一次性，recurring=周期，template=模板"),
    }),
    run: handleListGoals,
  },
  {
    name: "create_goal",
    description: "创建一个目标（默认一次性、进行中）。",
    write: true,
    inputSchema: schema(
      {
        title: str("目标标题，必填"),
        kind: oneOf(GOAL_KINDS, "目标类型"),
        horizon: oneOf(["none", "week", "month", "quarter", "year"] as const, "时间跨度"),
        rrule: str("周期规则（RFC5545），如 FREQ=WEEKLY;BYDAY=MO"),
        description: str("目标描述"),
      },
      ["title"],
    ),
    run: handleCreateGoal,
  },
  {
    name: "update_goal",
    description: "修改目标。只传要改的字段；milestones 是整体替换。",
    write: true,
    inputSchema: schema(
      {
        id: str(ID_DESC),
        title: str("新标题"),
        description: str("新描述"),
        status: oneOf(GOAL_STATUSES, "新状态"),
        horizon: oneOf(["none", "week", "month", "quarter", "year"] as const, "时间跨度"),
        rrule: str("周期规则（RFC5545）"),
        milestones: {
          type: "array",
          description: "里程碑列表（整体替换）",
          items: {
            type: "object",
            properties: { title: str("里程碑标题"), done: bool("是否完成") },
            required: ["title"],
          },
        },
      },
      ["id"],
    ),
    run: handleUpdateGoal,
  },
  {
    name: "capture",
    description:
      "快速捕获：把一句自然语言（如「明天下午3点 交高数作业 #作业」）解析后放进收件箱。返回解析草稿与可能关联的目标，不会直接创建任务。",
    write: true,
    inputSchema: schema({ text: str("要捕获的自然语言文本，1~4000 字") }, ["text"]),
    run: handleCapture,
  },
  {
    name: "list_inbox",
    description: "查询收件箱条目（默认只看待分诊 pending）。",
    write: false,
    inputSchema: schema({ status: oneOf(INBOX_STATUSES, "收件箱状态") }),
    run: handleListInbox,
  },
  {
    name: "triage_inbox",
    description:
      "把收件箱条目分诊成任务：用条目解析结果作为默认值，patch 可覆盖 title/quadrant/时间/标签/目标。成功后条目状态变为 triaged。",
    write: true,
    inputSchema: schema(
      {
        id: str("收件箱条目 ID"),
        patch: {
          type: "object",
          description: "覆盖解析结果的字段（可选）",
          properties: {
            title: str("任务标题"),
            quadrant: int(QUADRANT_DESC, 1, 4),
            startAt: num("开始时间，毫秒时间戳"),
            endAt: num("结束时间，毫秒时间戳"),
            dueAt: num("截止时间，毫秒时间戳"),
            allDay: bool("是否全天"),
            tags: strArray("标签"),
            goalId: str("关联目标 ID"),
            notes: str("备注"),
          },
        },
      },
      ["id"],
    ),
    run: handleTriageInbox,
  },
  {
    name: "get_okr",
    description: "查询进行中的 OKR 及其关键结果（KR）。",
    write: false,
    inputSchema: schema({
      period: oneOf(OKR_PERIODS, "周期类型"),
      periodStart: str("周期起始日 YYYY-MM-DD"),
    }),
    run: handleGetOkr,
  },
  {
    name: "set_key_result",
    description: "更新关键结果（KR）的当前值，进度由服务端按 startValue/targetValue 计算。",
    write: true,
    inputSchema: schema({ krId: str("关键结果 ID"), currentValue: num("新的当前值") }, [
      "krId",
      "currentValue",
    ]),
    run: handleSetKeyResult,
  },
  {
    name: "log_kpi",
    description: "给某个 KPI 打卡记录一个值。date 省略时记到今天。",
    write: true,
    inputSchema: schema(
      {
        kpiId: str("KPI ID"),
        value: num("数值"),
        date: { type: ["string", "number"], description: "日期 YYYY-MM-DD 或毫秒时间戳，默认今天" },
        note: str("备注"),
      },
      ["kpiId", "value"],
    ),
    run: handleLogKpi,
  },
  {
    name: "get_kpi_summary",
    description: `查询 KPI 汇总与达成率。${TIME_NOTE}。from/to 省略时默认本周。`,
    write: false,
    inputSchema: schema({
      from: num("起始时间，毫秒时间戳"),
      to: num("结束时间，毫秒时间戳"),
    }),
    run: handleGetKpiSummary,
  },
  {
    name: "get_agenda",
    description: "查询某一天的日程（默认今天），按开始时间排序。date 用毫秒时间戳或 YYYY-MM-DD。",
    write: false,
    inputSchema: schema({
      date: { type: ["string", "number"], description: "日期：毫秒时间戳或 YYYY-MM-DD，默认今天" },
    }),
    run: handleGetAgenda,
  },
  {
    name: "get_context_pack",
    description:
      "获取上下文包：区间内的任务、目标、OKR、KPI、番茄钟、收件箱与规则生成的 briefing。适合「帮我看看这周」这类整体分析；思维导图内容请用 list_mind_maps / get_mind_map。",
    write: false,
    inputSchema: schema({
      range: oneOf(["today", "week", "month", "quarter"] as const, "区间，默认 week"),
    }),
    run: handleGetContextPack,
  },
  {
    name: "search",
    description:
      "全局搜索任务标题/备注、目标标题、收件箱原文、思维导图标题与节点文字/备注。搜到导图后可用 get_mind_map 读完整内容。",
    write: false,
    inputSchema: schema(
      {
        q: str("关键词"),
        limit: int("每类最多返回多少条，默认 20", 1, 50),
      },
      ["q"],
    ),
    run: handleSearch,
  },
  {
    name: "list_courses",
    description:
      "查询课程列表。每门课返回：教师/学分/已记录考核项数与权重合计（weight.total · 0..100+）、本周周次、本周是否已记作业（homeworkMissing）。归档课程默认不返回。",
    write: false,
    inputSchema: schema({
      includeArchived: bool("是否包含已归档课程，默认 false"),
    }),
    run: handleListCourses,
  },
  {
    name: "create_course",
    description:
      "创建一门课程。semesterStart 传学期第 1 周周一的日期（如 2026-09-07），之后按它推算每周作业属于第几周。",
    write: true,
    inputSchema: schema(
      {
        name: str("课程名，必填"),
        code: str("课程号（教务系统里的课程编号）"),
        teacher: str("教师"),
        credits: num("学分，可小数"),
        color: str("课程颜色，如 #6366F1"),
        semesterStart: str("学期第 1 周周一的日期 YYYY-MM-DD"),
        weeklyHomework: bool("这门课是否每周都有作业（用于「这周还没记作业」的提醒）"),
        note: str("备注"),
        goalId: str("关联的目标 ID（自动生成的 Task 会继承它）"),
      },
      ["name"],
    ),
    run: handleCreateCourse,
  },
  {
    name: "update_course",
    description:
      "修改课程。用 courseId 或 course（课程名）指定，只传要改的字段；archived=true 可归档。",
    write: true,
    inputSchema: schema({
      courseId: str("课程 ID（与 course 二选一）"),
      course: str("课程名（与 courseId 二选一）"),
      name: str("新课程名"),
      code: str("课程号"),
      teacher: str("教师"),
      credits: num("学分"),
      color: str("颜色"),
      semesterStart: str("学期第 1 周周一 YYYY-MM-DD，null 表示清除"),
      weeklyHomework: bool("是否每周都有作业"),
      archived: bool("是否归档"),
      note: str("备注（整体替换）"),
      goalId: str("关联目标 ID，null 表示取消关联"),
    }),
    run: handleUpdateCourse,
  },
  {
    name: "add_assessment",
    description:
      "给课程添加一个考核项并自动生成一条带截止时间的 Task（标题形如「[英语] 大作业」），因此会出现在日历、四象限与提醒里。课程不存在时按课程名自动创建。" +
      'weight 可以传 30 或 "30%"；date 可以传 2026-12-01 或 ISO 时间戳（只写日期时按当天 23:59 处理）。',
    write: true,
    inputSchema: schema(
      {
        courseId: str("课程 ID（与 course 二选一）"),
        course: str("课程名（与 courseId 二选一；不存在会自动创建）"),
        title: str("考核项名称，如「大作业」「期中考试」"),
        kind: oneOf(
          ASSESSMENT_KINDS,
          "类型：homework=作业，project=大作业，exam=考试，quiz=小测，attendance=考勤，other=其他",
        ),
        weight: {
          type: ["number", "string"],
          description: '占总评百分比，接受 30 / "30%" / "30分"',
        },
        date: {
          type: ["string", "number"],
          description: "截止日期：2026-12-01 或 ISO 时间戳；只写日期时按当天 23:59 处理",
        },
        status: oneOf(ASSESSMENT_STATUSES, "状态，默认 planned"),
        note: str("备注（老师的原话、PPT 页码等）"),
      },
      ["title"],
    ),
    run: handleAddAssessment,
  },
  {
    name: "add_assignment",
    description:
      "记录一次每周作业并自动建 Task。周次优先用 weekNo；只给 date 时按学期起点推算第几周；都不给时用当前周。" +
      "课程不存在时自动创建，并标记为「每周都有作业」。",
    write: true,
    inputSchema: schema(
      {
        courseId: str("课程 ID（与 course 二选一）"),
        course: str("课程名（与 courseId 二选一）"),
        title: str("作业标题，如「第 3 章习题」"),
        weekNo: int("学期第几周（1..60）", 1, 60),
        date: {
          type: ["string", "number"],
          description: "截止日期：2026-12-01 或 ISO 时间戳；只写日期时按当天 23:59 处理",
        },
        status: oneOf(ASSIGNMENT_STATUSES, "状态，默认 todo"),
        note: str("备注"),
      },
      ["title"],
    ),
    run: handleAddAssignment,
  },
  {
    name: "get_course_plan",
    description:
      "查看一门课的完整考核计划：所有考核项、权重合计与剩余未记录、按类型的权重构成、每周作业历史、缺记的周。",
    write: false,
    inputSchema: schema({
      courseId: str("课程 ID（与 course 二选一）"),
      course: str("课程名（与 courseId 二选一）"),
    }),
    run: handleGetCoursePlan,
  },
  {
    name: "set_semester_start",
    description: "设置学期起点（第 1 周周一）。不传课程则写全局设置，传了课程只改那门课。",
    write: true,
    inputSchema: schema(
      {
        date: str("学期第 1 周周一的日期，YYYY-MM-DD"),
        courseId: str("只给这门课设置（可选）"),
        course: str("只给这门课设置（课程名，可选）"),
      },
      ["date"],
    ),
    run: handleSetSemesterStart,
  },
  {
    name: "list_mind_maps",
    description:
      "查询思维导图列表（按更新时间倒序），每张图带节点数。需要读取导图内容、把导图节点排进日程或整理导图时，先调用它拿到 map id。",
    write: false,
    inputSchema: schema({
      goalId: str("按关联目标过滤"),
      limit: int("最多返回多少张，默认 100", 1, 200),
    }),
    run: handleListMindMaps,
  },
  {
    name: "get_mind_map",
    description:
      "读取一张思维导图及全部节点（先序、带 depth 与 parentId）。返回节点文本、备注、计划用时、颜色、收起/固定状态、关联目标/任务等；把导图内容拆成任务或日程前先调用它，不要因为任务/目标/收件箱里搜不到就断定没有导图。",
    write: false,
    inputSchema: schema(
      {
        id: str("思维导图 ID"),
        includePositions: bool("是否返回 x/y/offset 坐标，默认 false"),
      },
      ["id"],
    ),
    run: handleGetMindMap,
  },
  {
    name: "create_mind_map",
    description:
      "新建一张思维导图并自动创建一个根节点。title 是导图标题；rootText 是根节点文字，默认用目标标题（传 goalId 时）或导图标题。",
    write: true,
    inputSchema: schema(
      {
        title: str("导图标题，必填"),
        goalId: nullableStr("关联目标 ID，null 表示不关联"),
        rootText: str("根节点文字（可选）"),
      },
      ["title"],
    ),
    run: handleCreateMindMap,
  },
  {
    name: "update_mind_map",
    description: "修改思维导图标题或关联目标。只传要改的字段；goalId 传 null 可取消关联。",
    write: true,
    inputSchema: schema(
      {
        id: str("思维导图 ID"),
        title: str("新标题"),
        goalId: nullableStr("关联目标 ID，null 表示取消关联"),
      },
      ["id"],
    ),
    run: handleUpdateMindMap,
  },
  {
    name: "delete_mind_map",
    description: "软删除整张思维导图及其全部节点（保留变更记录，可被同步恢复）。",
    write: true,
    inputSchema: schema({ id: str("思维导图 ID") }, ["id"]),
    run: handleDeleteMindMap,
  },
  {
    name: "create_mind_node",
    description:
      "在思维导图中新建节点。parentId 为空时创建根节点（一张图只能有一个根）；传 parentId 时挂到该节点下。不传 sortIndex 会排在末尾；根节点的直接子节点不传 side 或传 null 时自动左右分配。创建后会把同级分支对齐到父节点偏移（与页面新建一致）。x/y 只在 locked=true 时生效；软偏移用 offsetX/offsetY。",
    write: true,
    inputSchema: schema(
      {
        mapId: str("思维导图 ID"),
        parentId: nullableStr("父节点 ID；null 或省略表示创建根节点"),
        text: str("节点文字，必填"),
        kind: oneOf(
          MIND_NODE_KINDS,
          "节点类型：idea=想法，goal=目标，task=任务，kr=关键结果，note=备注",
        ),
        refId: nullableStr("kind=goal/task/kr 时关联的实体 ID"),
        sortIndex: num("同级排序（可选）"),
        side: sideProp("根节点直接子节点的左右侧：-1 左，1 右；null 或省略自动分配"),
        notes: str("备注"),
        estimateMin: nullableInt("计划用时（分钟）", 0, 100_000),
        color: nullableStr("颜色"),
        collapsed: bool("是否收起子节点"),
        locked: bool("是否硬固定位置；true 时必须同时给 x/y"),
        x: num("硬固定时的绝对 X 坐标；只在 locked=true 时生效"),
        y: num("硬固定时的绝对 Y 坐标；只在 locked=true 时生效"),
        offsetX: num("相对自动布局位置的 X 偏移"),
        offsetY: num("相对自动布局位置的 Y 偏移"),
      },
      ["mapId", "text"],
    ),
    run: handleCreateMindNode,
  },
  {
    name: "update_mind_node",
    description:
      "修改导图节点，或移动/重挂/翻转/固定节点。只传要改的字段。改 parentId 会重挂（不能挂到自己或自己的子树下）；重挂时如需控制落点，请同时给 side 与 offsetX/offsetY。改 side 会翻转左右侧并重新对齐子节点；locked=true 需要同时给 x/y 作为硬固定坐标；软移动用 offsetX/offsetY，x/y 只在硬固定时生效；取消固定时请同时给 offsetX/offsetY 以保持当前位置。",
    write: true,
    inputSchema: schema(
      {
        id: str("节点 ID"),
        text: str("新文字"),
        parentId: nullableStr("新的父节点 ID；null 表示设为根节点（仅当图里还没有别的根）"),
        kind: oneOf(MIND_NODE_KINDS, "节点类型"),
        refId: nullableStr("关联实体 ID，null 表示取消关联"),
        sortIndex: num("同级排序"),
        side: sideProp("左右侧：-1 左，1 右，null 自动"),
        notes: str("备注，传 null 或空串清空"),
        estimateMin: nullableInt("计划用时（分钟），null 清空", 0, 100_000),
        color: nullableStr("颜色，null 清空"),
        collapsed: bool("是否收起子节点"),
        locked: bool("是否硬固定；true 时需要同时给 x/y"),
        x: num("绝对 X 坐标；只在 locked=true 时生效"),
        y: num("绝对 Y 坐标；只在 locked=true 时生效"),
        offsetX: num("相对自动布局位置的 X 偏移"),
        offsetY: num("相对自动布局位置的 Y 偏移"),
      },
      ["id"],
    ),
    run: handleUpdateMindNode,
  },
  {
    name: "delete_mind_node",
    description: "软删除导图节点及其整棵子树。",
    write: true,
    inputSchema: schema({ id: str("节点 ID") }, ["id"]),
    run: handleDeleteMindNode,
  },
  {
    name: "convert_mind_node_to_task",
    description:
      "把导图节点转成任务（默认进 Q2，沿用节点或所属导图的目标），并把节点标记为关联该任务。已关联任务的节点会拒绝重复转换。",
    write: true,
    inputSchema: schema({ id: str("节点 ID") }, ["id"]),
    run: handleConvertMindNodeToTask,
  },
  {
    name: "generate_mind_map_from_goal",
    description:
      "按目标生成思维导图：根节点是该目标，第一层是该目标下最多 12 个任务（与页面「从目标生成」一致）。",
    write: true,
    inputSchema: schema({ goalId: str("目标 ID") }, ["goalId"]),
    run: handleGenerateMindMapFromGoal,
  },
];

const TOOL_MAP = new Map<string, McpToolDef>(MCP_TOOL_DEFS.map((def) => [def.name, def]));

/** MCP 协议只认识 name / description / inputSchema，`write` 是我们的内部字段。 */
export function listMcpTools(): Array<{
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
}> {
  return MCP_TOOL_DEFS.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
  }));
}

/**
 * 执行一次 tools/call。
 *
 * scope 校验 → 执行 → 写审计 → 返回结构化数据；任何异常都会被收敛成 McpRpcError。
 */
export async function callMcpTool(
  ctx: McpCallContext,
  name: string,
  rawArguments: unknown,
): Promise<unknown> {
  const def = TOOL_MAP.get(name);
  if (!def) throw invalidParams(`未知工具：${name}`);

  const requiredScope: ApiScope = def.write ? "write" : "read";
  if (!hasScope(ctx.scopes, requiredScope)) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.SERVER,
      `该 API Key 缺少 ${requiredScope} scope，无法调用 ${name}`,
    );
  }

  if (rawArguments !== undefined && rawArguments !== null) {
    if (typeof rawArguments !== "object" || Array.isArray(rawArguments)) {
      throw invalidParams("params.arguments 必须是对象");
    }
  }
  const args = (rawArguments ?? {}) as JsonObject;

  let outcome: ToolOutcome;
  try {
    outcome = await def.run(ctx, args);
  } catch (error) {
    const rpcError = toRpcError(error);
    // 不把堆栈写进响应；只在服务端日志留一行，便于排查的是哪个工具
    if (rpcError.code === JSON_RPC_ERRORS.INTERNAL) {
      console.error(
        JSON.stringify({
          mcp: true,
          tool: def.name,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }),
      );
    }
    throw rpcError;
  }

  if (def.write) {
    try {
      await recordAudit(ctx, def, args, outcome);
    } catch (error) {
      // 审计失败不应让已经成功的写操作看起来失败，但必须能在日志里看到
      console.error(
        JSON.stringify({
          mcp: true,
          tool: def.name,
          error: `audit failed: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
    }
  }

  return outcome.data;
}

/**
 * 把「T-12」解析成任务 id。
 *
 * 用户要的是「跟 AI 说话能指着它」，所以 AI 应该可以直接说 T-12；
 * 不匹配这个格式就原样返回（当普通 id 用）。
 */
function taskNumberOf(value: string): number | null {
  const match = /^T-?(\d+)$/i.exec(value.trim());
  return match ? Number(match[1]) : null;
}

async function resolveTaskRef(ctx: McpCallContext, raw: string): Promise<string> {
  const seq = taskNumberOf(raw);
  if (seq === null) return raw;
  const row = await ctx.db.first<{ id: string }>(
    "SELECT id FROM tasks WHERE user_id = ? AND seq = ?",
    [ctx.userId, seq],
  );
  return row?.id ?? raw;
}
