import type { Quadrant } from "./entities.ts";

/**
 * 四象限判定。
 *
 * 语义（艾森豪威尔）：
 *   Q1 重要且紧急  —— 马上做
 *   Q2 重要不紧急  —— 安排做（长期价值区，系统应当把用户往这里推）
 *   Q3 紧急不重要  —— 快速处理 / 委派
 *   Q4 不重要不紧急 —— 尽量不做
 *
 * 设计取舍：重要/紧急各用 1..5 的整数刻度，>= 3 视为“是”。
 * 用户手动指定象限时（manualQuadrant=true）以手动的为准，不再推导。
 */
export const QUADRANT_META = {
  1: {
    key: "q1" as const,
    name: "重要且紧急",
    short: "立即做",
    action: "马上做",
    hint: "截止日期压到今天、非你不可的事",
    gradient: ["#FFE4E6", "#FFF1F2"],
    accent: "#E11D48",
  },
  2: {
    key: "q2" as const,
    name: "重要不紧急",
    short: "计划做",
    action: "安排时间",
    hint: "长期价值：学习、健康、关系、重要项目",
    gradient: ["#D1FAE5", "#ECFDF5"],
    accent: "#059669",
  },
  3: {
    key: "q3" as const,
    name: "紧急不重要",
    short: "快速处理",
    action: "尽快清掉 / 委派",
    hint: "他人期待、临时打断、群消息",
    gradient: ["#FEF3C7", "#FFFBEB"],
    accent: "#D97706",
  },
  4: {
    key: "q4" as const,
    name: "不重要不紧急",
    short: "少做",
    action: "有空再说",
    hint: "刷信息流、无目的闲逛",
    gradient: ["#E2E8F0", "#F8FAFC"],
    accent: "#64748B",
  },
} as const satisfies Record<
  Quadrant,
  {
    key: string;
    name: string;
    short: string;
    action: string;
    hint: string;
    gradient: readonly [string, string];
    accent: string;
  }
>;

export const QUADRANT_ORDER: Quadrant[] = [1, 2, 3, 4];

/** 由重要/紧急刻度推导象限；刻度为 null 时回退到 fallback。 */
export function deriveQuadrant(
  importance: number | null | undefined,
  urgency: number | null | undefined,
  fallback: Quadrant = 2,
): Quadrant {
  const imp = typeof importance === "number" ? importance >= 3 : null;
  const urg = typeof urgency === "number" ? urgency >= 3 : null;
  if (imp === null && urg === null) return fallback;
  const i = imp ?? true;
  const u = urg ?? false;
  if (i && u) return 1;
  if (i && !u) return 2;
  if (!i && u) return 3;
  return 4;
}

/** 把 0..1 的坐标吸附到网格，返回相对象限内的位置。 */
export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

/** 象限内的九宫格吸附点（0.2 / 0.5 / 0.8），便于“精确坐标” */
export function snapToGrid(value: number, grid = 5): number {
  const step = 1 / grid;
  return Math.min(1, Math.max(0, Math.round(value / step) * step));
}

/* -------------------------------------------------------------------------- */
/*                        四象限平面坐标（前后端共用）                          */
/* -------------------------------------------------------------------------- */

/**
 * 平面坐标语义（与四象限画布一致）：
 *   x = 紧急度（0 最左，1 最右）
 *   y = 屏幕纵坐标（0 最上，1 最下），importance = 1 - y
 *   (0.5, 0.5) 是两条轴的原点
 *
 * 象限不是容器，只是由坐标符号推出来的区域：
 *   x ≥ 0.5 且 importance ≥ 0.5 → Q1，其余按同样方式得到 Q2/Q3/Q4。
 *
 * 为什么放在 shared：命令层（task.create / task.move）也要推导象限，
 * 服务端与客户端必须共用同一套换算，否则「AI 把任务放进 Q1」和「人拖进 Q1」会落到不同格。
 */
export interface PlanePoint {
  x: number;
  y: number;
}

/** 各象限的几何中心（0.5×0.5 区块的中点）。 */
export const PLANE_QUADRANT_CENTER: Record<Quadrant, PlanePoint> = {
  1: { x: 0.75, y: 0.25 },
  2: { x: 0.25, y: 0.25 },
  3: { x: 0.75, y: 0.75 },
  4: { x: 0.25, y: 0.75 },
};

/** 新任务默认落在 Q2 靠近原点处（0.5,0.5 是轴，不能压上去）。 */
export const DEFAULT_PLANE_POSITION: PlanePoint = { x: 0.44, y: 0.44 };

/**
 * 由平面坐标推导象限。边界值按「靠轴即算」处理：
 * x = 0.5 算紧急，y = 0.5 算重要，因此原点 (0.5,0.5) 属于 Q1。
 */
export function quadrantFromPoint(x: number, y: number): Quadrant {
  const urgent = clampUnit(x) >= 0.5;
  const important = 1 - clampUnit(y) >= 0.5;
  if (important) return urgent ? 1 : 2;
  return urgent ? 3 : 4;
}

/** 把坐标转换到目标象限，保留它在原象限内的相对位置。 */
export function relocateToQuadrant(x: number, y: number, target: Quadrant): PlanePoint {
  const from = quadrantFromPoint(x, y);
  const fromLeft = from === 1 || from === 3 ? 0.5 : 0;
  const fromTop = from === 1 || from === 2 ? 0 : 0.5;
  // 0..0.5 的区块内部再留 6% 边距，避免落在坐标轴上（轴上会被判给另一格）
  const relX = Math.min(0.94, Math.max(0.06, (clampUnit(x) - fromLeft) / 0.5));
  const relY = Math.min(0.94, Math.max(0.06, (clampUnit(y) - fromTop) / 0.5));
  const left = target === 1 || target === 3 ? 0.5 : 0;
  const top = target === 1 || target === 2 ? 0 : 0.5;
  return { x: left + relX * 0.5, y: top + relY * 0.5 };
}

/** 象限中心的落点；命令只给了象限、没给坐标时用它，避免坐标与象限漂移。 */
export function quadrantCenter(quadrant: Quadrant): PlanePoint {
  return { ...PLANE_QUADRANT_CENTER[quadrant] };
}

/**
 * 旧数据换算：老坐标是「象限 + 格内相对坐标」，换成全平面坐标。
 *
 *   x = (q1|q3) ? 0.5 + posX*0.5 : posX*0.5
 *   y = (q1|q2) ? posY*0.5     : 0.5 + posY*0.5
 */
export function planeFromLegacy(quadrant: Quadrant, posX: number, posY: number): PlanePoint {
  const x = clampUnit(posX);
  const y = clampUnit(posY);
  const right = quadrant === 1 || quadrant === 3;
  const top = quadrant === 1 || quadrant === 2;
  return {
    x: right ? 0.5 + x * 0.5 : x * 0.5,
    y: top ? y * 0.5 : 0.5 + y * 0.5,
  };
}

/**
 * 渲染/拖拽/迁移时使用的真实位置。
 *
 * 正常任务的坐标和 quadrant 是一致的；但旧入口（目标栏、收件箱、模板展开）仍可能按旧语义
 * 写库。这里做一次无副作用的兼容换算：坐标推不出存储象限时，按旧坐标解释一次。
 * 换算后坐标与象限一致，因此可重复调用。
 */
export function resolvePlanePoint(
  task: Pick<{ posX: number; posY: number; quadrant: Quadrant }, "posX" | "posY" | "quadrant">,
): PlanePoint {
  const direct = { x: clampUnit(task.posX), y: clampUnit(task.posY) };
  if (quadrantFromPoint(direct.x, direct.y) === task.quadrant) return direct;
  return planeFromLegacy(task.quadrant, direct.x, direct.y);
}
