import type { ZodType, ZodTypeAny, ZodTypeDef } from "zod";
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
  readonly input: ZodType<unknown, ZodTypeDef, unknown>;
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
  const parsed = (def.input as ZodType<unknown, ZodTypeDef, unknown>).safeParse(rawInput);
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

/** 把 zod 的包装类型（optional / nullable / default / effects）剥到内层，再给一个人话类型名。 */
function zodTypeLabel(schema: ZodTypeAny): string {
  let current: ZodTypeAny = schema;
  for (let depth = 0; depth < 6; depth += 1) {
    const def = current._def as {
      typeName?: string;
      innerType?: ZodTypeAny;
      schema?: ZodTypeAny;
    };
    switch (def.typeName) {
      case "ZodOptional":
      case "ZodNullable":
      case "ZodDefault":
      case "ZodEffects":
        current = def.innerType ?? def.schema ?? current;
        continue;
      case "ZodString":
        return "string";
      case "ZodNumber":
        return "number";
      case "ZodBoolean":
        return "boolean";
      case "ZodArray":
      case "ZodTuple":
        return "array";
      case "ZodObject":
        return "object";
      case "ZodEnum":
      case "ZodNativeEnum":
      case "ZodLiteral":
      case "ZodUnion":
        return "enum";
      case "ZodNull":
        return "null";
      case "ZodAny":
      case "ZodUnknown":
        return "any";
      default:
        return "unknown";
    }
  }
  return "unknown";
}

export function describeCommand(name: CommandName): CommandInfo {
  const def = COMMANDS[name] as unknown as AnyCommandDefinition;
  const shape = (def.input._def as { shape?: () => Record<string, ZodTypeAny> }).shape?.() ?? {};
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

/** 当前注册表里的全部命令（顺序与 COMMANDS 一致）。 */
export function describeCommands(): CommandInfo[] {
  return COMMAND_NAMES.map(describeCommand);
}

export * from "./plan.ts";
export * from "./task.ts";
export * from "./capture.ts";
export * from "./course.ts";
export * from "./mindmap.ts";
