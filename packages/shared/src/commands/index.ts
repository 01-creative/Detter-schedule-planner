import type { ZodType, ZodTypeAny } from "zod";
import type { CommandContext, CommandPlan, CommandRead } from "./plan.ts";
import { taskComplete, taskCreate, taskDelete, taskMove, taskUpdate } from "./task.ts";
import { captureAdd, inboxMerge, inboxRetext, inboxSplit, inboxTriage } from "./capture.ts";
import { courseAddAssessment } from "./course.ts";
import { mindmapMoveNodes } from "./mindmap.ts";

/**
 * 命令注册表（P1 首批）。
 *
 * 新增命令时只改这里：UI 与 MCP 都通过命令名查表，没有第二处「命令清单」。
 * 未迁移的旧路径继续可用（方案 §2.4：不要求一次迁完）。
 */

export const COMMANDS = {
  "task.create": taskCreate,
  "task.update": taskUpdate,
  "task.move": taskMove,
  "task.complete": taskComplete,
  "task.delete": taskDelete,
  "capture.add": captureAdd,
  "inbox.triage": inboxTriage,
  "inbox.merge": inboxMerge,
  "inbox.split": inboxSplit,
  "inbox.retext": inboxRetext,
  "course.addAssessment": courseAddAssessment,
  "mindmap.move-nodes": mindmapMoveNodes,
} as const;

export type CommandName = keyof typeof COMMANDS;

export const COMMAND_NAMES = Object.keys(COMMANDS) as CommandName[];

/**
 * 命令的「擦除类型」视图：执行器只按名字 + 原始输入工作，
 * 具体字段校验由每条命令自己的 zod schema 负责。
 */
export interface AnyCommandDefinition {
  readonly name: string;
  /** 一句话说明；由 defineCommand 补齐，空串表示未写 */
  readonly summary: string;
  readonly input: ZodType<unknown>;
  readonly reads: (input: never) => readonly CommandRead[];
  readonly run: (rawInput: unknown, ctx: CommandContext) => CommandPlan;
}

export function isCommandName(name: string): name is CommandName {
  return Object.prototype.hasOwnProperty.call(COMMANDS, name);
}

export function getCommand(name: string): AnyCommandDefinition | null {
  if (!isCommandName(name)) return null;
  return COMMANDS[name] as unknown as AnyCommandDefinition;
}

/** 注册表里每条命令的 schema（执行器用来在跑之前先算出要预读什么）。 */
export function commandReads(name: CommandName, rawInput: unknown): readonly CommandRead[] {
  const def = COMMANDS[name];
  const parsed = (def.input as ZodType<unknown>).safeParse(rawInput);
  // 输入不合法时不预读：run() 会抛出同一个校验错误
  if (!parsed.success) return [];
  return (def.reads as (input: unknown) => readonly CommandRead[])(parsed.data);
}

/* -------------------------------------------------------------------------- */
/*                            接入说明用的命令描述                              */
/* -------------------------------------------------------------------------- */

/**
 * 公开接入说明（/llms.txt、/.well-known/detter.json）需要「当前能做什么」。
 *
 * 这份描述只从注册表推导：命令名来自 COMMANDS，说明来自命令自身的 summary，
 * 参数来自它的 zod schema —— 不在文档里手写第二份清单，新增命令不会漏。
 */
export interface CommandParamInfo {
  name: string;
  required: boolean;
  /** 参数大致类型：string / number / boolean / array / enum / object / unknown */
  type: string;
}

export interface CommandInfo {
  name: CommandName;
  summary: string;
  params: CommandParamInfo[];
}

/**
 * 把 zod 的包装类型（optional / nullable / default / pipe）剥到内层，再给一个人话类型名。
 *
 * 同时兼容 zod 3 与 zod 4 的元数据形状：
 * - zod 3 用 `_def.typeName`（"ZodOptional" 这种）；
 * - zod 4 改成 `def.type`（"optional" 这种小写短名）。
 * 两层都读，升级版本时这段不用再改一次。
 */
function zodTypeLabel(schema: ZodTypeAny): string {
  const readDef = (value: ZodTypeAny) =>
    (value as unknown as {
      _def?: { typeName?: string; innerType?: ZodTypeAny; schema?: ZodTypeAny };
      def?: { type?: string; innerType?: ZodTypeAny; schema?: ZodTypeAny };
    }) ?? {};

  let current: ZodTypeAny = schema;
  for (let depth = 0; depth < 6; depth += 1) {
    const holder = readDef(current);
    const v4 = holder.def;
    const v3 = holder._def;
    const inner = (v4?.innerType ?? v3?.innerType ?? v4?.schema ?? v3?.schema) as ZodTypeAny | undefined;
    const rawName = v4?.type ?? v3?.typeName ?? "";
    // 统一成小写单词：ZodOptional → optional
    const name = rawName.replace(/^Zod/, "").toLowerCase();

    switch (name) {
      case "optional":
      case "nullable":
      case "default":
      case "prefault":
      case "effects":
      case "pipe":
      case "readonly":
        if (!inner) return "unknown";
        current = inner;
        continue;
      case "string":
        return "string";
      case "number":
      case "bigint":
        return "number";
      case "boolean":
        return "boolean";
      case "array":
      case "tuple":
        return "array";
      case "object":
        return "object";
      case "enum":
      case "nativeenum":
      case "literal":
      case "union":
        return "enum";
      case "null":
        return "null";
      case "any":
      case "unknown":
        return "any";
      default:
        return "unknown";
    }
  }
  return "unknown";
}

export function describeCommand(name: CommandName): CommandInfo {
  const def = COMMANDS[name] as unknown as AnyCommandDefinition;
  const shape = readObjectShape(def.input);
  return {
    name,
    summary: def.summary,
    params: Object.entries(shape).map(([paramName, schema]) => ({
      name: paramName,
      required: !schema.isOptional(),
      type: zodTypeLabel(schema),
    })),
  };
}

/**
 * 读 zod object 的字段表，兼容 zod 3 与 zod 4。
 *
 * - zod 3：`schema._def.shape()` 是函数
 * - zod 4：`schema.def.shape` 直接是对象
 * 两代都试，拿不到就当空对象（描述里少几个参数，比抛错好）。
 */
function readObjectShape(schema: ZodTypeAny): Record<string, ZodTypeAny> {
  const holder = schema as unknown as {
    _def?: { shape?: (() => Record<string, ZodTypeAny>) | Record<string, ZodTypeAny> };
    def?: { shape?: (() => Record<string, ZodTypeAny>) | Record<string, ZodTypeAny> };
  };
  const raw = holder.def?.shape ?? holder._def?.shape;
  if (!raw) return {};
  if (typeof raw === "function") {
    try {
      return raw();
    } catch {
      return {};
    }
  }
  return raw;
}

/** 当前注册表里的全部命令（顺序与 COMMANDS 一致）。 */
export function describeCommands(): CommandInfo[] {
  return COMMAND_NAMES.map(describeCommand);
}

export * from "./plan.ts";
export * from "./task.ts";
export * from "./capture.ts";
export * from "./course.ts";
export * from "./mindmap.ts";
