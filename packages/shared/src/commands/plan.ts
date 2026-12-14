import { z } from "zod";
import type { ZodType } from "zod";
import type { EntityName } from "../entities.ts";

/**
 * 命令层的类型骨架（方案见 docs/architecture/08-COMMAND-LAYER.md §2）。
 *
 * 心智模型：
 *   命令 = 一次业务动作的唯一描述。
 *   命令只产出 plan（要写的实体 + 副作用），不碰数据库、不碰 DOM、不碰时间以外的环境。
 *   执行器只有两个（客户端 / 服务端），都只负责「把 plan 变成写操作」。
 *
 * 一句命令 = 一个事务 = 一组 changes。因此 plan.ops 的顺序就是写库顺序。
 */

/* -------------------------------------------------------------------------- */
/*                                  错误                                       */
/* -------------------------------------------------------------------------- */

export const COMMAND_ERROR_CODES = [
  /** 输入不合法（zod 校验失败、缺字段、越界） */
  "validation_error",
  /** 目标实体不存在 */
  "not_found",
  /** 乐观并发冲突（baseRev 不符） */
  "conflict",
  /** 状态不允许这次动作（例如把已分诊的收件箱再分诊一次） */
  "invalid_state",
  /** 命令名不在注册表里 */
  "unknown_command",
] as const;

export type CommandErrorCode = (typeof COMMAND_ERROR_CODES)[number];

/**
 * 命令层唯一的错误类型。
 *
 * 为什么不用 ApiError：shared 不能依赖后端框架，而且客户端也要能拿到同一套错误码。
 * 传输层（HTTP / JSON-RPC）负责把它翻译成自己的错误信封。
 */
export class CommandError extends Error {
  readonly code: CommandErrorCode;
  /** 出错的字段路径，如 "title" / "patch.quadrant"；无字段级错误时为 null */
  readonly path: string | null;
  /** 抛出它的命令名（由 defineCommand 补齐） */
  readonly command: string | null;
  readonly details: unknown;

  constructor(
    code: CommandErrorCode,
    message: string,
    options: { path?: string | null; command?: string | null; details?: unknown } = {},
  ) {
    super(message);
    this.name = "CommandError";
    this.code = code;
    this.path = options.path ?? null;
    this.command = options.command ?? null;
    this.details = options.details;
  }

  static validation(message: string, path: string | null = null, details?: unknown): CommandError {
    return new CommandError("validation_error", message, { path, details });
  }

  static notFound(message: string, path: string | null = null): CommandError {
    return new CommandError("not_found", message, { path });
  }

  static conflict(message: string, details?: unknown): CommandError {
    return new CommandError("conflict", message, { details });
  }

  static invalidState(message: string, path: string | null = null): CommandError {
    return new CommandError("invalid_state", message, { path });
  }

  /** 把 zod 的 issue 列表收敛成「第一条 + 字段路径」，错误信息保持人类可读。 */
  static fromZod(error: z.ZodError, command: string | null = null): CommandError {
    const issue = error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join(".") : null;
    const message = issue ? `参数不合法：${path ?? "(root)"}` : "参数不合法";
    return new CommandError("validation_error", message, {
      path,
      command,
      details: error.issues.map((item) => ({ path: item.path.join("."), message: item.message })),
    });
  }

  /** 序列化成适合塞进 HTTP / JSON-RPC 错误详情的纯对象。 */
  toJSON(): { code: CommandErrorCode; message: string; path: string | null; command: string | null } {
    return { code: this.code, message: this.message, path: this.path, command: this.command };
  }
}

/* -------------------------------------------------------------------------- */
/*                                  计划                                       */
/* -------------------------------------------------------------------------- */

export type EntityOpKind = "create" | "patch" | "delete";

/**
 * 一次实体写入。
 *
 * - create：data 是实体字段（不含 id / 时间戳 / rev / deviceId，由执行器统一补齐）；
 * - patch ：data 是要改的字段，执行器读出当前行后合并；
 * - delete：软删除（写墓碑），data 恒为空。
 */
export interface EntityOp {
  kind: EntityOpKind;
  entity: EntityName;
  id: string;
  data?: Record<string, unknown>;
  /**
   * 乐观并发：调用方看到的版本号。
   * 不传表示「不校验」（客户端离线写入没有最新 rev，服务端也不做静默覆盖——
   * 冲突仍由同步协议的 LWW 兜底）。
   */
  baseRev?: number;
}

/**
 * 副作用。
 *
 * 一期只有「排提醒」：命令声明这个任务应该在哪些时间点提醒，
 * 执行器把它写进同一次事务的副作用表（服务端 command_effects / 客户端 meta），
 * 真正的投递仍由提醒调度器负责——命令层不重复实现渠道选择等业务规则。
 */
export interface ReminderScheduleEffect {
  kind: "reminder.schedule";
  taskId: string;
  /** 提前多少分钟（升序、去重由命令侧保证） */
  offsets: number[];
  /** 提醒基准时间（startAt ?? dueAt）；为 null 表示这条任务没有时间，不排提醒 */
  baseAt: number | null;
}

export type Effect = ReminderScheduleEffect;

/** 命令的产出：按顺序执行的实体写入 + 副作用。 */
export interface CommandPlan {
  ops: EntityOp[];
  effects: Effect[];
}

/** 只有读到快照才能决策的实体引用；执行器据此预加载，plan() 里不再查库。 */
export type CommandRead =
  | { entity: EntityName; id: string }
  | { entity: EntityName; all: true };

/**
 * 只读快照。
 *
 * - get：按 id 取一条存活实体（不存在或已删除返回 null）；
 * - list：取某实体的全部存活行。
 *
 * 快照由执行器按 `reads()` 预先加载，plan() 只能读它，不能查库。
 */
export interface CommandSnapshot {
  get(entity: EntityName, id: string): Readonly<Record<string, unknown>> | null;
  list(entity: EntityName): ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export interface CommandContext {
  /** 本次写入的统一时间戳（毫秒） */
  now: number;
  /** 写入来源设备；执行器注入，命令不自行生成 */
  deviceId: string;
  /** 生成实体 id；客户端离线时也要能发号 */
  newId(): string;
  /** 只读快照（由执行器预加载） */
  snapshot: CommandSnapshot;
}

/* -------------------------------------------------------------------------- */
/*                                命令定义                                     */
/* -------------------------------------------------------------------------- */

export interface CommandDefinition<I> {
  readonly name: string;
  /** 一句话说明（供 /llms.txt 等「机器可读的能力清单」生成，不参与执行业务逻辑） */
  readonly summary: string;
  /**
   * zod 4 的泛型是 `ZodType<Output, Input>`（去掉了 ZodTypeDef），
   * 这里只声明输出类型，输入按 unknown 处理——命令入口本来就是从外部拿来的原始数据。
   */
  readonly input: ZodType<I>;
  /** 需要预读哪些实体（默认不读） */
  readonly reads: (input: I) => readonly CommandRead[];
  /** 纯函数：输入 + 上下文 → 计划 */
  readonly plan: (input: I, ctx: CommandContext) => CommandPlan;
  /** 校验 + 规划；校验失败一律抛 CommandError */
  run(rawInput: unknown, ctx: CommandContext): CommandPlan;
}

export interface DefineCommandOptions<I> {
  name: string;
  summary?: string;
  input: ZodType<I>;
  reads?: (input: I) => readonly CommandRead[];
  plan: (input: I, ctx: CommandContext) => CommandPlan;
}

/** 定义一条命令。校验、错误归一化、空 plan 归一化都在这里做完。 */
export function defineCommand<I>(options: DefineCommandOptions<I>): CommandDefinition<I> {
  return {
    name: options.name,
    summary: options.summary ?? "",
    input: options.input,
    reads: options.reads ?? (() => []),
    plan: options.plan,
    run(rawInput: unknown, ctx: CommandContext): CommandPlan {
      const parsed = options.input.safeParse(rawInput);
      if (!parsed.success) throw CommandError.fromZod(parsed.error, options.name);
      const plan = options.plan(parsed.data, ctx);
      return {
        ops: plan.ops,
        // 副作用缺省为空数组，调用方不用到处判空
        effects: plan.effects ?? [],
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                                 快照工具                                    */
/* -------------------------------------------------------------------------- */

/** 用普通对象/数组搭一个快照，供测试与「先读后写」的小场景使用。 */
export function snapshotFrom(
  rows: Partial<Record<EntityName, ReadonlyArray<Readonly<Record<string, unknown>>>>>,
): CommandSnapshot {
  return {
    get(entity, id) {
      const list = rows[entity] ?? [];
      return list.find((row) => row.id === id) ?? null;
    },
    list(entity) {
      return rows[entity] ?? [];
    },
  };
}

/** 断言快照里存在某实体，否则抛 not_found。 */
export function requireEntity(
  ctx: CommandContext,
  entity: EntityName,
  id: string,
  message: string,
): Readonly<Record<string, unknown>> {
  const row = ctx.snapshot.get(entity, id);
  if (!row) throw CommandError.notFound(message);
  return row;
}

/**
 * 断言实体存在且未删除。
 *
 * 注意快照的 `get` 会把墓碑也返回（软删除的幂等判定需要它），
 * 所以「要改一条活任务」的命令必须走这个函数，而不是 requireEntity。
 */
export function requireAlive(
  ctx: CommandContext,
  entity: EntityName,
  id: string,
  message: string,
): Readonly<Record<string, unknown>> {
  const row = ctx.snapshot.get(entity, id);
  if (!row || (row.deletedAt !== null && row.deletedAt !== undefined)) {
    throw CommandError.notFound(message);
  }
  return row;
}
