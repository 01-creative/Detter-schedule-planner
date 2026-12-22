import { uuidv7 } from "@detter/shared";
import type {
  Goal,
  MindMap,
  MindMapInput,
  MindNode,
  MindNodeInput,
  MindNodeKind,
  Task,
} from "@detter/shared";
import { executeCommand } from "@/commands/executor";
import { db } from "@/db";
import { deleteEntity, getEntity, saveEntity } from "@/db/repo";
import { layoutMindMap } from "./layout";
import { buildMindTree, subtreeIds, type MindTree } from "./tree";

/**
 * 导图的写操作。
 *
 * 与其它 feature 一样，全部走 `@/db/repo`：它会补齐 schema 默认值、维护
 * updatedAt/rev/deviceId，并在同一个事务里写 outbox。组件里不允许出现 db.mindNodes.put。
 *
 * 位置语义（P1「拖动语义统一」之后）：
 * - `pinned=false`：位置交给自动布局，x/y 只是上次留下的值，不参与渲染；
 * - `pinned=true` ：用 x/y 渲染，布局不再动它；
 * - 「固定」不再由 x/y 是否非 0 推断（固定在原点 (0,0) 也是合法的）。
 * - 批量移动（拖动 / 整理 / 撤销整理）走命令层 `mindmap.move-nodes`，一次事务写完。
 */

function toRow(value: object): Record<string, unknown> {
  return { ...value } as unknown as Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/*                                  思维导图                                    */
/* -------------------------------------------------------------------------- */

export interface CreateMapOptions {
  title: string;
  goalId?: string | null;
}

export function buildMapInput(options: CreateMapOptions, now: number = Date.now()): MindMapInput {
  return {
    id: uuidv7(now),
    title: options.title.trim().slice(0, 200) || "未命名导图",
    goalId: options.goalId ?? null,
    viewportX: 0,
    viewportY: 0,
    viewportZoom: 1,
    createdAt: now,
    updatedAt: now,
  };
}

export async function createMindMap(options: CreateMapOptions): Promise<MindMap> {
  const row = await saveEntity("mindMap", toRow(buildMapInput(options)));
  return row as unknown as MindMap;
}

export async function patchMindMap(map: MindMap, patch: Partial<MindMap>): Promise<MindMap> {
  const row = await saveEntity("mindMap", toRow({ ...map, ...patch }));
  return row as unknown as MindMap;
}

/**
 * 保存画布状态。
 *
 * viewportX / viewportY 存的是**视口中心的世界坐标**（不是像素偏移）：
 * 像素偏移只在保存时的窗口尺寸下成立，换设备打开就会整块偏出画布；
 * 存世界中心 + 缩放，任何尺寸下都能回到同一处。
 *
 * 调用方负责防抖（平移/缩放停下来 600ms 再落库），否则一次拖拽能写几十条 outbox。
 */
export function saveViewport(
  map: MindMap,
  viewport: { x: number; y: number; zoom: number },
): Promise<MindMap> {
  return patchMindMap(map, {
    viewportX: viewport.x,
    viewportY: viewport.y,
    viewportZoom: viewport.zoom,
  });
}

/** 删导图 = 先删节点再删自己，全部软删除，撤销在本 feature 之外不做（走同步也能恢复）。 */
export async function removeMindMap(map: MindMap): Promise<number> {
  const rows = await dbMindNodes(map.id);
  for (const node of rows) {
    await deleteEntity("mindNode", node.id);
  }
  await deleteEntity("mindMap", map.id);
  return rows.length;
}

/** 直接查表：删除整张图时用，读一次就够，不值得为它加 hook。 */
async function dbMindNodes(mapId: string): Promise<MindNode[]> {
  const rows = await db.mindNodes.where("mapId").equals(mapId).toArray();
  return rows.filter((row) => !row.deletedAt);
}

/* -------------------------------------------------------------------------- */
/*                                    节点                                      */
/* -------------------------------------------------------------------------- */

export interface CreateNodeOptions {
  mapId: string;
  parentId: string | null;
  text?: string;
  sortIndex?: number;
  /** 根节点直接子节点的显式左右侧；null/缺省走 sortIndex 奇偶 */
  side?: 1 | -1 | null;
  /** 新节点初始位置（仅 pinned 时由布局采用） */
  x?: number;
  y?: number;
  pinned?: boolean;
  /** 硬固定 / 软偏移 */
  locked?: boolean;
  offsetX?: number;
  offsetY?: number;
  notes?: string;
  estimateMin?: number | null;
  kind?: MindNodeKind;
  refId?: string | null;
  color?: string | null;
}

export const NEW_NODE_TEXT = "新节点";
export const DEFAULT_ROOT_TEXT = "新的目标";

export function buildNodeInput(
  options: CreateNodeOptions,
  now: number = Date.now(),
): MindNodeInput {
  return {
    id: uuidv7(now),
    mapId: options.mapId,
    parentId: options.parentId,
    text: options.text?.slice(0, 500) ?? NEW_NODE_TEXT,
    // 0/0 + pinned=false = 交给自动布局
    x: options.x ?? 0,
    y: options.y ?? 0,
    pinned: options.pinned ?? false,
    locked: options.locked ?? false,
    offsetX: options.offsetX ?? 0,
    offsetY: options.offsetY ?? 0,
    kind: options.kind ?? "idea",
    refId: options.refId ?? null,
    color: options.color ?? null,
    collapsed: false,
    sortIndex: options.sortIndex ?? 0,
    side: options.side ?? null,
    notes: options.notes ?? "",
    estimateMin: options.estimateMin ?? null,
    createdAt: now,
    updatedAt: now,
  };
}

export async function createNode(options: CreateNodeOptions): Promise<MindNode> {
  const row = await saveEntity("mindNode", toRow(buildNodeInput(options)));
  return row as unknown as MindNode;
}

export async function patchNode(node: MindNode, patch: Partial<MindNode>): Promise<MindNode> {
  const row = await saveEntity("mindNode", toRow({ ...node, ...patch }));
  return row as unknown as MindNode;
}

export function renameNode(node: MindNode, text: string): Promise<MindNode> {
  const next = text.trim().slice(0, 500);
  return patchNode(node, { text: next.length > 0 ? next : NEW_NODE_TEXT });
}

export function setNodeCollapsed(node: MindNode, collapsed: boolean): Promise<MindNode> {
  return patchNode(node, { collapsed });
}

export function setNodeColor(node: MindNode, color: string | null): Promise<MindNode> {
  return patchNode(node, { color });
}

/** 旧版「拖动过」节点（含缺少 pinned 字段的原始行）；对齐时不能覆盖它的绝对位置。 */
function isLegacyPinnedNode(node: Pick<MindNode, "pinned" | "locked" | "x" | "y">): boolean {
  if (node.locked) return false;
  if (node.pinned === true) return true;
  return node.pinned === undefined && (node.x !== 0 || node.y !== 0);
}

/** 单个节点显式硬固定：落点写进 x/y 并 locked=true（批量场景走 moveNodes）。 */
export function pinNode(node: MindNode, x: number, y: number): Promise<MindNode> {
  return patchNode(node, {
    x: Math.round(x),
    y: Math.round(y),
    pinned: true,
    locked: true,
  });
}

/** 批量移动的落点：拖动、整理、撤销整理都产出这个形状。 */
export interface NodeMove {
  id: string;
  x: number;
  y: number;
  /** 旧快照字段（拖动/整理计划仍会产出）；硬固定以节点当前 locked 为准 */
  pinned: boolean;
  locked?: boolean;
  offsetX?: number;
  offsetY?: number;
  side?: 1 | -1 | null;
  parentId?: string | null;
  sortIndex?: number;
}

/**
 * 批量移动节点（走命令层）。
 *
 * 为什么批量必须是一条命令：一次 Shift 拖动可能动整棵子树，一次整理动全图，
 * 逐条写会产生几十个事务、几十条 outbox，中途失败就是半张图错位；
 * 一条命令 = 一个 plan = 一次事务，撤销也只需要把同一批 id 写回旧值。
 */
export async function moveNodes(mapId: string, moves: readonly NodeMove[]) {
  if (moves.length === 0) return;
  const rows = await db.mindNodes.where("mapId").equals(mapId).toArray();
  const alive = rows.filter((row) => !row.deletedAt);
  const byId = new Map(alive.map((node) => [node.id, node]));
  const moveById = new Map(moves.map((move) => [move.id, move]));

  // 先按「结构变更后」的树计算自动布局基准，再把落点换算成软偏移
  const modified = alive.map((node) => {
    const move = moveById.get(node.id);
    if (!move) return node;
    return {
      ...node,
      ...(move.side !== undefined ? { side: move.side } : {}),
      ...(move.parentId !== undefined ? { parentId: move.parentId } : {}),
      ...(move.sortIndex !== undefined ? { sortIndex: move.sortIndex } : {}),
    };
  });
  const base = layoutMindMap(modified, { structuralOnly: true });

  const payload = moves.map((move) => {
    const node = byId.get(move.id);
    // 硬固定以「节点当前状态」为准：撤销整理时不能用旧快照把后来解锁的节点重新锁上
    const hard = node?.locked === true;
    const baseNode = base.byId.get(move.id);
    const patch: Record<string, unknown> = {
      id: move.id,
      x: Math.round(move.x),
      y: Math.round(move.y),
      pinned: hard,
      locked: hard,
    };
    if (!hard) {
      patch.offsetX = baseNode ? Math.round(move.x - baseNode.baseX) : 0;
      patch.offsetY = baseNode ? Math.round(move.y - baseNode.baseY) : 0;
    }
    if (move.side !== undefined) patch.side = move.side;
    if (move.parentId !== undefined) patch.parentId = move.parentId;
    if (move.sortIndex !== undefined) patch.sortIndex = move.sortIndex;
    return patch;
  });

  return executeCommand("mindmap.move-nodes", { mapId, moves: payload });
}

/**
 * 新建子/兄弟节点后，把同一父节点下的兄弟分支对齐到父节点当前的偏移。
 *
 * 自动布局的基准坐标里，父节点本来就居中于子节点；只要所有直接子节点使用同一个
 * 偏移（父节点的偏移），实际画面里父节点也居中于子节点。这里只改 offset，
 * 硬固定的节点保持不动。
 */
export async function alignChildrenToParent(mapId: string, parentId: string): Promise<void> {
  const rows = await db.mindNodes.where("mapId").equals(mapId).toArray();
  const alive = rows.filter((row) => !row.deletedAt);
  const tree = buildMindTree(alive);
  const layout = layoutMindMap(alive);
  const parent = layout.byId.get(parentId);
  if (!parent) return;
  const parentDelta = { x: parent.x - parent.baseX, y: parent.y - parent.baseY };
  const children = tree.childrenOf.get(parentId) ?? [];
  const moves: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const childId of children) {
    const child = tree.byId.get(childId);
    if (!child || child.locked || isLegacyPinnedNode(child)) continue;
    const dx = parentDelta.x - (child.offsetX ?? 0);
    const dy = parentDelta.y - (child.offsetY ?? 0);
    if (dx === 0 && dy === 0) continue;
    for (const id of subtreeIds(tree, childId)) {
      const node = tree.byId.get(id);
      if (!node || node.locked || isLegacyPinnedNode(node) || seen.has(id)) continue;
      seen.add(id);
      moves.push({
        id,
        x: node.x,
        y: node.y,
        pinned: false,
        locked: false,
        offsetX: (node.offsetX ?? 0) + dx,
        offsetY: (node.offsetY ?? 0) + dy,
      });
    }
  }
  if (moves.length === 0) return;
  await executeCommand("mindmap.move-nodes", { mapId, moves });
}

/** 删除节点及其整棵子树，返回被删掉的快照（用于撤销）。 */
export async function deleteSubtree(tree: MindTree, nodeId: string): Promise<MindNode[]> {
  const ids = subtreeIds(tree, nodeId);
  const snapshots: MindNode[] = [];
  for (const id of ids) {
    const node = tree.byId.get(id);
    if (!node) continue;
    const removed = await deleteEntity("mindNode", id);
    if (removed) snapshots.push(node);
  }
  return snapshots;
}

/** 按 id 重新删除（重做「删除节点」用，不依赖当前布局树）。 */
export async function deleteNodes(ids: readonly string[]): Promise<void> {
  for (const id of ids) await deleteEntity("mindNode", id);
}

/** 撤销删除：按原 id 写回，createdAt 由仓储沿用墓碑上的值，父子关系原样恢复。 */
export async function restoreNodes(snapshots: readonly MindNode[]): Promise<void> {
  for (const node of snapshots) {
    await saveEntity("mindNode", toRow({ ...node, deletedAt: null }));
  }
}

/* -------------------------------------------------------------------------- */
/*                              与任务 / 目标的联动                              */
/* -------------------------------------------------------------------------- */

export interface ConvertResult {
  task: Task;
  node: MindNode;
}

/**
 * 节点 → 任务。
 *
 * 任务进 Q2（重要不紧急）是产品取向：从目标拆出来的事默认是「该安排时间」的，
 * 而不是「马上做」。goalId 沿用导图的目标，这样四象限里它能挂回同一条目标线。
 */
export async function convertNodeToTask(
  node: MindNode,
  goalId: string | null,
): Promise<ConvertResult> {
  const now = Date.now();
  const taskRow = await saveEntity(
    "task",
    toRow({
      id: uuidv7(now),
      title: (node.text || "未命名任务").slice(0, 500),
      notes: "",
      status: "todo",
      quadrant: 2,
      manualQuadrant: true,
      goalId,
      source: "goal",
      createdAt: now,
      updatedAt: now,
    }),
  );
  const task = taskRow as unknown as Task;
  const updated = await patchNode(node, { kind: "task", refId: task.id });
  return { task, node: updated };
}

/** 节点上的勾选框：直接改任务完成态，节点通过 liveQuery 立刻变灰。 */
export async function setLinkedTaskDone(taskId: string, done: boolean): Promise<Task | null> {
  const row = await getEntity("task", taskId);
  if (!row) return null;
  const task = row as unknown as Task;
  const next = await saveEntity(
    "task",
    toRow({
      ...task,
      status: done ? "done" : "todo",
      completedAt: done ? Date.now() : null,
    }),
  );
  return next as unknown as Task;
}

/** 沿着祖先链找第一个「目标节点」的 refId：转任务时用它补 goalId。 */
export function resolveGoalId(tree: MindTree, nodeId: string): string | null {
  let cursor: string | null = nodeId;
  let guard = 0;
  while (cursor && guard < 10_000) {
    const node = tree.byId.get(cursor);
    if (!node) return null;
    if (node.kind === "goal" && node.refId) return node.refId;
    cursor = tree.parentOf.get(cursor) ?? null;
    guard += 1;
  }
  return null;
}

export interface GenerateFromGoalResult {
  map: MindMap;
  root: MindNode;
  children: MindNode[];
}

/**
 * 「从目标生成」：根 = 目标，第一层 = 该目标下的任务（最多 12 个）。
 *
 * 上限 12 不是随便定的：目标下挂几十个任务时，全铺开只会得到一张读不出结构的图；
 * 12 个大致对应「一眼能扫完」的屏幕高度。
 */
export async function generateFromGoal(
  goal: Goal,
  tasks: readonly Task[],
): Promise<GenerateFromGoalResult> {
  const map = await createMindMap({ title: goal.title, goalId: goal.id });
  const root = await createNode({
    mapId: map.id,
    parentId: null,
    text: goal.title,
    kind: "goal",
    refId: goal.id,
    sortIndex: 0,
  });

  const picked = [...tasks]
    .filter((task) => task.goalId === goal.id && !task.deletedAt && task.status !== "dropped")
    .sort((a, b) => a.sortIndex - b.sortIndex || a.createdAt - b.createdAt)
    .slice(0, 12);

  const children: MindNode[] = [];
  for (let index = 0; index < picked.length; index += 1) {
    const task = picked[index]!;
    const child = await createNode({
      mapId: map.id,
      parentId: root.id,
      text: task.title,
      kind: "task",
      refId: task.id,
      sortIndex: index,
    });
    children.push(child);
  }

  return { map, root, children };
}

/** 新建空导图：一张图 + 一个根节点（根节点直接进入编辑态）。 */
export async function createEmptyMindMap(title: string): Promise<{ map: MindMap; root: MindNode }> {
  const map = await createMindMap({ title });
  const root = await createNode({
    mapId: map.id,
    parentId: null,
    text: title.trim() || DEFAULT_ROOT_TEXT,
    sortIndex: 0,
  });
  return { map, root };
}
