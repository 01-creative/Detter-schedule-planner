import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { ENTITY_TABLES, MindNodeSchema, type EntityName, type EntityOp } from "@detter/shared";
import { db } from "@/db";
import { LOCAL_TABLE } from "@/db/repo";
import { createNodeDb } from "../../../../api/src/db/node.ts";
import { runMigrations } from "../../../../api/src/db/migrate.ts";
import { executeCommand as executeOnServer } from "../../../../api/src/commands/executor.ts";
import { insertEntityStatement } from "../../../../api/src/repo/crud.ts";
import { executeCommand as executeLocally } from "../executor";

/**
 * 等价性测试：同一条命令、同一初始快照，分别跑客户端执行器与服务端执行器，
 * 比对「实体结果」与「产生的 changes」。
 *
 * 比对前做三件事，避免把实现细节当成差异：
 *   1) 忽略 id / createdAt / updatedAt / rev / deviceId / seq —— id 由各自发号，
 *      rev 的推进时机不同（客户端 rev=0 等服务器分配，服务端 rev=1）；
 *      seq（T-N）同样由服务端分配，客户端执行器留 0 等服务端回填；
 *   2) deletedAt 折算成布尔 `deleted`，只比「有没有删」；
 *   3) 实体之间的引用（taskId 等）换成占位符 `<entity>#n`，占位序号来自 plan.ops 的顺序，
 *      两侧同构，因此引用关系仍然可比。
 *
 * 断言失败时会打印两侧归一化后的 JSON（diff 结构：`{ entities, ops, effects }`）。
 */

const NOW = new Date(2026, 10, 25, 10, 0, 0).getTime();
const DEVICE = "device-eq";
const USER = "user-eq";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(HERE, "../../../../api/migrations");

const BASE_KEYS = new Set(["id", "createdAt", "updatedAt", "rev", "deviceId", "seq"]);

interface RawEntity {
  entity: EntityName;
  payload: Record<string, unknown>;
  createdAt: number;
  order: number;
}

interface RawOp {
  entity: EntityName;
  entityId: string;
  deleted: boolean;
  payload: Record<string, unknown> | null;
}

interface RawEffect {
  command: string;
  kind: string;
  payload: Record<string, unknown>;
}

interface NormalizedSide {
  entities: Array<{ entity: EntityName; payload: Record<string, unknown> }>;
  ops: Array<{
    entity: EntityName;
    entityId: string;
    deleted: boolean;
    payload: Record<string, unknown> | null;
  }>;
  effects: Array<{ command: string; kind: string; payload: Record<string, unknown> }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** plan.ops 里出现的 id → `<entity>#序号`（序号按同一实体首次出现顺序）。 */
function buildIdMap(plans: EntityOp[][]): Map<string, string> {
  const map = new Map<string, string>();
  const counters = new Map<EntityName, number>();
  for (const ops of plans) {
    for (const op of ops) {
      if (map.has(op.id)) continue;
      const index = counters.get(op.entity) ?? 0;
      counters.set(op.entity, index + 1);
      map.set(op.id, `<${op.entity}>#${index}`);
    }
  }
  return map;
}

function normalizeValue(value: unknown, idMap: Map<string, string>): unknown {
  if (typeof value === "string") {
    // 引用可能嵌在字符串里（如 task.tags 里的 `course:<id>`）
    let result = value;
    for (const [id, placeholder] of idMap) {
      if (result.includes(id)) result = result.split(id).join(placeholder);
    }
    return result;
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, idMap));
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (BASE_KEYS.has(key)) continue;
      if (key === "deletedAt") {
        result.deleted = value.deletedAt !== null && value.deletedAt !== undefined;
        continue;
      }
      result[key] = normalizeValue(value[key], idMap);
    }
    return result;
  }
  return value;
}

function normalize(
  entities: RawEntity[],
  ops: RawOp[],
  effects: RawEffect[],
  plans: EntityOp[][],
): NormalizedSide {
  const idMap = buildIdMap(plans);
  const sortedEntities = [...entities]
    .sort((left, right) => left.order - right.order)
    .map((row) => ({
      entity: row.entity,
      payload: normalizeValue(row.payload, idMap) as Record<string, unknown>,
    }))
    .sort((left, right) =>
      `${left.entity}:${JSON.stringify(left.payload)}`.localeCompare(
        `${right.entity}:${JSON.stringify(right.payload)}`,
      ),
    );

  const normalizedOps = ops
    .map((op) => ({
      entity: op.entity,
      entityId: idMap.get(op.entityId) ?? op.entityId,
      deleted: op.deleted,
      payload: op.deleted
        ? null
        : (normalizeValue(op.payload, idMap) as Record<string, unknown> | null),
    }))
    .sort((left, right) =>
      `${left.entity}:${left.deleted}:${JSON.stringify(left.payload)}`.localeCompare(
        `${right.entity}:${right.deleted}:${JSON.stringify(right.payload)}`,
      ),
    );

  const normalizedEffects = effects
    .map((effect) => ({
      command: effect.command,
      kind: effect.kind,
      payload: normalizeValue(effect.payload, idMap) as Record<string, unknown>,
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

  return { entities: sortedEntities, ops: normalizedOps, effects: normalizedEffects };
}

/* -------------------------------------------------------------------------- */
/*                                  两侧读取                                    */
/* -------------------------------------------------------------------------- */

const ENTITIES: EntityName[] = ["task", "inbox", "course", "assessment", "mindNode"];

async function readLocalSide(plans: EntityOp[][]) {
  const entities: RawEntity[] = [];
  let order = 0;
  for (const entity of ENTITIES) {
    const tables = db as unknown as Record<
      string,
      { toArray(): Promise<Array<Record<string, unknown>>> }
    >;
    const tableName = LOCAL_TABLE[entity];
    for (const row of await tables[tableName]!.toArray()) {
      entities.push({
        entity,
        payload: row,
        createdAt: Number(row.createdAt ?? 0),
        order: (order += 1),
      });
    }
  }

  const outbox = await db.outbox.toArray();
  const ops: RawOp[] = outbox.map((op) => ({
    entity: op.entity,
    entityId: op.entityId,
    deleted: op.op === "delete",
    payload: op.op === "delete" ? null : ((op.payload as Record<string, unknown>) ?? null),
  }));

  const effectRows = await db.meta.where("key").startsWith("commandEffect:").toArray();
  const effects: RawEffect[] = effectRows
    .map(
      (row) => row.value as { command: string; effect: { kind: string } } & Record<string, unknown>,
    )
    .map((value) => {
      const effect = (value as unknown as { effect: Record<string, unknown>; command: string })
        .effect;
      const { kind, ...payload } = effect as { kind: string } & Record<string, unknown>;
      return { command: (value as unknown as { command: string }).command, kind, payload };
    });

  return normalize(entities, ops, effects, plans);
}

async function readServerSide(
  server: Awaited<ReturnType<typeof createServer>>,
  plans: EntityOp[][],
) {
  const entities: RawEntity[] = [];
  for (const entity of ENTITIES) {
    const rows = await server.db.all<{ payload: string }>(
      `SELECT payload FROM ${ENTITY_TABLES[entity]} WHERE user_id = ?`,
      [USER],
    );
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      entities.push({
        entity,
        payload,
        createdAt: Number(payload.createdAt ?? 0),
        order: entities.length,
      });
    }
  }

  const changeRows = await server.db.all<{
    entity: EntityName;
    entity_id: string;
    deleted: number;
    payload: string | null;
  }>("SELECT entity, entity_id, deleted, payload FROM changes WHERE user_id = ? ORDER BY seq ASC", [
    USER,
  ]);
  const ops: RawOp[] = changeRows.map((row) => ({
    entity: row.entity,
    entityId: row.entity_id,
    deleted: Number(row.deleted) === 1,
    payload: row.payload ? (JSON.parse(row.payload) as Record<string, unknown>) : null,
  }));

  const effectRows = await server.db.all<{ command: string; kind: string; payload: string }>(
    "SELECT command, kind, payload FROM command_effects WHERE user_id = ?",
    [USER],
  );
  const effects: RawEffect[] = effectRows.map((row) => {
    const parsed = JSON.parse(row.payload) as { kind?: string } & Record<string, unknown>;
    const { kind: _kind, ...payload } = parsed;
    return { command: row.command, kind: row.kind, payload };
  });

  return normalize(entities, ops, effects, plans);
}

/* -------------------------------------------------------------------------- */
/*                                  夹具                                       */
/* -------------------------------------------------------------------------- */

async function createServer() {
  const database = createNodeDb(":memory:");
  await runMigrations(database, MIGRATIONS_DIR);
  return { db: database };
}

interface Step {
  command: string;
  input: Record<string, unknown>;
}

/**
 * 夹具：命令执行前先在**两侧**写入同样的行。
 *
 * 只用于「命令本身不负责创建实体」的场景（例如导图节点目前没有创建命令）。
 * 两侧都刻意绕过 outbox / changes：夹具是初始状态，不该被当成命令产生的变更。
 */
interface Fixture {
  mindNodes?: ReadonlyArray<Record<string, unknown>>;
}

async function seedFixture(
  server: Awaited<ReturnType<typeof createServer>>,
  fixture: Fixture = {},
): Promise<void> {
  for (const row of fixture.mindNodes ?? []) {
    const payload = MindNodeSchema.parse(row);
    await db.mindNodes.put(payload);
    const statement = insertEntityStatement("mindNode", USER, payload);
    await server.db.run(statement.sql, statement.params ?? []);
  }
}

async function runBoth(steps: Step[], fixture: Fixture = {}) {
  const server = await createServer();
  await seedFixture(server, fixture);
  const localPlans: EntityOp[][] = [];
  const serverPlans: EntityOp[][] = [];

  for (const step of steps) {
    const local = await executeLocally(step.command, step.input, { now: NOW, deviceId: DEVICE });
    localPlans.push(local.plan.ops);
    const remote = await executeOnServer(
      { db: server.db, userId: USER, deviceId: DEVICE, now: NOW },
      step.command,
      step.input,
    );
    serverPlans.push(remote.plan.ops);
  }

  // 占位符按各自的 plan 顺序生成：两侧结构同构，因此引用关系仍然可比
  const localSide = await readLocalSide(localPlans);
  const serverSide = await readServerSide(server, serverPlans);
  return { localSide, serverSide };
}

async function expectEquivalent(steps: Step[], fixture: Fixture = {}) {
  const { localSide, serverSide } = await runBoth(steps, fixture);
  // 归一化后的结构：{ entities, ops, effects }；失败时 vitest 会打印两侧差异
  expect(serverSide).toEqual(localSide);
}

beforeEach(async () => {
  await db.delete();
  await db.open();
});

/* -------------------------------------------------------------------------- */
/*                                  用例                                       */
/* -------------------------------------------------------------------------- */

describe("等价性：同一命令，客户端执行器 vs 服务端执行器", () => {
  it("task.create：实体、changes、副作用完全一致", async () => {
    await expectEquivalent([
      {
        command: "task.create",
        input: {
          id: "task-eq-1",
          title: "交高数作业",
          quadrant: 1,
          dueAt: NOW + 3_600_000,
          tags: ["作业"],
          remindOffsets: [30],
        },
      },
    ]);
  });

  it("task.update：状态联动完成时间在两侧一致", async () => {
    await expectEquivalent([
      { command: "task.create", input: { id: "task-eq-1", title: "写周报" } },
      { command: "task.update", input: { id: "task-eq-1", status: "done", notes: "已完成" } },
    ]);
  });

  it("task.move：只给象限时的坐标换算两侧一致", async () => {
    await expectEquivalent([
      { command: "task.create", input: { id: "task-eq-1", title: "读论文", posX: 0.2, posY: 0.2 } },
      { command: "task.move", input: { id: "task-eq-1", quadrant: 3 } },
    ]);
  });

  it("task.complete：幂等重放时两侧都不产生新 changes", async () => {
    await expectEquivalent([
      { command: "task.create", input: { id: "task-eq-1", title: "打卡" } },
      { command: "task.complete", input: { id: "task-eq-1" } },
      { command: "task.complete", input: { id: "task-eq-1" } },
    ]);
  });

  it("task.delete：墓碑形态与 delete change 一致", async () => {
    await expectEquivalent([
      { command: "task.create", input: { id: "task-eq-1", title: "删掉它" } },
      { command: "task.delete", input: { id: "task-eq-1" } },
    ]);
  });

  it("capture.add → inbox.triage：收件箱行、任务字段与引用关系一致", async () => {
    await expectEquivalent([
      {
        command: "capture.add",
        input: { id: "inbox-eq-1", text: "明天下午3点 交高数作业 #作业", source: "ai" },
      },
      { command: "inbox.triage", input: { id: "inbox-eq-1", patch: { quadrant: 1 } } },
    ]);
  });

  it("course.addAssessment：assessment + task 一次落库，两侧字段与 changes 一致", async () => {
    await expectEquivalent([
      {
        command: "course.addAssessment",
        input: {
          courseName: "英语",
          title: "大作业",
          kind: "project",
          weight: 30,
          dueAt: new Date(2026, 11, 1, 23, 59, 59, 999).getTime(),
          taskSource: "ai",
        },
      },
    ]);
  });

  it("inbox.merge：合并后的原文、重新解析与软删除在两侧一致", async () => {
    await expectEquivalent([
      {
        command: "capture.add",
        input: { id: "inbox-eq-1", text: "明天 交作业 #作业", source: "manual" },
      },
      {
        command: "capture.add",
        input: { id: "inbox-eq-2", text: "周五 开会 在教三", source: "manual" },
      },
      { command: "inbox.merge", input: { ids: ["inbox-eq-1", "inbox-eq-2"] } },
    ]);
  });

  it("inbox.split：第一条沿用原 id、新建条目的解析在两侧一致", async () => {
    await expectEquivalent([
      {
        command: "capture.add",
        input: {
          id: "inbox-eq-1",
          text: "1. 明天 交作业 #作业\n2. 周五 开会 在教三",
          source: "hotkey",
        },
      },
      { command: "inbox.split", input: { id: "inbox-eq-1", mode: "numbering" } },
    ]);
  });

  it("inbox.retext：改原文后重新解析，两侧字段一致", async () => {
    await expectEquivalent([
      { command: "capture.add", input: { id: "inbox-eq-1", text: "旧的一句话", source: "manual" } },
      {
        command: "inbox.retext",
        input: { id: "inbox-eq-1", rawText: "明天下午3点 交作业 #作业" },
      },
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/*                            mindmap.move-nodes                              */
/* -------------------------------------------------------------------------- */

const MAP_ID = "map-eq-1";

function mindNodeRow(overrides: Record<string, unknown> = {}) {
  return {
    mapId: MAP_ID,
    parentId: null,
    text: "节点",
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    ...overrides,
  };
}

describe("等价性：mindmap.move-nodes（拖动 / 整理 / 撤销整理共用的批量写）", () => {
  it("批量拖动落点：坐标与 pinned 在两侧一致", async () => {
    await expectEquivalent(
      [
        {
          command: "mindmap.move-nodes",
          input: {
            mapId: MAP_ID,
            moves: [
              { id: "n-root", x: 120, y: 96, pinned: true },
              { id: "n-child", x: 336, y: 120, pinned: true },
            ],
          },
        },
      ],
      {
        mindNodes: [
          mindNodeRow({ id: "n-root", text: "根" }),
          mindNodeRow({ id: "n-child", parentId: "n-root", text: "子", sortIndex: 0 }),
        ],
      },
    );
  });

  it("撤销整理：pinned 一起回填（true → false 也原样写下去）", async () => {
    await expectEquivalent(
      [
        {
          command: "mindmap.move-nodes",
          input: {
            mapId: MAP_ID,
            moves: [
              { id: "n-root", x: 216, y: 96, pinned: false },
              { id: "n-child", x: 432, y: 96, pinned: false },
            ],
          },
        },
      ],
      {
        mindNodes: [
          mindNodeRow({ id: "n-root", text: "根", x: 216, y: 96, pinned: true }),
          mindNodeRow({
            id: "n-child",
            parentId: "n-root",
            text: "子",
            sortIndex: 0,
            x: 432,
            y: 96,
            pinned: true,
          }),
        ],
      },
    );
  });

  it("跨图写入被拒绝：两侧报同一个错误码，且不留下半条数据", async () => {
    const server = await createServer();
    await seedFixture(server, {
      mindNodes: [mindNodeRow({ id: "n-root", mapId: "map-other", text: "根" })],
    });
    const input = { mapId: MAP_ID, moves: [{ id: "n-root", x: 24, y: 24 }] };

    await expect(
      executeLocally("mindmap.move-nodes", input, { now: NOW, deviceId: DEVICE }),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      executeOnServer(
        { db: server.db, userId: USER, deviceId: DEVICE, now: NOW },
        "mindmap.move-nodes",
        input,
      ),
    ).rejects.toMatchObject({ code: "validation_error" });

    // 被拒绝的命令不能在两侧留下写入
    expect(await db.mindNodes.get("n-root")).toMatchObject({ x: 0, y: 0, pinned: false });
    expect(await db.outbox.count()).toBe(0);
    const rows = await server.db.all<{ payload: string }>(
      "SELECT payload FROM mind_nodes WHERE user_id = ?",
      [USER],
    );
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ x: 0, y: 0, pinned: false });
  });
});
