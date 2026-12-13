import {
  CommandError,
  ENTITY_SCHEMAS,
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
import type { Table } from "dexie";
import { getDeviceId } from "@/lib/device";
import { db } from "@/db";
import { LOCAL_TABLE, notifyLocalWrite, type EntityRow } from "@/db/repo";

/**
 * 浏览器命令执行器。
 *
 * 职责只有一个：**把 plan 落进 Dexie**。它不认识「象限」或「考核项」，
 * 只认识 create / patch / delete 三种 op。
 *
 * 铁律（与 db/repo 一致）：
 *   1) 实体与 outbox 在同一个事务里写，否则「保存成功但永远同步不出去」；
 *   2) 用 @detter/shared 的 schema 补默认值，保证本地数据永远合法；
 *   3) rev 只沿用它已知道的值（rev 由服务端推进），updatedAt 用命令的 ctx.now；
 *   4) 副作用也写进同一次事务（meta 表的 `commandEffect:*` 命名空间），
 *      这样离线执行时「实体 + 待推送 op + 副作用意图」要么全有要么全无。
 *
 * 为什么不直接复用 repo.saveEntity：那条路径一次只写一个实体，
 * 而命令要保证「考核项 + 日程」这一组写入的原子性。两者底层语义保持一致。
 */

/* -------------------------------------------------------------------------- */
/*                                  类型                                       */
/* -------------------------------------------------------------------------- */

export interface ClientCommandOptions {
  /** 注入时钟（测试用）；默认 Date.now() */
  now?: number;
  /** 注入设备 id（测试用）；默认本机 deviceId */
  deviceId?: string;
}

export interface ClientWrittenRow {
  entity: EntityName;
  id: string;
  payload: EntityRow;
  op: EntityOp["kind"];
}

export interface ClientExecutedEffect {
  command: string;
  effect: Effect;
  at: number;
}

export interface ClientCommandResult {
  name: string;
  plan: CommandPlan;
  rows: ClientWrittenRow[];
  effects: ClientExecutedEffect[];
}

/* -------------------------------------------------------------------------- */
/*                                  表 & 快照                                  */
/* -------------------------------------------------------------------------- */

function tableFor(entity: EntityName): Table<EntityRow, string> {
  const tables = db as unknown as Record<string, Table<EntityRow, string>>;
  return tables[LOCAL_TABLE[entity]]!;
}

/** 事务里需要声明的所有表（实体 + outbox + 副作用表）。 */
function transactionTables(): Table<unknown, unknown, unknown>[] {
  const tables = db as unknown as Record<string, Table<unknown, unknown, unknown>>;
  const entityTables = Object.values(LOCAL_TABLE).map((name) => tables[name]!);
  return [
    ...entityTables,
    db.outbox as unknown as Table<unknown, unknown, unknown>,
    db.meta as unknown as Table<unknown, unknown, unknown>,
  ];
}

/**
 * 读快照。
 *
 * `get` 会返回墓碑（与本地库语义一致：软删除的行还在表里），
 * 「必须存活」由命令自己判断（requireAlive）。
 */
async function loadSnapshot(reads: readonly CommandRead[]): Promise<CommandSnapshot> {
  const byId = new Map<string, EntityRow | null>();
  const all = new Map<EntityName, EntityRow[]>();

  for (const read of reads) {
    if ("all" in read) {
      if (all.has(read.entity)) continue;
      all.set(read.entity, await tableFor(read.entity).toArray());
      continue;
    }
    const key = `${read.entity}:${read.id}`;
    if (byId.has(key)) continue;
    byId.set(key, (await tableFor(read.entity).get(read.id)) ?? null);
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
      return (all.get(entity) ?? []).map((row) => ({ ...row } as Record<string, unknown>));
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                                物化（op → Dexie）                           */
/* -------------------------------------------------------------------------- */

function parseOrThrow(entity: EntityName, candidate: Record<string, unknown>): EntityRow {
  const result = ENTITY_SCHEMAS[entity].safeParse(candidate);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join(".") : null;
    throw CommandError.validation(`实体字段不合法：${path ?? "(root)"}`, path);
  }
  return result.data as EntityRow;
}

interface PreparedWrite {
  row: ClientWrittenRow | null;
  /** 推送给服务端的 outbox 行 */
  outbox: {
    opId: string;
    entity: EntityName;
    entityId: string;
    op: "upsert" | "delete";
    baseRev: number;
    at: number;
    payload?: unknown;
    attempts: number;
  } | null;
}

/**
 * 物化一条 op。
 *
 * rev 语义（与 repo.saveEntity 一致）：本地新建 rev=0，修改沿用已同步的 rev；
 * rev 只能由服务端推进，本地提前加会让下一次推送必然被判冲突。
 */
async function prepareWrite(
  op: EntityOp,
  ctx: CommandContext,
): Promise<PreparedWrite> {
  const existing = await tableFor(op.entity).get(op.id);
  const now = ctx.now;

  if (op.kind === "create") {
    if (existing && (existing.deletedAt === null || existing.deletedAt === undefined)) {
      throw CommandError.conflict("实体已存在", { details: { entity: op.entity, id: op.id } });
    }
    const payload = parseOrThrow(op.entity, {
      ...(op.data ?? {}),
      id: op.id,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      deletedAt: null,
      rev: existing?.rev ?? 0,
      deviceId: ctx.deviceId,
    });
    return {
      row: { entity: op.entity, id: op.id, payload, op: "create" },
      outbox: {
        opId: uuidv7(now),
        entity: op.entity,
        entityId: op.id,
        op: "upsert",
        baseRev: Number(payload.rev ?? 0),
        at: now,
        payload,
        attempts: 0,
      },
    };
  }

  if (!existing || (existing.deletedAt !== null && existing.deletedAt !== undefined)) {
    throw new CommandError("not_found", "实体不存在或已删除", {
      details: { entity: op.entity, id: op.id },
    });
  }

  if (op.kind === "patch") {
    const payload = parseOrThrow(op.entity, {
      ...existing,
      ...(op.data ?? {}),
      id: op.id,
      createdAt: existing.createdAt ?? now,
      updatedAt: now,
      deletedAt: null,
      rev: Number(existing.rev ?? 0),
      deviceId: ctx.deviceId,
    });
    return {
      row: { entity: op.entity, id: op.id, payload, op: "patch" },
      outbox: {
        opId: uuidv7(now),
        entity: op.entity,
        entityId: op.id,
        op: "upsert",
        baseRev: Number(payload.rev ?? 0),
        at: now,
        payload,
        attempts: 0,
      },
    };
  }

  const tombstone: EntityRow = {
    ...existing,
    deletedAt: now,
    updatedAt: now,
    deviceId: ctx.deviceId,
  };
  return {
    row: { entity: op.entity, id: op.id, payload: tombstone, op: "delete" },
    outbox: {
      opId: uuidv7(now),
      entity: op.entity,
      entityId: op.id,
      op: "delete",
      baseRev: Number(tombstone.rev ?? 0),
      at: now,
      attempts: 0,
    },
  };
}

/* -------------------------------------------------------------------------- */
/*                                  入口                                       */
/* -------------------------------------------------------------------------- */

/**
 * 执行一条命令。
 *
 * 一个 Dexie 事务里完成：读快照 → plan → 物化 → 写实体 + outbox + 副作用。
 * 命令校验失败时抛 CommandError，事务回滚，库里不会留下半条数据。
 */
export async function executeCommand(
  name: string,
  input: unknown,
  options: ClientCommandOptions = {},
): Promise<ClientCommandResult> {
  const def = getCommand(name);
  if (!def || !isCommandName(name)) {
    throw new CommandError("unknown_command", `未知命令：${name}`, { command: name });
  }

  const now = options.now ?? Date.now();
  const deviceId = options.deviceId ?? getDeviceId();
  const reads = commandReads(name, input);

  const result = await db.transaction("rw", transactionTables(), async () => {
    let idCounter = 0;
    const snapshot = await loadSnapshot(reads);
    const ctx: CommandContext = {
      now,
      deviceId,
      newId: () => uuidv7(now + (idCounter += 1)),
      snapshot,
    };

    const plan = def.run(input, ctx);

    const prepared: PreparedWrite[] = [];
    for (const op of plan.ops) prepared.push(await prepareWrite(op, ctx));

    for (const item of prepared) {
      if (!item.row) continue;
      await tableFor(item.row.entity).put(item.row.payload);
      if (item.outbox) await db.outbox.add(item.outbox);
    }

    const effects: ClientExecutedEffect[] = plan.effects.map((effect) => ({
      command: name,
      effect,
      at: now,
    }));
    for (const [index, effect] of effects.entries()) {
      await db.meta.put({
        // 副作用表就是 meta 的命名空间：离线执行时也留痕，联网后由执行器重放
        key: `commandEffect:${now}:${index}:${uuidv7(now + index)}`,
        value: effect,
        updatedAt: now,
      });
    }

    return {
      name,
      plan,
      rows: prepared.map((item) => item.row).filter((row): row is ClientWrittenRow => row !== null),
      effects,
    } satisfies ClientCommandResult;
  });

  // 事务提交成功后才通知同步客户端（与 repo.saveEntity 的时序一致）
  if (result.rows.length > 0) notifyLocalWrite();
  return result;
}
