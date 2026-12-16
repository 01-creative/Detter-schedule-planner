/**
 * 点的运动矢量：一个任务随时间在四象限平面上自然移动。
 *
 * 用户原话：
 *   「按住 ctrl+左键拖动可以从点上面拖出一个可视化的移动速度矢量赋予这个点
 *     （长度比较短的时候线性代表大小，超过常规距离之后改为对数刻度）…
 *     让一个点随着时间自然移动，比如变得越来越重要之类的。」
 *
 * 这里只放纯数学：位置计算、拖拽尺度映射、时间标尺选择、中止点。
 * 界面在 apps/web/src/features/quadrant；持久化字段见 entities.TaskSchema
 * （velocityX / velocityY / velocityAt / velocityStopAt）。
 *
 * 约定：坐标是 0..1 的归一化平面坐标；速度单位是「平面坐标 / 小时」。
 */

export const HOUR_MS = 60 * 60 * 1000;

/* -------------------------------------------------------------------------- */
/*                            拖拽距离 → 速度（线性 + 对数）                     */
/* -------------------------------------------------------------------------- */

/** 线性段的半径（像素）：这一段里拖得越远越快。 */
export const DRAG_LINEAR_RADIUS_PX = 120;
/** 拖到线性段边缘时的速度（平面/小时）：约 4 小时穿过整个平面。 */
export const DRAG_SPEED_AT_RADIUS = 0.25;
/** 对数段能拖到的最大速度（平面/小时）：约 30 分钟穿过整个平面。 */
export const DRAG_SPEED_MAX = 2;
/** 超过线性半径多少倍封顶（像素超过 10 倍半径按 10 倍算）。 */
export const DRAG_MAX_RATIO = 10;

/**
 * 拖拽距离（像素）→ 速度（平面坐标/小时）。
 *
 * 线性段（≤120px）：0 → 0.25/h，短距离好控制；
 * 对数段（>120px）：从 0.25 平滑升到 2.0/h，用对数让「再拖一点」还能继续加速，
 * 而不是一过阈值就爆表。两段在 120px 处连续（值都是 0.25）。
 */
export function speedFromDragPx(distancePx: number): number {
  const d = Math.max(0, Number.isFinite(distancePx) ? distancePx : 0);
  if (d <= DRAG_LINEAR_RADIUS_PX) {
    return (d / DRAG_LINEAR_RADIUS_PX) * DRAG_SPEED_AT_RADIUS;
  }
  const ratio = Math.min(d / DRAG_LINEAR_RADIUS_PX, DRAG_MAX_RATIO);
  const t = Math.log(ratio) / Math.log(DRAG_MAX_RATIO);
  return DRAG_SPEED_AT_RADIUS + (DRAG_SPEED_MAX - DRAG_SPEED_AT_RADIUS) * t;
}

export interface DragVelocity {
  velocityX: number;
  velocityY: number;
  /** 速度大小（平面/小时），界面读数用 */
  speed: number;
}

/**
 * 把一次拖动（从锚点拖到鼠标，单位像素）换算成速度矢量。
 *
 * 方向按「归一化平面」算（dx / 平面宽、dy / 平面高）：
 * 这样在屏幕上往右上拖，平面里也是往右上走，不被画布长宽比扭偏。
 */
export function velocityForDrag(
  dxPx: number,
  dyPx: number,
  planeWidth: number,
  planeHeight: number,
): DragVelocity {
  const lenPx = Math.hypot(dxPx, dyPx);
  if (lenPx < 1e-6 || planeWidth <= 0 || planeHeight <= 0) {
    return { velocityX: 0, velocityY: 0, speed: 0 };
  }
  const speed = speedFromDragPx(lenPx);
  const nx = dxPx / planeWidth;
  const ny = dyPx / planeHeight;
  const nlen = Math.hypot(nx, ny) || 1;
  return { velocityX: speed * (nx / nlen), velocityY: speed * (ny / nlen), speed };
}

/* -------------------------------------------------------------------------- */
/*                                 位置计算                                   */
/* -------------------------------------------------------------------------- */

export interface MotionPoint {
  x: number;
  y: number;
}

export interface MotionTask {
  posX: number;
  posY: number;
  velocityX?: number | null;
  velocityY?: number | null;
  velocityAt?: number | null;
  velocityStopAt?: number | null;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** 有速度、且有锚点时刻，才算是「动着的点」。 */
export function hasMotion(task: MotionTask): boolean {
  const vx = finiteOr(task.velocityX, 0);
  const vy = finiteOr(task.velocityY, 0);
  return (
    (vx !== 0 || vy !== 0) &&
    typeof task.velocityAt === "number" &&
    Number.isFinite(task.velocityAt)
  );
}

/** 速度大小（平面/小时）；静止的点返回 0。 */
export function motionSpeed(task: MotionTask): number {
  if (!hasMotion(task)) return 0;
  return Math.hypot(finiteOr(task.velocityX, 0), finiteOr(task.velocityY, 0));
}

/**
 * 某个绝对时刻的位置。
 *
 * 锚点是 (posX, posY) @ velocityAt；按速度线性前进；如果设了中止时刻，
 * 到点之后停在终点。坐标始终夹在 0..1（越界就停在边界上）。
 */
export function positionAt(task: MotionTask, atMs: number): MotionPoint {
  const anchorX = clamp01(finiteOr(task.posX, 0.44));
  const anchorY = clamp01(finiteOr(task.posY, 0.44));
  if (!hasMotion(task)) return { x: anchorX, y: anchorY };

  const anchorAt = finiteOr(task.velocityAt, 0);
  const stopAt =
    typeof task.velocityStopAt === "number" && Number.isFinite(task.velocityStopAt)
      ? task.velocityStopAt
      : null;
  const effectiveAt = stopAt !== null ? Math.min(atMs, stopAt) : atMs;
  const elapsedHours = Math.max(0, (effectiveAt - anchorAt) / HOUR_MS);

  return {
    x: clamp01(anchorX + finiteOr(task.velocityX, 0) * elapsedHours),
    y: clamp01(anchorY + finiteOr(task.velocityY, 0) * elapsedHours),
  };
}

/** 「现在」的位置（计划、渲染、点击判定统一用这个）。 */
export function effectivePosition(task: MotionTask, now: number): MotionPoint {
  return positionAt(task, now);
}

/* -------------------------------------------------------------------------- */
/*                            预测路线的关键时间节点                             */
/* -------------------------------------------------------------------------- */

/**
 * 候选时间标尺（分钟）。都是人看着舒服的「整数」：
 * 10 分钟 → 半小时 → 几小时 → 半天 → 几天 → 几个月。
 *
 * 为什么要标尺：用户说「时间间隔不是固定的，而是根据速度大小计算合适的
 * 并在附近取一些相对'整数'的时间标尺」。用固定档位而不是任意算一个数，
 * 标签才读得出来（「20 分钟后」比「17.3 分钟后」有用）。
 */
export const MOTION_TIME_STEPS_MIN = [
  10, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1080, 1440, 2160, 2880, 4320, 5760, 7200,
  10080, 14400, 20160, 28800, 43200, 86400, 129600, 259200,
] as const;

/** 相邻两个节点在平面上至少隔多远（占平面边长的比例）。 */
export const MILESTONE_TARGET_SPACING = 0.14;
/** 默认标几个节点：太快时 10/20/30 分钟，慢时 12/24/36 小时。 */
export const MILESTONE_COUNT = 3;
/** 最远预测到多久以后（太慢的点再往后没有意义）。 */
export const MOTION_MAX_HORIZON_HOURS = 180 * 24;

/**
 * 按速度选一个「整数」时间步长（分钟）。
 *
 * 找最小的档位，使这一步走出的距离 ≥ MILESTONE_TARGET_SPACING；
 * 这样不论快慢，画面上相邻节点的间距大致一致，标签又都是整数。
 */
export function pickTimeStepMinutes(speedPerHour: number): number | null {
  if (!Number.isFinite(speedPerHour) || speedPerHour <= 0) return null;
  for (const step of MOTION_TIME_STEPS_MIN) {
    const travelled = speedPerHour * (step / 60);
    if (travelled >= MILESTONE_TARGET_SPACING) return step;
  }
  return MOTION_TIME_STEPS_MIN[MOTION_TIME_STEPS_MIN.length - 1]!;
}

export interface MotionMilestone {
  /** 绝对时刻（ms） */
  atMs: number;
  /** 相对现在多少分钟（用于「20 分钟后」这类标签） */
  minutesFromNow: number;
  x: number;
  y: number;
}

/**
 * 预测路线上要标出的几个关键节点。
 *
 * - 从 now 起，每隔 step 分钟标一个，最多 MILESTONE_COUNT 个；
 * - 不超过最远视野；如果设了中止点，则不越过中止点；
 * - 静止的点返回空数组。
 */
export function motionMilestones(
  task: MotionTask,
  now: number,
  options: { count?: number; horizonHours?: number } = {},
): MotionMilestone[] {
  const speed = motionSpeed(task);
  if (speed <= 0) return [];
  const step = pickTimeStepMinutes(speed);
  if (step === null) return [];

  const stopAt =
    typeof task.velocityStopAt === "number" && Number.isFinite(task.velocityStopAt)
      ? task.velocityStopAt
      : null;
  if (stopAt !== null && stopAt <= now) return [];

  const count = options.count ?? MILESTONE_COUNT;
  const horizonMs = (options.horizonHours ?? MOTION_MAX_HORIZON_HOURS) * HOUR_MS;
  const marks: MotionMilestone[] = [];
  for (let k = 1; k <= count; k += 1) {
    const atMs = now + k * step * 60_000;
    if (atMs - now > horizonMs) break;
    if (stopAt !== null && atMs > stopAt) break;
    const p = positionAt(task, atMs);
    marks.push({ atMs, minutesFromNow: k * step, x: p.x, y: p.y });
  }
  return marks;
}

/** 把「多少分钟后」写成短标签：20 分钟 / 3 小时 / 2 天。 */
export function formatMilestone(minutes: number): string {
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 24 * 60) {
    const hours = minutes / 60;
    return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`;
  }
  const days = minutes / (24 * 60);
  return `${Number.isInteger(days) ? days : days.toFixed(1)} 天`;
}

/* -------------------------------------------------------------------------- */
/*                          中止点 / 锚点 / 清除矢量                           */
/* -------------------------------------------------------------------------- */

/** 一次运动字段更新：直接合并进任务 patch 即可。 */
export interface MotionPatch {
  posX: number;
  posY: number;
  velocityX: number;
  velocityY: number;
  velocityAt: number | null;
  velocityStopAt: number | null;
}

function stopAtOf(task: MotionTask): number | null {
  return typeof task.velocityStopAt === "number" && Number.isFinite(task.velocityStopAt)
    ? task.velocityStopAt
    : null;
}

/**
 * 给一个点设置新的运动矢量：锚点固定在它「现在」的位置，从此刻开始按新速度移动。
 * 会清掉已有的中止点（新矢量 = 新的路线）。
 */
export function setMotion(
  task: MotionTask,
  velocity: { velocityX: number; velocityY: number },
  now: number,
): MotionPatch {
  const anchor = effectivePosition(task, now);
  return {
    posX: anchor.x,
    posY: anchor.y,
    velocityX: velocity.velocityX,
    velocityY: velocity.velocityY,
    velocityAt: now,
    velocityStopAt: null,
  };
}

/** 清除运动矢量：点停在它「现在」所在的位置。 */
export function clearMotion(task: MotionTask, now: number): MotionPatch {
  const anchor = effectivePosition(task, now);
  return {
    posX: anchor.x,
    posY: anchor.y,
    velocityX: 0,
    velocityY: 0,
    velocityAt: null,
    velocityStopAt: null,
  };
}

/**
 * 普通拖动（不带 Ctrl）移动了一个正在运动的点：把锚点挪到新位置，速度保持不变。
 * 已经过去的中止点作废；还没到点的中止点保留。
 */
export function reanchorAfterDrag(task: MotionTask, next: MotionPoint, now: number): MotionPatch {
  const moving = hasMotion(task);
  const stop = stopAtOf(task);
  const x = clamp01(next.x);
  const y = clamp01(next.y);
  return {
    posX: x,
    posY: y,
    velocityX: moving ? finiteOr(task.velocityX, 0) : 0,
    velocityY: moving ? finiteOr(task.velocityY, 0) : 0,
    velocityAt: moving ? now : null,
    velocityStopAt: moving && stop !== null && stop > now ? stop : null,
  };
}

/** 取消中止点：从当前所在位置继续按原速度走。 */
export function releaseStop(task: MotionTask, now: number): MotionPatch {
  const anchor = effectivePosition(task, now);
  return {
    posX: anchor.x,
    posY: anchor.y,
    velocityX: finiteOr(task.velocityX, 0),
    velocityY: finiteOr(task.velocityY, 0),
    velocityAt: now,
    velocityStopAt: null,
  };
}

/**
 * 点击预测路线上的某个点 → 得到「按当前速度，什么时候会走到那里」。
 *
 * 用投影算：把点击点投到射线上，得到已走过的时间。只对未来轨迹有意义，
 * 所以结果夹在 [now, 中止时刻] 之间。静止的点返回 null。
 */
export function arrivalMsForPoint(
  task: MotionTask,
  point: MotionPoint,
  now: number,
): number | null {
  if (!hasMotion(task)) return null;
  const vx = finiteOr(task.velocityX, 0);
  const vy = finiteOr(task.velocityY, 0);
  const speedSq = vx * vx + vy * vy;
  if (speedSq <= 1e-12) return null;

  const anchorX = clamp01(finiteOr(task.posX, 0.44));
  const anchorY = clamp01(finiteOr(task.posY, 0.44));
  const hours = ((clamp01(point.x) - anchorX) * vx + (clamp01(point.y) - anchorY) * vy) / speedSq;
  const anchorAt = finiteOr(task.velocityAt, now);
  let arrival = anchorAt + hours * HOUR_MS;
  const stop = stopAtOf(task);
  if (stop !== null) arrival = Math.min(arrival, stop);
  return Math.max(now, arrival);
}

/**
 * 在预测路线的某一点设置中止点，并让点在那个时刻**正好到达**该点。
 *
 * 为什么不直接把中止时刻记成投影时间：用户在弹出的对话框里可能把时间改早/改晚。
 * 改了时间还要停在同一位置，只能按「当前位置 → 目标点 / 剩余时间」重算速度——
 * 方向不变、快慢变。重算时从**当前**位置重新锚定，避免读秒时点瞬移。
 *
 * 返回 null 表示时间不合法（不晚于现在）。
 */
export function stopAtPoint(
  task: MotionTask,
  clicked: MotionPoint,
  chosenMs: number,
  now: number,
): MotionPatch | null {
  if (!Number.isFinite(chosenMs) || chosenMs <= now) return null;
  const anchor = effectivePosition(task, now);
  const hours = (chosenMs - now) / HOUR_MS;
  const targetX = clamp01(clicked.x);
  const targetY = clamp01(clicked.y);
  const clampSpeed = (value: number) => Math.min(10, Math.max(-10, value));
  return {
    posX: anchor.x,
    posY: anchor.y,
    velocityX: clampSpeed((targetX - anchor.x) / hours),
    velocityY: clampSpeed((targetY - anchor.y) / hours),
    velocityAt: now,
    velocityStopAt: chosenMs,
  };
}

/** 速度读数：0.25 平面/小时 → 「约 4 小时穿过平面」。 */
export function describeSpeed(speedPerHour: number): string {
  if (!Number.isFinite(speedPerHour) || speedPerHour <= 0) return "静止";
  const hours = 1 / speedPerHour;
  if (hours < 1) return `约 ${Math.round(hours * 60)} 分钟穿过平面`;
  if (hours < 48) {
    const shown = Number.isInteger(hours)
      ? String(hours)
      : hours < 10
        ? hours.toFixed(1)
        : String(Math.round(hours));
    return `约 ${shown} 小时穿过平面`;
  }
  return `约 ${Math.round(hours / 24)} 天穿过平面`;
}
