import { z } from "zod";
import {
  CaptureSourceSchema,
  ParsedDraftSchema,
  QuadrantSchema,
  type ParsedDraft,
} from "../entities.ts";
import { parseQuickCapture, splitCaptureText } from "../nlp.ts";
import {
  CommandError,
  defineCommand,
  requireAlive,
  type CommandContext,
  type CommandPlan,
  type CommandRead,
  type Effect,
} from "./plan.ts";

/**
 * 捕获 / 收件箱命令。
 *
 * 这两个动作是「人的入口」与「AI 的入口」唯一交汇的地方：
 * 手输（capture.add）与 MCP 的 capture 工具写出的收件箱行必须一模一样，
 * 分诊（inbox.triage）在 UI 与 MCP 之间也必须产出同一条任务。
 *
 * 解析器来自 `@detter/shared/nlp`（与前端离线解析同一套），因此命令里不需要
 * 任何「AI 专用的解析分支」——这正是本次改造要消灭的那类漂移。
 */

/* -------------------------------------------------------------------------- */
/*                                 capture.add                                 */
/* -------------------------------------------------------------------------- */

/**
 * 存活目标 → 解析器需要的 { id, title } 列表。
 *
 * 归档/结束的目标不参与匹配，否则解析器会把新记录挂到已经收尾的目标上。
 * capture.add 与三个收件箱写命令都必须用同一份列表，否则同一条原文在不同命令里
 * 会解析出不同的 @目标。
 */
function activeGoalRefs(ctx: CommandContext): Array<{ id: string; title: string }> {
  return ctx.snapshot
    .list("goal")
    .filter((goal) => goal.deletedAt === null || goal.deletedAt === undefined)
    .filter((goal) => goal.status !== "archived" && goal.status !== "done")
    .map((goal) => ({ id: String(goal.id), title: String(goal.title) }))
    .filter((goal) => goal.id.length > 0 && goal.title.length > 0);
}

/** 收件箱写命令共用的解析入口：同一套解析器、同一份目标列表、同一个时钟。 */
function parseForInbox(ctx: CommandContext, text: string): ParsedDraft {
  return parseQuickCapture(text, { now: ctx.now, goals: activeGoalRefs(ctx) });
}

export const captureAdd = defineCommand({
  name: "capture.add",
  summary: "把一句话快速收进收件箱；只解析、不直接建任务。",
  input: z.object({
    /** 一句话原文；解析只是建议，不直接落成任务 */
    text: z.string().min(1).max(4000),
    source: CaptureSourceSchema.default("manual"),
    /** 客户端离线时已经解析过的草稿；不传则用同一套解析器现场解析 */
    draft: ParsedDraftSchema.optional(),
    /** 允许调用方自带 id（幂等重放） */
    id: z.string().min(1).optional(),
  }),
  reads: () => [{ entity: "goal", all: true }],
  plan(input, ctx): CommandPlan {
    const text = input.text.trim();
    if (text.length === 0) throw CommandError.validation("text 不能为空", "text");

    const id = input.id ?? ctx.newId();
    const goals = activeGoalRefs(ctx);

    const parsed = input.draft ?? parseQuickCapture(text, { now: ctx.now, goals });

    return {
      ops: [
        {
          kind: "create",
          entity: "inbox",
          id,
          data: {
            rawText: text,
            source: input.source,
            status: "pending",
            parsed,
            taskId: null,
            capturedAt: ctx.now,
          },
        },
      ],
      effects: [],
    };
  },
});

/* -------------------------------------------------------------------------- */
/*                                inbox.triage                                 */
/* -------------------------------------------------------------------------- */

/** 分诊时可覆盖的字段（对应 UI 的分诊面板与 MCP 的 patch 参数）。 */
const triagePatch = z.object({
  title: z.string().max(500).optional(),
  notes: z.string().optional(),
  quadrant: QuadrantSchema.optional(),
  manualQuadrant: z.boolean().optional(),
  startAt: z.number().int().nullable().optional(),
  endAt: z.number().int().nullable().optional(),
  dueAt: z.number().int().nullable().optional(),
  allDay: z.boolean().optional(),
  location: z.string().optional(),
  tags: z.array(z.string()).optional(),
  goalId: z.string().nullable().optional(),
  rrule: z.string().nullable().optional(),
  /** 预计时长（分钟）；写入 task.estimateMin */
  durationMin: z.number().int().min(0).nullable().optional(),
  /** 新任务默认提前多少分钟提醒；不传则用实体默认值 [0] */
  remindOffsetMin: z.number().int().min(0).optional(),
});

export type TriagePatch = z.infer<typeof triagePatch>;

/**
 * 解析结果 + 用户修正 → 新任务的字段。
 *
 * 纯函数、导出给 UI 复用：分诊面板的预览与真正落库用的是同一份映射。
 * 语义与改造前的 `buildTaskPayload` 一致（原文与标题不同时把原文留在备注里），
 * 因此从收件箱建出来的任务不会因为「换了实现」而变样。
 */
export function buildTriageTaskData(
  parsed: ParsedDraft | null,
  rawText: string,
  patch: TriagePatch = {},
): Record<string, unknown> {
  const raw = (rawText ?? "").trim();
  const title = (patch.title ?? parsed?.title ?? raw).trim() || raw || "未命名的记录";

  const data: Record<string, unknown> = {
    title,
    // 原文和标题不一致时把原文留在备注里：分诊之后仍然找得到「我原来是怎么写的」
    notes: patch.notes ?? (raw && raw !== title ? raw : ""),
    kind: "task",
    status: "todo",
    quadrant: patch.quadrant ?? parsed?.quadrantGuess ?? 2,
    manualQuadrant: patch.manualQuadrant ?? false,
    startAt: patch.startAt !== undefined ? patch.startAt : (parsed?.startAt ?? null),
    endAt: patch.endAt !== undefined ? patch.endAt : (parsed?.endAt ?? null),
    allDay: patch.allDay ?? parsed?.allDay ?? false,
    dueAt: patch.dueAt !== undefined ? patch.dueAt : (parsed?.dueAt ?? null),
    location: patch.location ?? parsed?.location ?? "",
    tags: patch.tags ?? parsed?.tags ?? [],
    estimateMin:
      patch.durationMin !== undefined ? patch.durationMin : (parsed?.durationMin ?? null),
    goalId: patch.goalId !== undefined ? patch.goalId : (parsed?.goalId ?? null),
    rrule: patch.rrule !== undefined ? patch.rrule : (parsed?.rrule ?? null),
    source: "capture",
  };

  if (patch.remindOffsetMin !== undefined) data.remindOffsets = [patch.remindOffsetMin];
  return data;
}

function asDraft(value: unknown): ParsedDraft | null {
  if (typeof value !== "object" || value === null) return null;
  const parsed = ParsedDraftSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const inboxTriage = defineCommand({
  name: "inbox.triage",
  summary: "把收件箱条目分诊成任务；解析结果作默认值，patch 可覆盖。",
  input: z.object({
    id: z.string().min(1),
    patch: triagePatch.default({}),
  }),
  reads: (input) => [{ entity: "inbox", id: input.id }],
  plan(input, ctx): CommandPlan {
    const item = requireAlive(ctx, "inbox", input.id, "收件箱条目不存在");
    if (item.status === "triaged") {
      throw CommandError.invalidState("该条目已经分诊过");
    }

    const patch = input.patch;
    const data = buildTriageTaskData(
      asDraft(item.parsed),
      typeof item.rawText === "string" ? item.rawText : "",
      patch,
    );
    // 象限锁定：分诊面板显式给了象限就是人工决定，之后不再由坐标推导
    if (patch.quadrant !== undefined && patch.manualQuadrant === undefined) {
      data.manualQuadrant = true;
    }

    const taskId = ctx.newId();
    const effects: Effect[] = [];
    const baseAt =
      typeof data.startAt === "number"
        ? data.startAt
        : typeof data.dueAt === "number"
          ? data.dueAt
          : null;
    if (baseAt !== null) {
      effects.push({
        kind: "reminder.schedule",
        taskId,
        offsets: [patch.remindOffsetMin ?? 0],
        baseAt,
      });
    }

    return {
      ops: [
        { kind: "create", entity: "task", id: taskId, data },
        { kind: "patch", entity: "inbox", id: input.id, data: { status: "triaged", taskId } },
      ],
      effects,
    };
  },
});

/* -------------------------------------------------------------------------- */
/*                    inbox.merge / inbox.split / inbox.retext                  */
/* -------------------------------------------------------------------------- */

/**
 * 收件箱的**手工调整**命令。
 *
 * 用户的原话是「基本没法调整，比较烦」：粘贴进来被拆成一堆、拆错了也没法合回去。
 * 这三个命令补上「合并 / 拆分 / 改原文」，并且和 capture.add 一样：
 * 客户端执行器与服务端执行器跑同一份 plan，UI 与 MCP 得到的数据形状完全一致。
 *
 * 三条共同的约定：
 *   - 只动 `status = "pending"` 的条目（合并/拆分），已分诊的条目背后挂着任务，
 *     改它的原文会让人分不清「任务是从哪句话来的」；改原文（retext）例外，允许随时改。
 *   - 写进 `rawText` 的永远是**用户看得到的文本**，派生字段全部重新解析，
 *     不保留任何「旧解析 + 新原文」的混合态。
 *   - 命令只管数据形状，撤销由 UI 用操作前的快照做（见 InboxBoard）。
 */

/** 拆分方式：按行（每个换行一条）/ 按编号（识别 1. / 一、 / - / • 这类清单）。 */
export const SPLIT_MODES = ["lines", "numbering"] as const;
export type SplitMode = (typeof SPLIT_MODES)[number];

/**
 * 重解析时可以「沿用旧值」的字段类别。
 *
 * 默认只留 `goal`：`@目标` 是用户从列表里挑的绑定关系，不是句子里一定能再解析出来的
 * 文本，改个字就掉绑定最让人恼火。时间/标签/地点则相反 —— 用户把「明天」删掉，
 * 就是真的不想再要这个时间，沿用旧值会造出「改了原文却还留着旧时间」的鬼影数据。
 * 需要更保守的调用方（例如 MCP 批量改文本）可以显式传 keepFields。
 */
export const RETEXT_KEEP_FIELDS = [
  "goal",
  "time",
  "duration",
  "tags",
  "location",
  "quadrant",
] as const;
export type RetextKeepField = (typeof RETEXT_KEEP_FIELDS)[number];

export const DEFAULT_RETEXT_KEEP: RetextKeepField[] = ["goal"];

/**
 * 旧草稿 + 新解析 → 最终草稿。纯函数。
 *
 * `keep` 里的字段在「新文本没有解析出值」时沿用旧值；新文本解析出来的永远优先。
 */
export function mergeReparsed(
  previous: ParsedDraft | null,
  next: ParsedDraft,
  keep: readonly RetextKeepField[] = DEFAULT_RETEXT_KEEP,
): ParsedDraft {
  const merged: ParsedDraft = { ...next, tags: [...next.tags], matches: [...next.matches] };
  if (!previous) return merged;

  if (keep.includes("time") && next.startAt === null && previous.startAt !== null) {
    merged.startAt = previous.startAt;
    merged.endAt = previous.endAt;
    merged.dueAt = previous.dueAt;
    merged.allDay = previous.allDay;
  }
  if (keep.includes("duration") && next.durationMin === null && previous.durationMin !== null) {
    merged.durationMin = previous.durationMin;
  }
  if (keep.includes("tags") && next.tags.length === 0 && previous.tags.length > 0) {
    merged.tags = [...previous.tags];
  }
  if (keep.includes("location") && next.location.length === 0 && previous.location.length > 0) {
    merged.location = previous.location;
  }
  if (
    keep.includes("goal") &&
    next.goalId === null &&
    next.goalTitle === null &&
    (previous.goalId !== null || previous.goalTitle !== null)
  ) {
    merged.goalId = previous.goalId;
    merged.goalTitle = previous.goalTitle;
  }
  // 象限建议只有在「新文本没有显式 !N 标记」时才沿用，否则用户的显式指定会被旧值压掉
  if (
    keep.includes("quadrant") &&
    previous.quadrantGuess !== null &&
    !next.matches.some((match) => match.kind === "quadrant")
  ) {
    merged.quadrantGuess = previous.quadrantGuess;
  }
  return merged;
}

/** 收件箱条目的写命令都要：「活着」+「还没分诊」。 */
function requirePendingItem(
  ctx: CommandContext,
  id: string,
  action: string,
): Readonly<Record<string, unknown>> {
  const item = requireAlive(ctx, "inbox", id, "收件箱条目不存在");
  if (item.status !== "pending") {
    throw CommandError.invalidState(`这条已经处理过了，不能再${action}`, "id");
  }
  return item;
}

function rawTextOf(item: Readonly<Record<string, unknown>>): string {
  return typeof item.rawText === "string" ? item.rawText : "";
}

export const inboxMerge = defineCommand({
  name: "inbox.merge",
  summary: "把多条收件箱条目合并成一条：按记录时间拼接原文，重新解析，标题取最早那条。",
  input: z.object({
    /**
     * 要合并的条目 id。顺序不决定结果：合并**按记录时间升序**（先记的在前），
     * 同一毫秒按 id 排。传进来的顺序只用于去重。
     */
    ids: z.array(z.string().min(1)).min(2).max(50),
  }),
  reads: (input): readonly CommandRead[] => [
    ...input.ids.map((id) => ({ entity: "inbox" as const, id })),
    { entity: "goal", all: true },
  ],
  plan(input, ctx): CommandPlan {
    const ids = [...new Set(input.ids)];
    if (ids.length < 2) throw CommandError.validation("至少要选两条才能合并", "ids");

    const items = ids.map((id) => requirePendingItem(ctx, id, "合并"));
    // 「原顺序」= 记录顺序：先收进来的在前。同一毫秒用 id 兜底（uuidv7 与时间同序），
    // 这样两端执行器的结果一致，不依赖调用方传了什么顺序。
    const ordered = [...items].sort((left, right) => {
      const delta = Number(left.capturedAt ?? 0) - Number(right.capturedAt ?? 0);
      return delta !== 0 ? delta : String(left.id).localeCompare(String(right.id));
    });

    const first = ordered[0]!;
    const rawText = ordered.map(rawTextOf).join("\n");
    const parsed = parseForInbox(ctx, rawText);

    // 标题取第一条（用户最先写下的那句），其余字段用合并后的文本重新解析
    const firstDraft = asDraft(first.parsed);
    const firstTitle =
      (firstDraft?.title ?? "").trim() || rawTextOf(first).split("\n")[0]?.trim() || parsed.title;
    parsed.title = firstTitle;

    return {
      ops: [
        {
          kind: "patch",
          entity: "inbox",
          id: String(first.id),
          // 合并出来的条目留在原来的位置上（时间、来源都不动），只换原文与解析结果
          data: { rawText, parsed, status: "pending", taskId: null },
        },
        ...ordered
          .slice(1)
          .map((item) => ({
            kind: "delete" as const,
            entity: "inbox" as const,
            id: String(item.id),
          })),
      ],
      effects: [],
    };
  },
});

export const inboxSplit = defineCommand({
  name: "inbox.split",
  summary: "把一条多行记录拆成多条：按行或按编号切分，第一条沿用原条目 id。",
  input: z.object({
    id: z.string().min(1),
    /** lines = 每个非空行一条；numbering = 按 1. / 一、 / - / • 等清单编号切，编号项内部的多行算同一条 */
    mode: z.enum(SPLIT_MODES).default("numbering"),
  }),
  reads: (input): readonly CommandRead[] => [
    { entity: "inbox", id: input.id },
    { entity: "goal", all: true },
  ],
  plan(input, ctx): CommandPlan {
    const item = requirePendingItem(ctx, input.id, "拆分");
    const rawText = rawTextOf(item);

    const pieces = input.mode === "numbering" ? splitCaptureText(rawText) : splitLines(rawText);
    if (pieces.length < 2) {
      throw CommandError.invalidState(
        input.mode === "numbering" ? "这条里没有可拆分的编号" : "这条只有一行，拆不开",
        "id",
      );
    }

    const [head, ...rest] = pieces as [string, ...string[]];
    const source = typeof item.source === "string" ? item.source : "manual";

    return {
      ops: [
        {
          // 第一条沿用原 id：分诊时不会因为「拆了一下」就变成另一条记录
          kind: "patch",
          entity: "inbox",
          id: input.id,
          data: {
            rawText: head,
            parsed: parseForInbox(ctx, head),
            status: "pending",
            taskId: null,
          },
        },
        ...rest.map((piece) => ({
          kind: "create" as const,
          entity: "inbox" as const,
          id: ctx.newId(),
          data: {
            rawText: piece,
            source,
            status: "pending",
            parsed: parseForInbox(ctx, piece),
            taskId: null,
            capturedAt: ctx.now,
          },
        })),
      ],
      effects: [],
    };
  },
});

export const inboxRetext = defineCommand({
  name: "inbox.retext",
  summary: "就地改一条收件箱记录的原文并重新解析；可指定沿用哪些已填字段。",
  input: z.object({
    id: z.string().min(1),
    rawText: z.string().min(1).max(4000),
    /** 新原文里解析不出来的字段是否沿用旧值；默认只沿用 @目标 绑定 */
    keepFields: z.array(z.enum(RETEXT_KEEP_FIELDS)).default(DEFAULT_RETEXT_KEEP),
  }),
  reads: (input): readonly CommandRead[] => [
    // 要读旧草稿（沿用 @目标 等字段）与要改的这一条本身
    { entity: "inbox", id: input.id },
    { entity: "goal", all: true },
  ],
  plan(input, ctx): CommandPlan {
    // 已分诊/归档的条目也允许改原文：只是文字，不影响背后已经建好的任务
    const item = requireAlive(ctx, "inbox", input.id, "收件箱条目不存在");
    const text = input.rawText.trim();
    if (text.length === 0) throw CommandError.validation("原文不能为空", "rawText");

    const parsed = mergeReparsed(asDraft(item.parsed), parseForInbox(ctx, text), input.keepFields);

    return {
      ops: [{ kind: "patch", entity: "inbox", id: input.id, data: { rawText: text, parsed } }],
      effects: [],
    };
  },
});

/** 按行拆分：每个非空行一条，行内文本原样保留（编号也跟着留着）。 */
function splitLines(raw: string): string[] {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
