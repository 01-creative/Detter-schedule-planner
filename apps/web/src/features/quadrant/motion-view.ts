import {
  DRAG_LINEAR_RADIUS_PX,
  HOUR_MS,
  describeSpeed,
  effectivePosition,
  formatMilestone,
  hasMotion,
  motionMilestones,
  motionSpeed,
  positionAt,
  velocityForDrag,
  type MotionTask,
  type PlanePoint,
  type Quadrant,
  type Task,
} from "@detter/shared";
import { estimateLabelWidth, quadrantFromPosition, resolveTaskPoint } from "./geometry";

/**
 * 运动矢量的「视图模型」：全部是纯函数，方便单测，也让 QuadrantPlane 只负责画。
 *
 * 关键约定（踩过的坑，写在这里防回归）：
 * 1. **带速度的任务有两种坐标**：库里的 posX/posY 是锚点（velocityAt 那一刻的位置），
 *    平面上的显示位置是 effectivePosition(task, now)。统计、标签、点击判定都用后者。
 * 2. **不要把 effectivePosition 的结果再喂回 motion.ts 的函数**：
 *    把派生任务（posX/posY 已经换成当前位置）再传进 effectivePosition 会把过去的时间
 *    重复计算一遍。所以平面始终拿原始任务，只在渲染点坐标时算一次有效位置；
 *    `applyEffectivePoints` 只用于统计这类「只要派生结果」的地方。
 * 3. 拖动 / 中止点 / 清除矢量都基于原始任务（锚点语义），见 QuadrantBoard。
 */

export interface PlaneSize {
  width: number;
  height: number;
}

export interface PxPoint {
  x: number;
  y: number;
}

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stopAtOf(task: { velocityStopAt?: number | null }): number | null {
  return typeof task.velocityStopAt === "number" && Number.isFinite(task.velocityStopAt)
    ? task.velocityStopAt
    : null;
}

/** 有位置与运动字段的最小任务形状：Task 与预览任务都满足。 */
export type PositionedMotionTask = MotionTask & { quadrant?: Quadrant };

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/* -------------------------------------------------------------------------- */
/*                         有效位置 / 显示位置（A）                              */
/* -------------------------------------------------------------------------- */

/**
 * 把任务映射成「当前时刻的派生任务」：posX/posY 换成有效位置，quadrant 同步重算。
 *
 * 只给统计（computeBoardStats）这类只需要派生结果的消费者用；不要把它当原始任务
 * 写回库，也不要再传进 motion.ts 的位置函数。
 * 静止的任务原样返回（同一个对象引用），避免无谓的派生与重渲染。
 */
export function applyEffectivePoints(tasks: readonly Task[], now: number): Task[] {
  return tasks.map((task) => {
    if (!hasMotion(task)) return task;
    const point = effectivePosition(task, now);
    return {
      ...task,
      posX: point.x,
      posY: point.y,
      quadrant: quadrantFromPosition(point.x, point.y),
    };
  });
}

/** 任务此刻在平面上显示的坐标（运动点 = 有效位置；静止点 = 解析后的落点）。 */
export function currentPointOf(
  task: PositionedMotionTask & { quadrant: Quadrant },
  now: number,
): PlanePoint {
  if (hasMotion(task)) return effectivePosition(task, now);
  return resolveTaskPoint({ posX: task.posX, posY: task.posY, quadrant: task.quadrant });
}

/** 「现在」所在的象限（按有效位置算；用于菜单高亮与详情面板）。 */
export function effectiveQuadrantOf(
  task: PositionedMotionTask & { quadrant: Quadrant },
  now: number,
): Quadrant {
  const point = currentPointOf(task, now);
  return quadrantFromPosition(point.x, point.y);
}

/** 有矢量，且还没到（或没设）中止时刻 → 此刻真的在动。 */
export function isMotionActive(task: MotionTask, now: number): boolean {
  if (!hasMotion(task)) return false;
  const stop = stopAtOf(task);
  return stop === null || now < stop;
}

/** 有矢量，但已经到中止时刻：点停在终点不再移动。 */
export function isMotionStopped(task: MotionTask, now: number): boolean {
  if (!hasMotion(task)) return false;
  const stop = stopAtOf(task);
  return stop !== null && now >= stop;
}

/** 坐标读数：紧急 0.72 · 重要 0.80（与目标栏的措辞保持一致）。 */
export function formatAxisPosition(x: number, y: number): string {
  const clampedX = Math.min(1, Math.max(0, finiteOr(x, 0)));
  const clampedY = Math.min(1, Math.max(0, finiteOr(y, 0)));
  return `紧急 ${clampedX.toFixed(2)} · 重要 ${(1 - clampedY).toFixed(2)}`;
}

/* -------------------------------------------------------------------------- */
/*                            方向 / 速度读数                                   */
/* -------------------------------------------------------------------------- */

export type DirectionSector = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

const DIRECTION_ARROWS = ["→", "↗", "↑", "↖", "←", "↙", "↓", "↘"] as const;
const DIRECTION_PHRASES = [
  "更紧急",
  "更紧急、更重要",
  "更重要",
  "更不紧急、更重要",
  "更不紧急",
  "更不紧急、更不重要",
  "更不重要",
  "更紧急、更不重要",
] as const;

export interface DirectionDescription {
  /** 8 向箭头；静止时为 · */
  arrow: string;
  /** 人话方向；静止时为「静止」 */
  phrase: string;
  /** 数学坐标角度：0° = 向右（更紧急），逆时针为正，0..360；静止为 null */
  angleDeg: number | null;
  /** 8 向索引：0=右、1=右上 … 7=右下；静止为 null */
  sector: DirectionSector | null;
}

/**
 * 把速度矢量读成「8 向箭头 + 人话 + 角度」。
 *
 * 平面坐标语义：x 向右 = 更紧急，y 向下 = 更不重要。
 * 角度用数学坐标（向上为 90°），所以「更紧急、更重要」是右上 45°。
 */
export function describeDirection(velocityX: number, velocityY: number): DirectionDescription {
  const vx = finiteOr(velocityX, 0);
  const vy = finiteOr(velocityY, 0);
  if (Math.hypot(vx, vy) < 1e-9) {
    return { arrow: "·", phrase: "静止", angleDeg: null, sector: null };
  }
  let angle = (Math.atan2(-vy, vx) * 180) / Math.PI;
  if (angle < 0) angle += 360;
  // atan2(-0, 正数) 会给出 -0：统一成 +0，否则角度/扇区会出现 -0
  const roundedAngle = Math.round(angle);
  const angleDeg = ((roundedAngle % 360) + 360) % 360;
  const sector = (((Math.round(angle / 45) % 8) + 8) % 8) as DirectionSector;
  return {
    arrow: DIRECTION_ARROWS[sector] ?? "·",
    phrase: DIRECTION_PHRASES[sector] ?? "静止",
    angleDeg,
    sector,
  };
}

/** 速度数值（用于「速度 X/h」）：小速度多留一位，去掉无意义的尾随 0。 */
export function formatSpeedValue(speedPerHour: number): string {
  if (!Number.isFinite(speedPerHour) || speedPerHour <= 0) return "0";
  const digits = speedPerHour < 0.01 ? 4 : speedPerHour < 0.1 ? 3 : 2;
  return String(Number(speedPerHour.toFixed(digits)));
}

/** 矢量拖拽读数：「速度 0.42/h · 约 2.4 小时穿过平面」。 */
export function speedReadout(speedPerHour: number): string {
  if (!Number.isFinite(speedPerHour) || speedPerHour <= 0) return "速度 0/h · 静止";
  return `速度 ${formatSpeedValue(speedPerHour)}/h · ${describeSpeed(speedPerHour)}`;
}

/**
 * 拖拽距离是否已经超过线性段。超过之后速度走对数刻度——
 * 读数旁要标出来，用户才知道「再拖远一点」还能继续加速。
 */
export function isLogScaleDrag(distancePx: number): boolean {
  return Number.isFinite(distancePx) && distancePx > DRAG_LINEAR_RADIUS_PX;
}

/** 拖拽距离达到这个值才算一次有效的矢量拖拽；太小视为 Ctrl+点击（取消）。 */
export const VECTOR_DRAG_MIN_PX = 4;

export function isVectorDragActive(distancePx: number): boolean {
  return Number.isFinite(distancePx) && distancePx >= VECTOR_DRAG_MIN_PX;
}

/* -------------------------------------------------------------------------- */
/*                              时间文案                                       */
/* -------------------------------------------------------------------------- */

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * 时间点 → 人话：今天 14:32 / 明天 09:00 / 昨天 18:10 / 12月20日 08:00。
 * 用本地时区（和 datetime-local 输入框一致）。
 */
export function formatLocalMoment(atMs: number, now: number): string {
  const date = new Date(atMs);
  if (Number.isNaN(date.getTime())) return "未知时间";
  const nowDate = new Date(now);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (sameLocalDay(date, nowDate)) return `今天 ${clock}`;
  const tomorrow = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1);
  if (sameLocalDay(date, tomorrow)) return `明天 ${clock}`;
  const yesterday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1);
  if (sameLocalDay(date, yesterday)) return `昨天 ${clock}`;
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

/** 悬停卡 / 手机 peek 上的小字：「运动中 · 约 4 小时穿过平面」。 */
export function motionStatusLine(task: MotionTask, now: number): string | null {
  if (!hasMotion(task)) return null;
  const stopAt = stopAtOf(task);
  if (stopAt !== null && now >= stopAt) {
    return `已停止 · ${formatLocalMoment(stopAt, now)} 停在终点`;
  }
  const speed = describeSpeed(motionSpeed(task));
  if (stopAt !== null) {
    return `运动中 · ${speed} · 将在 ${formatLocalMoment(stopAt, now)} 停止`;
  }
  return `运动中 · ${speed}`;
}

/** 停止标记上的标签：「在此停止 · 今天 14:32」。 */
export function stopMarkerLabel(atMs: number, now: number): string {
  return `在此停止 · ${formatLocalMoment(atMs, now)}`;
}

/* -------------------------------------------------------------------------- */
/*                              中止点默认时间                                  */
/* -------------------------------------------------------------------------- */

/**
 * 右键预测路线时，对话框里「到达该点的时间」的默认值：
 * 预计到达时刻向上取整到分钟；如果算出来已经不大于现在（例如点在当前位置），
 * 取下一分钟，保证默认值永远合法。
 */
export function defaultStopTimeMs(arrivalMs: number | null, now: number): number {
  const base =
    typeof arrivalMs === "number" && Number.isFinite(arrivalMs) ? arrivalMs : now + 30 * 60_000;
  let rounded = Math.ceil(base / 60_000) * 60_000;
  if (rounded <= now) rounded = Math.ceil((now + 1) / 60_000) * 60_000;
  return rounded;
}

/** 按当前速度，点大概什么时候会撞到边界（不考虑中止点）。静止返回 null。 */
export function boundaryArrivalMs(task: MotionTask, now: number): number | null {
  if (!hasMotion(task)) return null;
  const point = effectivePosition(task, now);
  const vx = finiteOr(task.velocityX, 0);
  const vy = finiteOr(task.velocityY, 0);
  const hours: number[] = [];
  if (vx > 0) hours.push((1 - point.x) / vx);
  else if (vx < 0) hours.push((0 - point.x) / vx);
  if (vy > 0) hours.push((1 - point.y) / vy);
  else if (vy < 0) hours.push((0 - point.y) / vy);
  if (hours.length === 0) return null;
  const earliest = Math.max(0, Math.min(...hours));
  return now + earliest * HOUR_MS;
}

/* -------------------------------------------------------------------------- */
/*                            详情面板：运动矢量区块（D）                        */
/* -------------------------------------------------------------------------- */

export interface MotionDetailMilestone {
  key: string;
  minutes: number;
  /** 「20 分钟后」 */
  label: string;
  /** 「紧急 0.72 · 重要 0.80」 */
  target: string;
}

export interface MotionDetailStop {
  atMs: number;
  reached: boolean;
  momentText: string;
  coordinateText: string;
  /** 「将在 今天 14:32 停在 紧急 0.72 · 重要 0.80」 */
  line: string;
}

export interface MotionDetailBoundary {
  atMs: number;
  momentText: string;
  text: string;
}

export interface MotionDetailModel {
  /** 有速度且锚点有效（哪怕已到中止点，也仍然为 true） */
  moving: boolean;
  /** 此刻真的在移动 */
  active: boolean;
  speedPerHour: number;
  speedValueText: string;
  /** describeSpeed 的原文（静止时为「静止」） */
  speedText: string;
  /** 「0.42/h · 约 2.4 小时穿过平面」 */
  speedLine: string;
  direction: DirectionDescription;
  /** 「↗ 更紧急、更重要 · 45°」或「静止」 */
  directionLine: string;
  milestones: MotionDetailMilestone[];
  milestonesHint: string | null;
  stop: MotionDetailStop | null;
  boundary: MotionDetailBoundary | null;
}

/**
 * 详情面板「运动矢量」区块的完整数据。
 * 纯函数：给任务与 now，算出速度、方向、未来节点、中止点、边界预计。
 */
export function buildMotionDetail(task: MotionTask, now: number): MotionDetailModel {
  const moving = hasMotion(task);
  const stopAt = stopAtOf(task);
  const stopped = moving && stopAt !== null && now >= stopAt;
  const active = moving && !stopped;
  const speed = moving ? motionSpeed(task) : 0;
  const vx = moving ? finiteOr(task.velocityX, 0) : 0;
  const vy = moving ? finiteOr(task.velocityY, 0) : 0;
  const direction = describeDirection(vx, vy);
  const directionLine =
    direction.angleDeg === null
      ? "静止"
      : `${direction.arrow} ${direction.phrase} · ${direction.angleDeg}°`;
  const speedText = describeSpeed(speed);
  const speedValueText = formatSpeedValue(speed);
  const speedLine = speed > 0 ? `${formatSpeedValue(speed)}/h · ${speedText}` : "静止";

  const milestones: MotionDetailMilestone[] = motionMilestones(task, now).map((milestone) => ({
    key: `m:${milestone.minutesFromNow}`,
    minutes: milestone.minutesFromNow,
    label: `${formatMilestone(milestone.minutesFromNow)}后`,
    target: formatAxisPosition(milestone.x, milestone.y),
  }));

  let milestonesHint: string | null = null;
  if (milestones.length === 0) {
    if (!moving) {
      milestonesHint = stopAt !== null ? "当前没有运动矢量：点不会移动。" : null;
    } else if (stopped) {
      milestonesHint = "已到达中止点，不再移动。";
    } else {
      milestonesHint = "将在中止点停止，没有更远的关键节点。";
    }
  }

  let stop: MotionDetailStop | null = null;
  if (stopAt !== null) {
    const point = positionAt(task, stopAt);
    const reached = now >= stopAt;
    const momentText = formatLocalMoment(stopAt, now);
    const coordinateText = formatAxisPosition(point.x, point.y);
    stop = {
      atMs: stopAt,
      reached,
      momentText,
      coordinateText,
      line: `${reached ? "已在" : "将在"} ${momentText} 停在 ${coordinateText}`,
    };
  }

  let boundary: MotionDetailBoundary | null = null;
  if (stopAt === null && moving) {
    const atMs = boundaryArrivalMs(task, now);
    if (atMs !== null) {
      const momentText = formatLocalMoment(atMs, now);
      const remainingMs = atMs - now;
      const remainingMinutes = Math.max(1, Math.round(remainingMs / 60_000));
      const text =
        remainingMs <= 60_000
          ? `已到达边界（${momentText}）`
          : `预计约 ${formatMilestone(remainingMinutes)}后到达边界（${momentText}）`;
      boundary = { atMs, momentText, text };
    }
  }

  return {
    moving,
    active,
    speedPerHour: speed,
    speedValueText,
    speedText,
    speedLine,
    direction,
    directionLine,
    milestones,
    milestonesHint,
    stop,
    boundary,
  };
}

/* -------------------------------------------------------------------------- */
/*                        预测轨迹：路径 / 节点 / 箭头（B·D·E）                   */
/* -------------------------------------------------------------------------- */

export type MotionTone = "selected" | "all" | "preview";
export type MotionLabelMode = "all" | "ends";

export interface MotionTrajectoryNode {
  id: string;
  minutesFromNow: number;
  atMs: number;
  x: number;
  y: number;
  px: number;
  py: number;
  label: string;
  showLabel: boolean;
}

export interface MotionTrajectoryView {
  taskId: string;
  start: PxPoint;
  end: PxPoint;
  points: PxPoint[];
  pathD: string;
  hitD: string;
  lengthPx: number;
  arrow: PxPoint[] | null;
  milestones: MotionTrajectoryNode[];
  /** 速度极慢、节点都挤在起点时，退化成一根方向线 */
  usedFallbackDirection: boolean;
}

export interface MotionTrajectoryOptions {
  labelMode?: MotionLabelMode;
}

/** 方向线兜底长度（px）：再慢的矢量也至少能看出往哪走。 */
export const MOTION_DIRECTION_FALLBACK_PX = 48;
/** 箭头尺寸（px）。 */
export const MOTION_ARROW_LENGTH_PX = 8;
export const MOTION_ARROW_HALF_WIDTH_PX = 4;
/** 路径短于这个长度就没有可右键命中的区域（避免误触）。 */
export const MOTION_HIT_MIN_LENGTH_PX = 8;
/** 画到平面边缘时的内缩（px） */
export const MOTION_CLAMP_PX = 4;

function pxOf(point: PlanePoint, size: PlaneSize): PxPoint {
  return { x: point.x * size.width, y: point.y * size.height };
}

function clampPx(point: PxPoint, size: PlaneSize, inset: number): PxPoint {
  return {
    x: Math.min(Math.max(inset, point.x), Math.max(inset, size.width - inset)),
    y: Math.min(Math.max(inset, point.y), Math.max(inset, size.height - inset)),
  };
}

function polylineLength(points: readonly PxPoint[]): number {
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!;
    const current = points[index]!;
    total += Math.hypot(current.x - previous.x, current.y - previous.y);
  }
  return total;
}

function pathFromPoints(points: readonly PxPoint[]): string {
  const first = points[0];
  if (!first) return "";
  return [
    `M ${round2(first.x)} ${round2(first.y)}`,
    ...points.slice(1).map((point) => `L ${round2(point.x)} ${round2(point.y)}`),
  ].join(" ");
}

/** 路径末端箭头三角形（tip, left, right）；路径太短或没有方向时返回 null。 */
export function arrowForPoints(
  points: readonly PxPoint[],
  lengthPx: number = MOTION_ARROW_LENGTH_PX,
  halfWidthPx: number = MOTION_ARROW_HALF_WIDTH_PX,
): PxPoint[] | null {
  if (points.length < 2) return null;
  const tip = points[points.length - 1]!;
  let previous: PxPoint | null = null;
  for (let index = points.length - 2; index >= 0; index -= 1) {
    const candidate = points[index]!;
    if (Math.hypot(tip.x - candidate.x, tip.y - candidate.y) >= 0.5) {
      previous = candidate;
      break;
    }
  }
  if (!previous) return null;
  const dx = tip.x - previous.x;
  const dy = tip.y - previous.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-6) return null;
  const ux = dx / length;
  const uy = dy / length;
  const baseX = tip.x - ux * lengthPx;
  const baseY = tip.y - uy * lengthPx;
  const normalX = -uy;
  const normalY = ux;
  return [
    { x: tip.x, y: tip.y },
    { x: baseX + normalX * halfWidthPx, y: baseY + normalY * halfWidthPx },
    { x: baseX - normalX * halfWidthPx, y: baseY - normalY * halfWidthPx },
  ];
}

/** 速度极慢 / 节点被边界夹住时，从当前位置沿速度方向画一根固定长度方向线。 */
function fallbackDirectionEnd(task: MotionTask, start: PxPoint, size: PlaneSize): PxPoint | null {
  const vx = finiteOr(task.velocityX, 0);
  const vy = finiteOr(task.velocityY, 0);
  const dx = vx * size.width;
  const dy = vy * size.height;
  const length = Math.hypot(dx, dy);
  if (length < 1e-9) return null;
  const ux = dx / length;
  const uy = dy / length;
  const end = clampPx(
    {
      x: start.x + ux * MOTION_DIRECTION_FALLBACK_PX,
      y: start.y + uy * MOTION_DIRECTION_FALLBACK_PX,
    },
    size,
    2,
  );
  // 点已经在边界上、方向朝外时，夹回来的点会落到起点后面；这种情况不画反向箭头。
  const forward = (end.x - start.x) * ux + (end.y - start.y) * uy;
  if (forward < 4) return null;
  return end;
}

/**
 * 一个运动点在当前时刻的预测轨迹。
 *
 * - 起点 = effectivePosition(now)；
 * - 关键节点 = motionMilestones（时间步长随速度变化，节点位置已夹在 0..1）；
 * - 有中止点且未到 → 路径终点是中止点（positionAt(stopAt)）；
 * - 无中止点但节点全挤在起点（极慢 / 贴边）→ 退化成一根方向线；
 * - 已到中止时刻 / 没有矢量 → null（不再有未来路线）。
 */
export function buildMotionTrajectory(
  task: MotionTask & { id?: string },
  now: number,
  size: PlaneSize,
  options: MotionTrajectoryOptions = {},
): MotionTrajectoryView | null {
  if (size.width <= 0 || size.height <= 0) return null;
  if (!isMotionActive(task, now)) return null;
  const taskId = task.id ?? "motion";
  const labelMode = options.labelMode ?? "all";

  const start = pxOf(effectivePosition(task, now), size);
  const rawMilestones = motionMilestones(task, now);
  const milestones: MotionTrajectoryNode[] = rawMilestones.map((milestone, index) => {
    const px = pxOf({ x: milestone.x, y: milestone.y }, size);
    return {
      id: `${taskId}:m:${milestone.minutesFromNow}`,
      minutesFromNow: milestone.minutesFromNow,
      atMs: milestone.atMs,
      x: milestone.x,
      y: milestone.y,
      px: px.x,
      py: px.y,
      label: `${formatMilestone(milestone.minutesFromNow)}后`,
      showLabel: labelMode === "all" || index === 0 || index === rawMilestones.length - 1,
    };
  });

  let points: PxPoint[] = [
    start,
    ...milestones.map((milestone) => ({ x: milestone.px, y: milestone.py })),
  ];
  let usedFallbackDirection = false;
  const stopAt = stopAtOf(task);

  if (stopAt !== null && stopAt > now) {
    const stopPx = pxOf(positionAt(task, stopAt), size);
    const last = points[points.length - 1]!;
    if (Math.hypot(stopPx.x - last.x, stopPx.y - last.y) > 0.5) {
      points.push(stopPx);
    }
  } else if (rawMilestones.length === 0 || polylineLength(points) < 2) {
    const fallbackEnd = fallbackDirectionEnd(task, start, size);
    if (fallbackEnd) {
      usedFallbackDirection = true;
      points = [start, fallbackEnd];
    }
  }

  const lengthPx = polylineLength(points);
  const pathD = pathFromPoints(points);
  return {
    taskId,
    start,
    end: points[points.length - 1]!,
    points,
    pathD,
    hitD: pathD,
    lengthPx,
    arrow: arrowForPoints(points),
    milestones,
    usedFallbackDirection,
  };
}

/* -------------------------------------------------------------------------- */
/*                              停止标记（F）                                   */
/* -------------------------------------------------------------------------- */

export interface MotionStopMarkerView {
  id: string;
  taskId: string;
  atMs: number;
  reached: boolean;
  x: number;
  y: number;
  px: number;
  py: number;
  label: string;
}

/**
 * 中止点标记：只要任务有 velocityStopAt 就显示（哪怕已到达 / 速度为 0）。
 * 位置 = positionAt(stopAt)，即点最终停下的地方。
 */
export function buildStopMarker(
  task: MotionTask & { id: string },
  now: number,
  size: PlaneSize,
): MotionStopMarkerView | null {
  if (size.width <= 0 || size.height <= 0) return null;
  const atMs = stopAtOf(task);
  if (atMs === null) return null;
  const point = positionAt(task, atMs);
  const px = pxOf(point, size);
  return {
    id: `${task.id}:stop`,
    taskId: task.id,
    atMs,
    reached: atMs <= now,
    x: point.x,
    y: point.y,
    px: px.x,
    py: px.y,
    label: stopMarkerLabel(atMs, now),
  };
}

/* -------------------------------------------------------------------------- */
/*                          节点标签的避让与定位                                */
/* -------------------------------------------------------------------------- */

export const MOTION_LABEL_HEIGHT = 18;
export const MOTION_LABEL_GAP = 3;
export const MOTION_LABEL_PADDING = 4;

export interface MotionLabelItem {
  id: string;
  taskId: string;
  kind: "milestone" | "stop";
  tone: MotionTone;
  label: string;
  px: number;
  py: number;
  minutes?: number;
}

export interface MotionLabelPlacement {
  id: string;
  taskId: string;
  kind: "milestone" | "stop";
  tone: MotionTone;
  label: string;
  minutes?: number;
  left: number;
  top: number;
  width: number;
  height: number;
  side: "left" | "right";
}

export interface MotionLabelLayoutOptions {
  measure?: (item: MotionLabelItem) => number;
  height?: number;
  gap?: number;
  padding?: number;
}

/**
 * 节点标签摆放：默认放在节点右侧，右边放不下翻到左侧；上下撞到其它标签就
 * 按「下、上、再下、再上」交替错开；始终夹在平面内。
 * 找不到完全不重叠的位置时退回首选位置（宁可略挤，也不把已选任务的标签藏掉）。
 */
export function layoutMotionLabels(
  items: readonly MotionLabelItem[],
  size: PlaneSize,
  options: MotionLabelLayoutOptions = {},
): MotionLabelPlacement[] {
  if (size.width <= 0 || size.height <= 0 || items.length === 0) return [];
  const height = options.height ?? MOTION_LABEL_HEIGHT;
  const gap = options.gap ?? MOTION_LABEL_GAP;
  const padding = options.padding ?? MOTION_LABEL_PADDING;
  const maxWidth = Math.max(40, size.width - padding * 2);
  const maxTop = Math.max(padding, size.height - padding - height);
  const step = height + gap;
  const placed: MotionLabelPlacement[] = [];

  const overlaps = (a: MotionLabelPlacement, b: MotionLabelPlacement) =>
    a.left < b.left + b.width + gap &&
    a.left + a.width + gap > b.left &&
    a.top < b.top + b.height + gap &&
    a.top + a.height + gap > b.top;

  const clampLeft = (rawLeft: number, width: number) =>
    Math.min(Math.max(padding, rawLeft), Math.max(padding, size.width - padding - width));

  for (const item of items) {
    const measured = options.measure ? options.measure(item) : estimateLabelWidth(item.label);
    const width = Math.min(maxWidth, Math.max(40, measured));
    const rightFits = item.px + 9 + width <= size.width - padding;
    const leftFits = item.px - 9 - width >= padding;
    const preferred: "left" | "right" = rightFits || !leftFits ? "right" : "left";
    const sides: Array<"left" | "right"> =
      preferred === "right" ? ["right", "left"] : ["left", "right"];
    const desiredTop = Math.min(maxTop, Math.max(padding, item.py - height / 2));

    let chosen: MotionLabelPlacement | null = null;
    for (const side of sides) {
      const left = clampLeft(side === "right" ? item.px + 9 : item.px - 9 - width, width);
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const offset =
          attempt === 0 ? 0 : (attempt % 2 === 1 ? 1 : -1) * Math.ceil(attempt / 2) * step;
        const top = Math.min(maxTop, Math.max(padding, desiredTop + offset));
        const candidate: MotionLabelPlacement = {
          id: item.id,
          taskId: item.taskId,
          kind: item.kind,
          tone: item.tone,
          label: item.label,
          minutes: item.minutes,
          left,
          top,
          width,
          height,
          side,
        };
        if (!placed.some((entry) => overlaps(candidate, entry))) {
          chosen = candidate;
          break;
        }
      }
      if (chosen) break;
    }

    if (!chosen) {
      const side = preferred;
      const left = clampLeft(side === "right" ? item.px + 9 : item.px - 9 - width, width);
      chosen = {
        id: item.id,
        taskId: item.taskId,
        kind: item.kind,
        tone: item.tone,
        label: item.label,
        minutes: item.minutes,
        left,
        top: desiredTop,
        width,
        height,
        side,
      };
    }
    placed.push(chosen);
  }

  return placed;
}

/* -------------------------------------------------------------------------- */
/*                          矢量拖拽预览模型（B）                               */
/* -------------------------------------------------------------------------- */

export const VECTOR_READOUT_WIDTH = 280;
export const VECTOR_READOUT_HEIGHT = 30;
export const VECTOR_READOUT_HEIGHT_LOG = 48;

export interface VectorDragModel {
  taskId: string;
  origin: PlanePoint;
  originPx: PxPoint;
  pointerPx: PxPoint;
  /** 画线用的终点（夹在平面内；速度仍按真实拖拽距离算） */
  endPx: PxPoint;
  dxPx: number;
  dyPx: number;
  distancePx: number;
  velocityX: number;
  velocityY: number;
  speed: number;
  logScale: boolean;
  /** 进入对数段时显示「对数刻度」，线性段为 null */
  scaleText: string | null;
  /** 「速度 0.42/h · 约 2.4 小时穿过平面」 */
  speedText: string;
  readout: { left: number; top: number; width: number; height: number };
  lineD: string;
  arrow: PxPoint[] | null;
  /** 锚定在起点、按预览速度外推的轨迹（含节点；已夹在平面内） */
  trajectory: MotionTrajectoryView | null;
}

/** 读数浮层放在指针附近：优先右下，放不下翻到左上，最后夹在平面内。 */
export function placeVectorReadout(
  anchorPx: PxPoint,
  size: PlaneSize,
  box: { width: number; height: number },
): { left: number; top: number } {
  const margin = 8;
  const gap = 12;
  let left = anchorPx.x + gap;
  if (left + box.width > size.width - margin) left = anchorPx.x - gap - box.width;
  left = Math.min(Math.max(margin, left), Math.max(margin, size.width - margin - box.width));
  let top = anchorPx.y + gap;
  if (top + box.height > size.height - margin) top = anchorPx.y - gap - box.height;
  top = Math.min(Math.max(margin, top), Math.max(margin, size.height - margin - box.height));
  return { left, top };
}

export interface VectorDragModelInput {
  taskId: string;
  origin: PlanePoint;
  pointerPx: PxPoint;
  size: PlaneSize;
  now: number;
}

/**
 * 矢量拖拽中的全部派生量：方向/大小（线性 + 对数）、读数文案、预览轨迹。
 * 起点固定在按下时圆点的显示位置；方向与大小按真实指针位置算，画线/读数夹在平面内。
 */
export function buildVectorDragModel(input: VectorDragModelInput): VectorDragModel {
  const { taskId, origin, pointerPx, size, now } = input;
  const originPx = { x: origin.x * size.width, y: origin.y * size.height };
  const dxPx = pointerPx.x - originPx.x;
  const dyPx = pointerPx.y - originPx.y;
  const distancePx = Math.hypot(dxPx, dyPx);
  const drag = velocityForDrag(dxPx, dyPx, size.width, size.height);
  const endPx = clampPx({ x: originPx.x + dxPx, y: originPx.y + dyPx }, size, MOTION_CLAMP_PX);
  const logScale = isLogScaleDrag(distancePx);
  const readoutWidth = Math.min(VECTOR_READOUT_WIDTH, Math.max(140, size.width - 16));
  const readoutHeight = logScale ? VECTOR_READOUT_HEIGHT_LOG : VECTOR_READOUT_HEIGHT;
  const readoutPosition = placeVectorReadout(endPx, size, {
    width: readoutWidth,
    height: readoutHeight,
  });
  const points: PxPoint[] = distancePx < 0.5 ? [originPx] : [originPx, endPx];
  const trajectory =
    drag.speed > 0
      ? buildMotionTrajectory(
          {
            id: taskId,
            posX: origin.x,
            posY: origin.y,
            velocityX: drag.velocityX,
            velocityY: drag.velocityY,
            velocityAt: now,
            velocityStopAt: null,
          },
          now,
          size,
          { labelMode: "all" },
        )
      : null;

  return {
    taskId,
    origin,
    originPx,
    pointerPx,
    endPx,
    dxPx,
    dyPx,
    distancePx,
    velocityX: drag.velocityX,
    velocityY: drag.velocityY,
    speed: drag.speed,
    logScale,
    scaleText: logScale ? "对数刻度" : null,
    speedText: speedReadout(drag.speed),
    readout: { ...readoutPosition, width: readoutWidth, height: readoutHeight },
    lineD: pathFromPoints(points),
    arrow: arrowForPoints(points),
    trajectory,
  };
}

/* -------------------------------------------------------------------------- */
/*                         整张平面的运动图层场景（D·E·B）                        */
/* -------------------------------------------------------------------------- */

export interface VectorDragInput {
  taskId: string;
  origin: PlanePoint;
  pointerPx: PxPoint;
}

export interface PlaneMotionSceneInput {
  tasks: readonly Task[];
  now: number;
  size: PlaneSize;
  selectedId: string | null;
  /** 按住 Shift：显示所有点的矢量 */
  showAll: boolean;
  /** 正在被普通拖动 / 坐标预览的任务：隐藏它的旧路径，避免拖的时候路径还留在原地 */
  suppressedTaskIds?: ReadonlySet<string>;
  /** 正在拖矢量预览：隐藏该任务的旧路径和中止点，改画预览 */
  vectorPreview?: VectorDragInput | null;
}

export interface PlaneMotionScene {
  trajectories: MotionTrajectoryView[];
  stopMarkers: MotionStopMarkerView[];
  labels: MotionLabelPlacement[];
  /** 矢量拖拽预览（含读数、线、预览轨迹）；没有预览时为 null */
  vector: VectorDragModel | null;
  selectedTaskId: string | null;
}

function milestoneLabelItems(
  trajectory: MotionTrajectoryView,
  tone: MotionTone,
): MotionLabelItem[] {
  return trajectory.milestones
    .filter((milestone) => milestone.showLabel)
    .map((milestone) => ({
      id: milestone.id,
      taskId: trajectory.taskId,
      kind: "milestone" as const,
      tone,
      label: milestone.label,
      px: milestone.px,
      py: milestone.py,
      minutes: milestone.minutesFromNow,
    }));
}

function stopLabelItem(marker: MotionStopMarkerView, tone: MotionTone): MotionLabelItem {
  return {
    id: marker.id,
    taskId: marker.taskId,
    kind: "stop",
    tone,
    label: marker.label,
    px: marker.px,
    py: marker.py,
  };
}

/**
 * 把「当前选中 / Shift 全部 / 矢量拖拽预览 / 中止点」合成一张平面的运动场景。
 *
 * 可见规则：
 * - 选中且仍在运动的点：轨迹 + 全部节点标签（不需要按 Shift）；
 * - 按住 Shift：所有仍在运动的点都显示轨迹，未选中的点线更淡、只标首尾节点；
 * - 有中止点的任务：始终显示停止标记（不依赖选中 / Shift）；
 * - 被拖动 / 坐标预览 / 矢量预览占用的任务：旧轨迹与旧停止标记暂时隐藏。
 */
export function buildPlaneMotionScene(input: PlaneMotionSceneInput): PlaneMotionScene {
  const { tasks, now, size, selectedId, showAll, suppressedTaskIds, vectorPreview } = input;
  const empty: PlaneMotionScene = {
    trajectories: [],
    stopMarkers: [],
    labels: [],
    vector: null,
    selectedTaskId: null,
  };
  if (size.width <= 0 || size.height <= 0) return empty;

  const suppressed = suppressedTaskIds ?? new Set<string>();
  const vectorTaskId = vectorPreview?.taskId ?? null;
  const hidden = (taskId: string) => suppressed.has(taskId) || taskId === vectorTaskId;

  const activeTasks = tasks.filter((task) => isMotionActive(task, now) && !hidden(task.id));
  const selectedTask =
    selectedId !== null ? (activeTasks.find((task) => task.id === selectedId) ?? null) : null;
  const otherTasks = showAll ? activeTasks.filter((task) => task.id !== selectedId) : [];

  const trajectories: MotionTrajectoryView[] = [];
  for (const task of otherTasks) {
    const trajectory = buildMotionTrajectory(task, now, size, { labelMode: "ends" });
    if (trajectory) trajectories.push(trajectory);
  }
  let selectedTrajectory: MotionTrajectoryView | null = null;
  if (selectedTask) {
    selectedTrajectory = buildMotionTrajectory(selectedTask, now, size, { labelMode: "all" });
    if (selectedTrajectory) trajectories.push(selectedTrajectory);
  }

  const stopMarkers: MotionStopMarkerView[] = [];
  for (const task of tasks) {
    if (hidden(task.id)) continue;
    const marker = buildStopMarker(task, now, size);
    if (marker) stopMarkers.push(marker);
  }

  let vector: VectorDragModel | null = null;
  if (vectorPreview) {
    vector = buildVectorDragModel({
      taskId: vectorPreview.taskId,
      origin: vectorPreview.origin,
      pointerPx: vectorPreview.pointerPx,
      size,
      now,
    });
  }

  // 标签优先级：预览 > 选中 > 停止点 > Shift 全量的其它轨迹。
  // 前面的先摆，后面的负责避让，尽量不把重点标签挤走。
  const labelItems: MotionLabelItem[] = [];
  if (vector?.trajectory) {
    labelItems.push(...milestoneLabelItems(vector.trajectory, "preview"));
  }
  if (selectedTrajectory) {
    labelItems.push(...milestoneLabelItems(selectedTrajectory, "selected"));
  }
  const selectedStops = stopMarkers.filter((marker) => marker.taskId === selectedId);
  const otherStops = stopMarkers.filter((marker) => marker.taskId !== selectedId);
  for (const marker of [...selectedStops, ...otherStops]) {
    labelItems.push(stopLabelItem(marker, marker.taskId === selectedId ? "selected" : "all"));
  }
  const allTrajectories = trajectories.filter((trajectory) => trajectory !== selectedTrajectory);
  for (const trajectory of allTrajectories) {
    labelItems.push(...milestoneLabelItems(trajectory, "all"));
  }

  return {
    trajectories,
    stopMarkers,
    labels: layoutMotionLabels(labelItems, size),
    vector,
    selectedTaskId: selectedTask?.id ?? null,
  };
}
