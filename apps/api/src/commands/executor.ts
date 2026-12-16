import {
  CommandError,
  commandReads,
  getCommand,
  isCommandName,
  uuidv7,
  type CommandContext,
  type CommandPlan,
  type CommandRead,
  type CommandSnapshot,
  type EntityName,
  type EntityOp,
  type Effect,
} from "@detter/shared";
import type { Db, DbStatement } from "../db/types";
import {
  changeStatement,
  getEntityRow,
  insertEntityStatement,
  listPayloads,
  nextTaskSeq,
  readPayload,
  updateEntityStatement,
  validateEntity,
  type EntityPayload,
} from "../repo/crud";

/**
 * 服务端命令执行器。
 *
 * 职责只有一个：**把 plan 变成写操作**。它不认识「考核项」或「象限」，
 * 只认识 create / patch / delete 三种 op 和一张副作用表。
 *
 * 事务边界：一条命令 = 一次 `db.batch` = 实体写入 + changes + 副作用。
 * 任何中途失败都会整条回滚 —— 不会出现「考核项有、日程没有」的中间态。
 *
 * 与同步引擎的关系：applyOps 是「客户端推上来的 op」，本执行器是「服务端自己发起的 op」，
 * 两者最终落到同一组 `insert/updateEntityStatement + changeStatement` 原语上。
 */

/* -------------------------------------------------------------------------- */
/*                                  类型                                       */
/* -------------------------------------------------------------------------- */

export interface ServerCommandContext {
  db: Db;
  userId: string;
  /** 写入来源设备；服务端强制覆盖，客户端不能伪造 */
  deviceId: string;
  now: number;
}

export interface WrittenRow {
  entity: EntityName;
  id: string;
  /** 落库后的完整实体快照（delete 时为墓碑） */
  payload: EntityPayload;
  op: EntityOp["kind"];
}

export interface ExecutedEffect {
  command: string;
  effect: Effect;
  at: number;
}

export interface ServerCommandResult {
  name: string;
  plan: CommandPlan;
  /** 按 plan.ops 顺序的落库结果（被跳过的幂等 op 不出现） */
  rows: WrittenRow[];
  effects: ExecutedEffect[];
}

/* -------------------------------------------------------------------------- */
/*                                  快照                                       */
/* -------------------------------------------------------------------------- */

/**
 * 按命令声明的 reads 预加载只读快照。
 *
 * `get` 会返回墓碑：task.delete / inbox.triage 需要靠 deletedAt 做幂等判定，
 * 所以「必须存活」的判定放在命令里（requireAlive），而不是在快照层偷偷过滤。
 */
async function loadSnapshot(
  db: Db,
  userId: string,
  reads: readonly CommandRead[],
): Promise<CommandSnapshot> {
  const byId = new Map<string, EntityPayload | null>();
  const all = new Map<EntityName, EntityPayload[]>();

  for (const read of reads) {
    if ("all" in read) {
      const { items } = await listPayloads(db, read.entity, userId, { limit: 500 });
      all.set(read.entity, items);
      continue;
    }
    const key = `${read.entity}:${read.id}`;
    if (byId.has(key)) continue;
    byId.set(key, await readPayload(db, read.entity, userId, read.id, true));
  }

  return {
    get(entity, id) {
      const key = `${entity}:${id}`;
      if (byId.has(key)) {
        const row = byId.get(key) ?? null;
        return row ? { ...row } : null;
      }
      const listed = all.get(entity);
      if (listed) {
        const row = listed.find((item) => item.id === id);
        return row ? { ...row } : null;
      }
      return null;
    },
    list(entity) {
      return (all.get(entity) ?? []).map((row) => ({ ...row }));
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                                物化（op → SQL）                              */
/* -------------------------------------------------------------------------- */

interface PreparedWrite {
  statements: DbStatement[];
  row: WrittenRow | null;
}

function parseOrThrow(entity: EntityName, candidate: Record<string, unknown>): EntityPayload {
  const result = validateEntity(entity, candidate);
  if (!result.ok) {
    throw CommandError.validation(`实体字段不合法：${result.path}`, result.path);
  }
  return result.payload;
}

/**
 * 物化一条 op：读当前行 → 合并 → 校验 → 组装「实体写入 + changes」两条语句。
 *
 * rev 语义与 REST / 同步一致：新建 rev=1，修改与删除 rev=当前+1。
 */
async function prepareWrite(ctx: ServerCommandContext, op: EntityOp): Promise<PreparedWrite> {
  const row = await getEntityRow(ctx.db, op.entity, ctx.userId, op.id);

  if (op.kind === "create") {
    if (row && row.deleted_at === null) {
      throw CommandError.conflict("实体已存在", { entity: op.entity, id: op.id });
    }
    const payload = parseOrThrow(op.entity, {
      ...(op.data ?? {}),
      id: op.id,
      createdAt: ctx.now,
      updatedAt: ctx.now,
      deletedAt: null,
      // 复活墓碑时 rev 继续递增，避免同一秒的 LWW 判定出现并列
      rev: row ? Number(row.rev) + 1 : 1,
      deviceId: ctx.deviceId,
    });
    // 任务编号 T-N 由服务端分配（与 REST / 同步一致）：MCP create_task、triage_inbox、
    // add_assignment 等命令层写入也要有编号，否则客户端只能显示 T-?。
    if (op.entity === "task") {
      const existingSeq = row ? Number((JSON.parse(row.payload) as EntityPayload).seq ?? 0) : 0;
      payload.seq = existingSeq > 0 ? existingSeq : await nextTaskSeq(ctx.db, ctx.userId);
    }
    const statements = [
      row
        ? updateEntityStatement(op.entity, ctx.userId, payload)
        : insertEntityStatement(op.entity, ctx.userId, payload),
      changeStatement(op.entity, ctx.userId, op.id, Number(payload.rev), false, payload, ctx.now),
    ];
    return {
      statements,
      row: { entity: op.entity, id: op.id, payload, op: "create" },
    };
  }

  // patch / delete：目标必须存在且未删除
  if (!row || row.deleted_at !== null) {
    throw new CommandError("not_found", "实体不存在或已删除", {
      details: { entity: op.entity, id: op.id },
    });
  }
  const current = JSON.parse(row.payload) as EntityPayload;

  if (op.kind === "patch") {
    const payload = parseOrThrow(op.entity, {
      ...current,
      ...(op.data ?? {}),
      id: op.id,
      createdAt: current.createdAt ?? ctx.now,
      updatedAt: ctx.now,
      deletedAt: null,
      rev: Number(row.rev) + 1,
      deviceId: ctx.deviceId,
    });
    const statements = [
      updateEntityStatement(op.entity, ctx.userId, payload),
      changeStatement(op.entity, ctx.userId, op.id, Number(payload.rev), false, payload, ctx.now),
    ];
    return { statements, row: { entity: op.entity, id: op.id, payload, op: "patch" } };
  }

  const tombstone: EntityPayload = {
    ...current,
    id: op.id,
    rev: Number(row.rev) + 1,
    updatedAt: ctx.now,
    deletedAt: ctx.now,
    deviceId: ctx.deviceId,
  };
  const statements = [
    updateEntityStatement(op.entity, ctx.userId, tombstone),
    // 墓碑的 changes.payload 必须为 NULL，与同步协议一致
    changeStatement(op.entity, ctx.userId, op.id, Number(tombstone.rev), true, null, ctx.now),
  ];
  return {
    statements,
    row: { entity: op.entity, id: op.id, payload: tombstone, op: "delete" },
  };
}

/** 副作用只落一张表：真正的投递仍由提醒调度器负责（命令层不碰渠道规则）。 */
function effectStatement(ctx: ServerCommandContext, command: string, effect: Effect): DbStatement {
  return {
    sql: "INSERT INTO command_effects (id, user_id, command, kind, payload, at) VALUES (?, ?, ?, ?, ?, ?)",
    params: [uuidv7(ctx.now), ctx.userId, command, effect.kind, JSON.stringify(effect), ctx.now],
  };
}

/* -------------------------------------------------------------------------- */
/*                                  入口                                       */
/* -------------------------------------------------------------------------- */

/**
 * 执行一条命令。
 *
 * @param ctx  服务端上下文（db / 用户 / 设备 / 时间）
 * @param name 命令名（注册表里的键）
 * @param input 原始输入；由命令自己的 zod schema 校验
 * @param options.snapshot 可选：外部已加载的快照（测试或批量执行时复用）
 */
export async function executeCommand(
  ctx: ServerCommandContext,
  name: string,
  input: unknown,
  options: { snapshot?: CommandSnapshot } = {},
): Promise<ServerCommandResult> {
  const def = getCommand(name);
  if (!def || !isCommandName(name)) {
    throw new CommandError("unknown_command", `未知命令：${name}`, { command: name });
  }

  const reads = commandReads(name, input);
  const snapshot = options.snapshot ?? (await loadSnapshot(ctx.db, ctx.userId, reads));

  let idCounter = 0;
  const commandContext: CommandContext = {
    now: ctx.now,
    deviceId: ctx.deviceId,
    newId: () => uuidv7(ctx.now + (idCounter += 1)),
    snapshot,
  };

  const plan = def.run(input, commandContext);

  // 先全部物化（读 + 校验），再一次性提交：校验失败时一条语句都不会执行
  const prepared: PreparedWrite[] = [];
  for (const op of plan.ops) {
    prepared.push(await prepareWrite(ctx, op));
  }

  const statements = prepared.flatMap((item) => item.statements);
  const effects: ExecutedEffect[] = plan.effects.map((effect) => ({
    command: name,
    effect,
    at: ctx.now,
  }));
  for (const effect of plan.effects) {
    statements.push(effectStatement(ctx, name, effect));
  }

  if (statements.length > 0) await ctx.db.batch(statements);

  return {
    name,
    plan,
    rows: prepared.map((item) => item.row).filter((row): row is WrittenRow => row !== null),
    effects,
  };
}

/** 便捷包装：命令执行后按 id 取一条落库结果（MCP 需要把实体返回给 agent）。 */
export function findRow(
  result: ServerCommandResult,
  entity: EntityName,
  id?: string,
): WrittenRow | null {
  return (
    result.rows.find((row) => row.entity === entity && (id === undefined || row.id === id)) ?? null
  );
}

/** 命令是否顺带创建了某实体（MCP 用它判断「课程是不是自动建的」）。 */
export function createdEntity(result: ServerCommandResult, entity: EntityName): EntityOp | null {
  return result.plan.ops.find((op) => op.entity === entity && op.kind === "create") ?? null;
}
