import { z } from "zod";
import { normalizeTagList } from "./tags.ts";

/**
 * Detter 领域模型（唯一事实来源）。
 *
 * 前后端、同步协议、AI 接口全部以本文件的 zod schema 为准。
 * 修改本文件 = 修改契约，必须同步更新 docs/architecture/01-DATA-MODEL.md。
 *
 * 通用约定：
 * - 所有时间戳为「毫秒整数」，语义为本地时间；
 * - 所有同步实体都带 id / createdAt / updatedAt / rev / deletedAt / deviceId；
 * - 删除一律软删除（deletedAt 置为时间戳），保证离线设备能收到墓碑并干净地删掉本地数据。
 */

/* -------------------------------------------------------------------------- */
/*                                 基础类型                                    */
/* -------------------------------------------------------------------------- */

export const QUADRANTS = [1, 2, 3, 4] as const;
export type Quadrant = (typeof QUADRANTS)[number];
export const QuadrantSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);

export const TASK_KINDS = ["task", "event"] as const;
export const TaskKindSchema = z.enum(TASK_KINDS);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const TASK_STATUSES = ["inbox", "todo", "doing", "done", "dropped"] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TASK_SOURCES = ["manual", "capture", "ai", "import", "goal", "template"] as const;
export const TaskSourceSchema = z.enum(TASK_SOURCES);
export type TaskSource = z.infer<typeof TaskSourceSchema>;

export const GOAL_KINDS = ["once", "recurring", "template"] as const;
export const GoalKindSchema = z.enum(GOAL_KINDS);
export type GoalKind = z.infer<typeof GoalKindSchema>;

export const GOAL_STATUSES = ["active", "paused", "done", "archived"] as const;
export const GoalStatusSchema = z.enum(GOAL_STATUSES);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;

export const HORIZONS = ["none", "week", "month", "quarter", "year"] as const;
export const HorizonSchema = z.enum(HORIZONS);
export type Horizon = z.infer<typeof HorizonSchema>;

export const CAPTURE_SOURCES = ["hotkey", "share", "mobile", "ai", "api", "manual"] as const;
export const CaptureSourceSchema = z.enum(CAPTURE_SOURCES);
export type CaptureSource = z.infer<typeof CaptureSourceSchema>;

export const INBOX_STATUSES = ["pending", "triaged", "archived"] as const;
export const InboxStatusSchema = z.enum(INBOX_STATUSES);
export type InboxStatus = z.infer<typeof InboxStatusSchema>;

export const OKR_PERIODS = ["week", "month", "quarter", "year"] as const;
export const OkrPeriodSchema = z.enum(OKR_PERIODS);
export type OkrPeriod = z.infer<typeof OkrPeriodSchema>;

export const KR_METRIC_TYPES = ["percent", "number", "boolean", "milestone"] as const;
export const KrMetricTypeSchema = z.enum(KR_METRIC_TYPES);
export type KrMetricType = z.infer<typeof KrMetricTypeSchema>;

export const KPI_PERIODS = ["day", "week", "month"] as const;
export const KpiPeriodSchema = z.enum(KPI_PERIODS);
export type KpiPeriod = z.infer<typeof KpiPeriodSchema>;

export const KPI_AGGREGATIONS = ["sum", "count", "max", "avg", "last"] as const;
export const KpiAggregationSchema = z.enum(KPI_AGGREGATIONS);
export type KpiAggregation = z.infer<typeof KpiAggregationSchema>;

export const KPI_AUTO_SOURCES = ["pomodoro_min", "focus_sessions", "tasks_done"] as const;
export const KpiAutoSourceSchema = z.enum(KPI_AUTO_SOURCES);
export type KpiAutoSource = z.infer<typeof KpiAutoSourceSchema>;

export const POMODORO_KINDS = ["focus", "short_break", "long_break"] as const;
export const PomodoroKindSchema = z.enum(POMODORO_KINDS);
export type PomodoroKind = z.infer<typeof PomodoroKindSchema>;

/**
 * 四象限平面显示时间（相对日期规则）。
 *
 * anchor 是时间锚点，offsetDays 是相对锚点当天的天数：
 * - 显示规则：offsetDays=0 表示锚点当天 00:00 开始显示，-1 表示提前一天；
 * - 隐藏规则：offsetDays=0 表示锚点当天结束后隐藏，1 表示延后一天结束。
 *
 * `occurrence` 用于「日程当天显示」：普通任务取 startAt ?? dueAt ?? createdAt，
 * 重复任务按每一次发生（rrule）分别计算，默认形成「当天显示、当天结束后隐藏」的窗口。
 */
export const PLANE_RULE_ANCHORS = ["start", "due", "created", "completed", "occurrence"] as const;
export const PlaneRuleAnchorSchema = z.enum(PLANE_RULE_ANCHORS);
export type PlaneRuleAnchor = z.infer<typeof PlaneRuleAnchorSchema>;

export const PlaneVisibilityRuleSchema = z.object({
  anchor: PlaneRuleAnchorSchema,
  offsetDays: z.number().int().min(-3650).max(3650),
});
export type PlaneVisibilityRule = z.infer<typeof PlaneVisibilityRuleSchema>;

export const MIND_NODE_KINDS = ["idea", "goal", "task", "kr", "note"] as const;
export const MindNodeKindSchema = z.enum(MIND_NODE_KINDS);
export type MindNodeKind = z.infer<typeof MindNodeKindSchema>;

/* -------------------------------------------------------------------------- */
/*                                 同步基座                                    */
/* -------------------------------------------------------------------------- */

/** 所有可同步实体的公共字段。 */
export const baseEntityShape = {
  id: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  /** 软删除时间；null 表示存活 */
  deletedAt: z.number().int().nonnegative().nullable().default(null),
  /** 乐观并发版本号，由服务端递增 */
  rev: z.number().int().nonnegative().default(0),
  /** 最后一次写入的设备 ID，用于冲突判定与排查 */
  deviceId: z.string().default(""),
};

export const BaseEntitySchema = z.object(baseEntityShape);
export type BaseEntity = z.infer<typeof BaseEntitySchema>;

/* -------------------------------------------------------------------------- */
/*                                   Task                                      */
/* -------------------------------------------------------------------------- */

export const ChecklistItemSchema = z.object({
  id: z.string(),
  text: z.string(),
  done: z.boolean().default(false),
});
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

/**
 * Task 同时承担「待办」与「日程事件」两种角色：
 * - kind = "task" ：有完成态，进四象限 / 收件箱；
 * - kind = "event"：时间块（上课、会议、出行），到点即算过去，不要求打卡；
 * 二者共享时间字段与重复规则，因此日历和四象限可以用同一套数据。
 */
export const TaskSchema = z.object({
  ...baseEntityShape,
  title: z.string().min(1).max(500),
  notes: z.string().default(""),
  /**
   * 人类可读的任务编号（T-1、T-2 …），每个用户一条独立序列。
   *
   * 为什么需要它：四象限里每个点长得都差不多，跟 AI 说话时没法指认
   * 「那个大学物理实验作业」到底是哪一个；自增号是最容易说出口的。
   * 0 表示「服务端还没分配」（离线新建、尚未同步）；界面显示 T-? 直到拿到号。
   * 分配在服务端写入时做，客户端不自增，避免两台设备同时新建撞号。
   */
  seq: z.number().int().nonnegative().default(0),
  /**
   * 这条任务自己的颜色（HEX）。null = 跟随所属目标；目标也没有时 UI 用默认灰。
   *
   * 为什么放在 Task 而不是只靠 Goal：平面上每个点都要能单独上色——
   * 右键新建的点往往没有目标，但它同样必须能从右栏改颜色。
   */
  color: z.string().nullable().default(null),
  kind: TaskKindSchema.default("task"),
  status: TaskStatusSchema.default("todo"),
  /** 派生字段：保存时由 posX/posY 推导；筛选、统计、接口仍读它 */
  quadrant: QuadrantSchema.default(2),
  /** 兼容旧数据与同步协议的标记；平面不再用它决定象限 */
  manualQuadrant: z.boolean().default(false),
  /** 旧版 1..5 刻度，保留给日历/捕获等旧入口；四象限改用坐标 */
  importance: z.number().int().min(1).max(5).nullable().default(null),
  urgency: z.number().int().min(1).max(5).nullable().default(null),
  /**
   * 四象限平面上的归一化坐标，0..1：
   * - posX = 紧急度（0 最左/不紧急，1 最右/紧急）；
   * - posY = 纵向位置（0 最上，1 最下），importance = 1 - posY；
   * - (0.5, 0.5) 是两条轴的原点，象限由坐标符号推导。
   *
   * 默认 (0.44, 0.44) 落在 Q2 靠近中心处，新任务不传坐标时不会压在原点上。
   */
  posX: z.number().min(0).max(1).default(0.44),
  posY: z.number().min(0).max(1).default(0.44),
  /**
   * 运动矢量：让一个点随时间在平面上自然移动（例如越来越重要）。
   *
   * - velocityX / velocityY：单位「平面坐标 / 小时」。x 向右为正（更紧急），
   *   y 向下为正（更不重要）；±10 足够 6 分钟穿过整个平面，再快没有意义。
   * - velocityAt：锚点时刻（ms）。posX/posY 表示**这一刻**的位置，之后按速度线性移动；
   *   null 表示没有锚点（视为静止）。
   * - velocityStopAt：中止时刻（ms，可空）。到点后停在按速度算出的终点，不再移动。
   *
   * 为什么要三个字段而不是直接改 posX/posY：位置是时间函数，库里只存锚点与速度——
   * 否则每次渲染都要写库，而且离线的设备没法算出同一个位置。
   * 显示位置统一由 `motion.ts` 的 `effectivePosition(task, now)` 计算。
   */
  velocityX: z.number().min(-10).max(10).default(0),
  velocityY: z.number().min(-10).max(10).default(0),
  velocityAt: z.number().int().nonnegative().nullable().default(null),
  velocityStopAt: z.number().int().nonnegative().nullable().default(null),
  goalId: z.string().nullable().default(null),
  okrId: z.string().nullable().default(null),
  krId: z.string().nullable().default(null),
  startAt: z.number().int().nullable().default(null),
  endAt: z.number().int().nullable().default(null),
  allDay: z.boolean().default(false),
  dueAt: z.number().int().nullable().default(null),
  /**
   * 提前多少分钟提醒（相对 startAt 或 dueAt）。
   *
   * 空数组 = 自动分档：按「创建时间→截止时间」的跨度自动取提前 2 小时 /
   * 24 小时 / 3 天（见 reminder-tiers.ts）。显式给了就按用户给的来。
   */
  remindOffsets: z.array(z.number().int().min(0)).default([]),
  /** 已经触发过的提醒时间点，避免重复推送 */
  remindedAt: z.array(z.number().int()).default([]),
  location: z.string().default(""),
  url: z.string().default(""),
  /**
   * 标签（不带前导 #）。归一化在 schema 层统一做：任何入口（UI / MCP / 同步 / REST）
   * 写进来的 `#作业` 都会落成 `作业`，避免出现「##作业」与按标签搜索失配。
   */
  tags: z
    .array(z.string())
    .default([])
    .transform((tags) => normalizeTagList(tags)),
  estimateMin: z.number().int().min(0).nullable().default(null),
  actualMin: z.number().int().min(0).default(0),
  /** 重复系列：父任务 ID（该系列的第一条） */
  recurrenceId: z.string().nullable().default(null),
  /** RFC5545 RRULE，例：FREQ=WEEKLY;BYDAY=MO */
  rrule: z.string().nullable().default(null),
  /** 重复实例的原始时间点，用于识别“这一次” */
  occurrenceKey: z.string().nullable().default(null),
  checklist: z.array(ChecklistItemSchema).default([]),
  source: TaskSourceSchema.default("manual"),
  completedAt: z.number().int().nullable().default(null),
  pinned: z.boolean().default(false),
  /**
   * 手动从四象限平面隐藏（提前隐藏已完成项）。
   *
   * 与「完成满 24 小时自动隐藏」叠加：右栏与详情仍显示，随时可重新显示；
   * 只在任务被手动隐藏时置 true，自动隐藏不写这个字段。
   */
  planeHidden: z.boolean().default(false),
  /**
   * 四象限显示窗口（绝对时间，毫秒；null 表示不限制）。
   *
   * planeShowFrom：早于该时刻不显示；planeHideAt：到达该时刻后不显示。
   * 与相对规则同时存在时，显示取较晚者、隐藏取较早者（两个条件都满足才显示）。
   */
  planeShowFrom: z.number().int().nullable().default(null),
  /** 相对显示规则；anchor=occurrence 时按日程发生日计算。 */
  planeShowRule: PlaneVisibilityRuleSchema.nullable().default(null),
  planeHideAt: z.number().int().nullable().default(null),
  /** 相对隐藏规则；anchor=occurrence 时按日程发生日计算。 */
  planeHideRule: PlaneVisibilityRuleSchema.nullable().default(null),
  sortIndex: z.number().default(0),
});
export type Task = z.infer<typeof TaskSchema>;
export type TaskInput = z.input<typeof TaskSchema>;

/** 拖拽到象限时只需要这几个字段 */
export const TaskDropPatchSchema = TaskSchema.pick({
  quadrant: true,
  posX: true,
  posY: true,
  manualQuadrant: true,
}).partial();
export type TaskDropPatch = z.infer<typeof TaskDropPatchSchema>;

/* -------------------------------------------------------------------------- */
/*                                   Goal                                      */
/* -------------------------------------------------------------------------- */

export const MilestoneSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean().default(false),
});
export type Milestone = z.infer<typeof MilestoneSchema>;

/**
 * 右侧目标栏的一条目标。三种形态：
 * - once      ：一次性目标（“9月前搞定驾照”）
 * - recurring ：周期性目标（“每周三次健身”），带 rrule
 * - template  ：模板，平时收在“模板库”里，需要时一键铺成任务
 */
export const GoalSchema = z.object({
  ...baseEntityShape,
  title: z.string().min(1).max(200),
  description: z.string().default(""),
  kind: GoalKindSchema.default("once"),
  status: GoalStatusSchema.default("active"),
  horizon: HorizonSchema.default("none"),
  color: z.string().default("#6366F1"),
  icon: z.string().default("target"),
  rrule: z.string().nullable().default(null),
  startDate: z.string().nullable().default(null),
  endDate: z.string().nullable().default(null),
  milestones: z.array(MilestoneSchema).default([]),
  okrId: z.string().nullable().default(null),
  krId: z.string().nullable().default(null),
  /** 模板被使用次数，用于“常用优先”排序 */
  usageCount: z.number().int().min(0).default(0),
  lastUsedAt: z.number().int().nullable().default(null),
  sortIndex: z.number().default(0),
  archivedAt: z.number().int().nullable().default(null),
});
export type Goal = z.infer<typeof GoalSchema>;
export type GoalInput = z.input<typeof GoalSchema>;

/* -------------------------------------------------------------------------- */
/*                              快速捕获 / 收件箱                               */
/* -------------------------------------------------------------------------- */

/**
 * 自然语言解析出的草稿。解析是「尽力而为」：
 * 解析器只给出建议，用户确认后才会落库成 Task。
 */
export const ParsedDraftSchema = z.object({
  title: z.string().default(""),
  notes: z.string().default(""),
  startAt: z.number().int().nullable().default(null),
  endAt: z.number().int().nullable().default(null),
  dueAt: z.number().int().nullable().default(null),
  allDay: z.boolean().default(false),
  durationMin: z.number().int().min(0).nullable().default(null),
  quadrantGuess: QuadrantSchema.nullable().default(null),
  tags: z.array(z.string()).default([]),
  goalId: z.string().nullable().default(null),
  goalTitle: z.string().nullable().default(null),
  location: z.string().default(""),
  rrule: z.string().nullable().default(null),
  confidence: z.number().min(0).max(1).default(0),
  /** 命中的原文片段，用于 UI 高亮 */
  matches: z
    .array(
      z.object({
        kind: z.enum([
          "date",
          "time",
          "duration",
          "tag",
          "goal",
          "quadrant",
          "location",
          "recurrence",
        ]),
        text: z.string(),
        start: z.number().int(),
        end: z.number().int(),
      }),
    )
    .default([]),
});
export type ParsedDraft = z.infer<typeof ParsedDraftSchema>;

export const InboxItemSchema = z.object({
  ...baseEntityShape,
  rawText: z.string().min(1),
  source: CaptureSourceSchema.default("manual"),
  status: InboxStatusSchema.default("pending"),
  parsed: ParsedDraftSchema.nullable().default(null),
  /** 分诊后生成的任务 ID */
  taskId: z.string().nullable().default(null),
  capturedAt: z.number().int(),
});
export type InboxItem = z.infer<typeof InboxItemSchema>;
export type InboxItemInput = z.input<typeof InboxItemSchema>;

/* -------------------------------------------------------------------------- */
/*                                    OKR                                      */
/* -------------------------------------------------------------------------- */

export const OkrSchema = z.object({
  ...baseEntityShape,
  title: z.string().min(1).max(300),
  description: z.string().default(""),
  period: OkrPeriodSchema.default("week"),
  /** 周期起始日 YYYY-MM-DD，与 period 共同确定唯一周期 */
  periodStart: z.string(),
  periodEnd: z.string(),
  status: z.enum(["active", "closed"]).default("active"),
  color: z.string().default("#8B5CF6"),
  sortIndex: z.number().default(0),
});
export type Okr = z.infer<typeof OkrSchema>;
export type OkrInput = z.input<typeof OkrSchema>;

export const KeyResultSchema = z.object({
  ...baseEntityShape,
  okrId: z.string(),
  title: z.string().min(1).max(300),
  metricType: KrMetricTypeSchema.default("percent"),
  startValue: z.number().default(0),
  targetValue: z.number().default(100),
  currentValue: z.number().default(0),
  unit: z.string().default("%"),
  /** 关联的目标（Goal），KR 进度可由此聚合 */
  linkedGoalIds: z.array(z.string()).default([]),
  /** 关联的任务，完成任务可自动推进进度 */
  linkedTaskIds: z.array(z.string()).default([]),
  sortIndex: z.number().default(0),
});
export type KeyResult = z.infer<typeof KeyResultSchema>;
export type KeyResultInput = z.input<typeof KeyResultSchema>;

/* -------------------------------------------------------------------------- */
/*                                    KPI                                      */
/* -------------------------------------------------------------------------- */

export const KpiSchema = z.object({
  ...baseEntityShape,
  name: z.string().min(1).max(120),
  unit: z.string().default("次"),
  direction: z.enum(["up", "down"]).default("up"),
  targetValue: z.number().default(0),
  period: KpiPeriodSchema.default("week"),
  aggregation: KpiAggregationSchema.default("sum"),
  /** 自动从番茄钟/任务完成聚合，null 表示手工打卡 */
  autoSource: KpiAutoSourceSchema.nullable().default(null),
  color: z.string().default("#0EA5E9"),
  icon: z.string().default("activity"),
  active: z.boolean().default(true),
  sortIndex: z.number().default(0),
});
export type Kpi = z.infer<typeof KpiSchema>;
export type KpiInput = z.input<typeof KpiSchema>;

export const KpiEntrySchema = z.object({
  ...baseEntityShape,
  kpiId: z.string(),
  /** YYYY-MM-DD */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  value: z.number(),
  note: z.string().default(""),
  source: z.enum(["manual", "auto"]).default("manual"),
});
export type KpiEntry = z.infer<typeof KpiEntrySchema>;
export type KpiEntryInput = z.input<typeof KpiEntrySchema>;

/* -------------------------------------------------------------------------- */
/*                                  番茄钟                                     */
/* -------------------------------------------------------------------------- */

export const PomodoroSessionSchema = z.object({
  ...baseEntityShape,
  taskId: z.string().nullable().default(null),
  kind: PomodoroKindSchema.default("focus"),
  startedAt: z.number().int(),
  endedAt: z.number().int().nullable().default(null),
  /** 计划时长（分钟） */
  planMin: z.number().int().min(1).default(25),
  /** 实际专注时长（分钟），中断后按累计计算 */
  actualMin: z.number().int().min(0).default(0),
  completed: z.boolean().default(false),
  interruptions: z.number().int().min(0).default(0),
  note: z.string().default(""),
});
export type PomodoroSession = z.infer<typeof PomodoroSessionSchema>;
export type PomodoroSessionInput = z.input<typeof PomodoroSessionSchema>;

/* -------------------------------------------------------------------------- */
/*                                 思维导图                                    */
/* -------------------------------------------------------------------------- */

export const MindMapSchema = z.object({
  ...baseEntityShape,
  title: z.string().min(1).max(200),
  goalId: z.string().nullable().default(null),
  viewportX: z.number().default(0),
  viewportY: z.number().default(0),
  viewportZoom: z.number().min(0.1).max(3).default(1),
});
export type MindMap = z.infer<typeof MindMapSchema>;
export type MindMapInput = z.input<typeof MindMapSchema>;

export const MindNodeSchema = z.object({
  ...baseEntityShape,
  mapId: z.string(),
  parentId: z.string().nullable().default(null),
  text: z.string().default(""),
  /** 画布绝对坐标（px）；只有 pinned=true 时才被布局使用 */
  x: z.number().default(0),
  y: z.number().default(0),
  /**
   * 旧版「手动拖过 = 固定」标记，仅用于迁移旧数据。
   * 新语义：拖动只写 offsetX/offsetY 软偏移；只有 locked=true 才是不参与自动布局的硬固定。
   */
  pinned: z.boolean().default(false),
  /** 硬固定：位置用 x/y 绝对坐标，自动布局不再移动它；只有用户显式切换才置 true。 */
  locked: z.boolean().default(false),
  /** 软偏移：相对自动布局位置的位移；结构变化时自动布局会重新计算基准，偏移保留。 */
  offsetX: z.number().default(0),
  offsetY: z.number().default(0),
  kind: MindNodeKindSchema.default("idea"),
  /** kind=goal/task/kr 时指向的实体 */
  refId: z.string().nullable().default(null),
  color: z.string().nullable().default(null),
  collapsed: z.boolean().default(false),
  sortIndex: z.number().default(0),
  /**
   * 根节点直接子节点的左右侧（+1 右 / -1 左）；null 时沿用旧的 sortIndex 奇偶规则。
   * 显式存下来后，插入兄弟用 sortIndex + 0.5 也不会因为奇偶变化被甩到另一侧。
   */
  side: z
    .union([z.literal(-1), z.literal(1)])
    .nullable()
    .default(null),
  /** 节点备注 */
  notes: z.string().default(""),
  /** 计划用时（分钟，可选）；与 Task.estimateMin 同单位 */
  estimateMin: z.number().int().min(0).nullable().default(null),
});
export type MindNode = z.infer<typeof MindNodeSchema>;
export type MindNodeInput = z.input<typeof MindNodeSchema>;

/* -------------------------------------------------------------------------- */
/*                                  课程                                       */
/* -------------------------------------------------------------------------- */

/**
 * 课程能力的三张表（Course / Assessment / Assignment）。
 *
 * 为什么课程不直接复用 Goal：Goal 是「方向」，一门课有学期边界、上课时段、考核构成与
 * 每周作业，语义密度高得多；把它们塞进 Goal 的 milestones 会让日历与权重计算都变形。
 *
 * 与 Task 的关系（关键约定）：
 * - 上课时段 → 一条带 rrule 的 Task（kind=event），日历/四象限/提醒全部复用既有实现；
 * - 考核项  → 一条 Task（taskId 回指），因为提醒调度、日历、四象限只认 Task；
 * - 每周作业 → 一条 Task（taskId 回指），同上。
 * 也就是说：**课程是「计划」，Task 是「日程」**，两边靠 id 关联，Task 永远是权威的日程载体。
 */
export const ASSESSMENT_KINDS = [
  "homework",
  "project",
  "exam",
  "quiz",
  "attendance",
  "other",
] as const;
export const AssessmentKindSchema = z.enum(ASSESSMENT_KINDS);
export type AssessmentKind = z.infer<typeof AssessmentKindSchema>;

export const ASSESSMENT_STATUSES = ["planned", "submitted", "done", "graded"] as const;
export const AssessmentStatusSchema = z.enum(ASSESSMENT_STATUSES);
export type AssessmentStatus = z.infer<typeof AssessmentStatusSchema>;

export const ASSIGNMENT_STATUSES = ["todo", "done", "skipped"] as const;
export const AssignmentStatusSchema = z.enum(ASSIGNMENT_STATUSES);
export type AssignmentStatus = z.infer<typeof AssignmentStatusSchema>;

export const CourseSchema = z.object({
  ...baseEntityShape,
  name: z.string().min(1).max(200),
  /** 教务系统里的课程号（课表 HTML 里课程名末尾的 `_42` 就是它） */
  code: z.string().default(""),
  teacher: z.string().default(""),
  /** 学分；允许小数（0.5 学分的实践课很常见） */
  credits: z.number().min(0).max(50).nullable().default(null),
  color: z.string().default("#6366F1"),
  /** 学期第 1 周周一的日期，YYYY-MM-DD；为空时回落到设置里的全局学期起点 */
  semesterStart: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  /** 这门课是否每周都有作业：用于「这周还没记作业」的遗漏判定与周日提醒 */
  weeklyHomework: z.boolean().default(false),
  note: z.string().default(""),
  archived: z.boolean().default(false),
  /** 关联到某个 Goal 时，自动生成的 Task 会继承它（课程的「大目标」） */
  goalId: z.string().nullable().default(null),
  sortIndex: z.number().default(0),
});
export type Course = z.infer<typeof CourseSchema>;
export type CourseInput = z.input<typeof CourseSchema>;

export const AssessmentSchema = z.object({
  ...baseEntityShape,
  courseId: z.string().min(1),
  title: z.string().min(1).max(200),
  kind: AssessmentKindSchema.default("homework"),
  /** 占总评百分比 0..100；不做「合计必须等于 100」的强校验，剩余部分由 UI 提示 */
  weight: z.number().min(0).max(100).default(0),
  /** 截止时间（毫秒）；考试类通常只用 startAt */
  dueAt: z.number().int().nullable().default(null),
  startAt: z.number().int().nullable().default(null),
  note: z.string().default(""),
  status: AssessmentStatusSchema.default("planned"),
  /** 得分（0..100）；只有 graded 时才有意义 */
  score: z.number().min(0).max(100).nullable().default(null),
  /** 自动生成的 Task ID（提醒/日历/四象限只认 Task） */
  taskId: z.string().nullable().default(null),
});
export type Assessment = z.infer<typeof AssessmentSchema>;
export type AssessmentInput = z.input<typeof AssessmentSchema>;

export const AssignmentSchema = z.object({
  ...baseEntityShape,
  courseId: z.string().min(1),
  /** 学期第几周，从 1 开始 */
  weekNo: z.number().int().min(1).max(60),
  title: z.string().min(1).max(200),
  dueAt: z.number().int().nullable().default(null),
  status: AssignmentStatusSchema.default("todo"),
  note: z.string().default(""),
  taskId: z.string().nullable().default(null),
});
export type Assignment = z.infer<typeof AssignmentSchema>;
export type AssignmentInput = z.input<typeof AssignmentSchema>;

/* -------------------------------------------------------------------------- */
/*                             设置 / 设备 / 提醒                               */
/* -------------------------------------------------------------------------- */

export const SettingSchema = z.object({
  ...baseEntityShape,
  key: z.string().min(1),
  value: z.unknown(),
});
export type Setting = z.infer<typeof SettingSchema>;

export const DeviceSchema = z.object({
  id: z.string(),
  name: z.string().default("未命名设备"),
  platform: z.string().default("web"),
  lastSeenAt: z.number().int().nullable().default(null),
  createdAt: z.number().int(),
});
export type Device = z.infer<typeof DeviceSchema>;

export const REMINDER_CHANNELS = ["webpush", "wechat", "email", "inapp"] as const;
export const ReminderChannelSchema = z.enum(REMINDER_CHANNELS);
export type ReminderChannel = z.infer<typeof ReminderChannelSchema>;

/* -------------------------------------------------------------------------- */
/*                                  注册表                                     */
/* -------------------------------------------------------------------------- */

/** 所有可同步实体名（同步协议里的 entity 字段取值）。 */
export const ENTITY_NAMES = [
  "task",
  "goal",
  "inbox",
  "okr",
  "kr",
  "kpi",
  "kpiEntry",
  "pomodoro",
  "mindMap",
  "mindNode",
  "course",
  "assessment",
  "assignment",
  "setting",
] as const;
export type EntityName = (typeof ENTITY_NAMES)[number];

/** 服务端用来校验 payload 的 schema 注册表。 */
export const ENTITY_SCHEMAS = {
  task: TaskSchema,
  goal: GoalSchema,
  inbox: InboxItemSchema,
  okr: OkrSchema,
  kr: KeyResultSchema,
  kpi: KpiSchema,
  kpiEntry: KpiEntrySchema,
  pomodoro: PomodoroSessionSchema,
  mindMap: MindMapSchema,
  mindNode: MindNodeSchema,
  course: CourseSchema,
  assessment: AssessmentSchema,
  assignment: AssignmentSchema,
  setting: SettingSchema,
} as const satisfies Record<EntityName, z.ZodTypeAny>;

/** entity → 数据库表名 */
export const ENTITY_TABLES = {
  task: "tasks",
  goal: "goals",
  inbox: "inbox_items",
  okr: "okrs",
  kr: "key_results",
  kpi: "kpis",
  kpiEntry: "kpi_entries",
  pomodoro: "pomodoro_sessions",
  mindMap: "mind_maps",
  mindNode: "mind_nodes",
  course: "courses",
  assessment: "assessments",
  assignment: "assignments",
  setting: "settings",
} as const satisfies Record<EntityName, string>;

/** 各实体在本地库里用作二级索引的高频字段（供 Dexie 声明与 SQL 建索引共用） */
export const ENTITY_INDEX_HINTS: Record<EntityName, string[]> = {
  task: ["status", "quadrant", "goalId", "startAt", "dueAt", "updatedAt"],
  goal: ["status", "kind", "sortIndex"],
  inbox: ["status", "capturedAt"],
  okr: ["periodStart", "period"],
  kr: ["okrId"],
  kpi: ["sortIndex"],
  kpiEntry: ["kpiId", "date"],
  pomodoro: ["taskId", "startedAt"],
  mindMap: ["goalId"],
  mindNode: ["mapId", "parentId"],
  course: ["archived", "goalId"],
  assessment: ["courseId", "status", "kind", "dueAt"],
  assignment: ["courseId", "weekNo", "status"],
  setting: ["key"],
};
