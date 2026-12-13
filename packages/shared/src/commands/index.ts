import type { ZodType, ZodTypeDef } from "zod";
import type { CommandContext, CommandPlan, CommandRead } from "./plan.ts";
import { taskComplete, taskCreate, taskDelete, taskMove, taskUpdate } from "./task.ts";
import { captureAdd, inboxTriage } from "./capture.ts";
import { courseAddAssessment } from "./course.ts";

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
  "course.addAssessment": courseAddAssessment,
} as const;

export type CommandName = keyof typeof COMMANDS;

export const COMMAND_NAMES = Object.keys(COMMANDS) as CommandName[];

/**
 * 命令的「擦除类型」视图：执行器只按名字 + 原始输入工作，
 * 具体字段校验由每条命令自己的 zod schema 负责。
 */
export interface AnyCommandDefinition {
  readonly name: string;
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

export * from "./plan.ts";
export * from "./task.ts";
export * from "./capture.ts";
export * from "./course.ts";
