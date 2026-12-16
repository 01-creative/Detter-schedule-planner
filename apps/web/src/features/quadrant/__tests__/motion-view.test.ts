import { describe, expect, it } from "vitest";
import { TaskSchema } from "@detter/shared";
import type { Task } from "@detter/shared";
import { computeBoardStats } from "../stats";
import {
  applyEffectivePoints,
  boundaryArrivalMs,
  buildMotionDetail,
  buildMotionTrajectory,
  buildPlaneMotionScene,
  buildStopMarker,
  buildVectorDragModel,
  currentPointOf,
  defaultStopTimeMs,
  describeDirection,
  effectiveQuadrantOf,
  formatAxisPosition,
  formatLocalMoment,
  formatSpeedValue,
  isLogScaleDrag,
  isMotionActive,
  isMotionStopped,
  isVectorDragActive,
  layoutMotionLabels,
  motionStatusLine,
  speedReadout,
  VECTOR_DRAG_MIN_PX,
} from "../motion-view";

/**
 * 运动矢量视图模型的纯函数测试。
 *
 * 这里覆盖的是浏览器验收里最容易「看着差不多、其实算错」的东西：
 * - 有效位置 & 象限统计（点跨过中轴后角标要跟着变）；
 * - 8 向方向描述、速度读数、对数刻度徽标；
 * - 预测轨迹的节点 / 夹取 / 停止点 / 极慢速度的方向线兜底；
 * - 节点标签避让与平面边界；
 * - 矢量拖拽预览模型（线性 + 对数 + 指针拖出平面）；
 * - 场景合成（选中 / Shift 全量 / 拖动抑制 / 矢量预览）。
 */

/** 用本地时间构造，避免测试机时区影响「今天 / 明天」文案 */
const NOW = new Date(2026, 11, 16, 10, 0, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const SIZE = { width: 1000, height: 600 };

function makeTask(patch: Partial<Task> & { id: string }): Task {
  return TaskSchema.parse({
    title: `任务 ${patch.id}`,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  });
}

function movingTask(
  patch: Partial<Task> & { id: string; velocityX: number; velocityY: number },
): Task {
  return makeTask({
    posX: 0.4,
    posY: 0.4,
    velocityAt: NOW,
    velocityStopAt: null,
    ...patch,
  });
}

/* -------------------------------------------------------------------------- */
/*                              有效位置 / 统计                                */
/* -------------------------------------------------------------------------- */

describe("applyEffectivePoints / currentPointOf：显示位置按时间推进", () => {
  it("运动点在 now 时刻按速度前进，quadrant 同步重算", () => {
    const task = movingTask({
      id: "moving",
      posX: 0.4,
      posY: 0.4,
      quadrant: 2,
      velocityX: 1,
      velocityY: 0,
    });
    const later = NOW + 30 * MINUTE;
    const [derived] = applyEffectivePoints([task], later);
    expect(derived!.posX).toBeCloseTo(0.9, 6);
    expect(derived!.posY).toBeCloseTo(0.4, 6);
    // 锚点在 Q2（0.4, 0.4），半小时后 x=0.9 → 跨进 Q1
    expect(derived!.quadrant).toBe(1);
    // 原始任务（锚点语义）不被修改
    expect(task.posX).toBe(0.4);
    expect(task.quadrant).toBe(2);
  });

  it("静止任务原样返回（同一个对象引用），不会被时钟推动", () => {
    const task = makeTask({ id: "still", posX: 0.3, posY: 0.7 });
    const tasks = applyEffectivePoints([task], NOW + 10 * HOUR);
    expect(tasks[0]).toBe(task);
    expect(tasks[0]!.posX).toBe(0.3);
    expect(tasks[0]!.posY).toBe(0.7);
  });

  it("到中止点之后停在终点，不再继续前进", () => {
    const task = movingTask({
      id: "stopped",
      posX: 0.4,
      posY: 0.4,
      quadrant: 2,
      velocityX: 1,
      velocityY: 0,
      velocityAt: NOW,
      velocityStopAt: NOW + 15 * MINUTE,
    });
    const atStop = applyEffectivePoints([task], NOW + 15 * MINUTE)[0]!;
    const longAfter = applyEffectivePoints([task], NOW + 5 * HOUR)[0]!;
    expect(atStop.posX).toBeCloseTo(0.65, 6);
    expect(longAfter.posX).toBeCloseTo(0.65, 6);
    expect(longAfter.quadrant).toBe(1);
  });

  it("computeBoardStats 的象限计数基于有效位置：点跨过中轴后 Q2 占比跟着变", () => {
    const task = movingTask({
      id: "mover",
      posX: 0.4,
      posY: 0.4,
      quadrant: 2,
      velocityX: 1,
      velocityY: 0,
    });
    const before = computeBoardStats(applyEffectivePoints([task], NOW), NOW);
    expect(before.quadrants).toEqual({ 1: 0, 2: 1, 3: 0, 4: 0 });
    expect(before.q2Share).toBe(100);

    const later = NOW + 30 * MINUTE;
    const after = computeBoardStats(applyEffectivePoints([task], later), later);
    expect(after.quadrants).toEqual({ 1: 1, 2: 0, 3: 0, 4: 0 });
    expect(after.q2Share).toBe(0);
  });

  it("currentPointOf / effectiveQuadrantOf 对静止与运动任务分别给出正确结果", () => {
    const still = makeTask({ id: "still", posX: 0.3, posY: 0.7, quadrant: 4 });
    expect(currentPointOf(still, NOW)).toEqual({ x: 0.3, y: 0.7 });
    expect(effectiveQuadrantOf(still, NOW)).toBe(4);

    const moving = movingTask({
      id: "moving",
      posX: 0.4,
      posY: 0.4,
      velocityX: 1,
      velocityY: 0,
    });
    expect(currentPointOf(moving, NOW + 30 * MINUTE)).toEqual({ x: 0.9, y: 0.4 });
    expect(effectiveQuadrantOf(moving, NOW + 30 * MINUTE)).toBe(1);
  });

  it("isMotionActive / isMotionStopped 在到达中止点前后互斥", () => {
    const task = movingTask({
      id: "m",
      velocityX: 0.5,
      velocityY: 0,
      velocityAt: NOW,
      velocityStopAt: NOW + HOUR,
    });
    expect(isMotionActive(task, NOW)).toBe(true);
    expect(isMotionStopped(task, NOW)).toBe(false);
    expect(isMotionActive(task, NOW + HOUR)).toBe(false);
    expect(isMotionStopped(task, NOW + HOUR)).toBe(true);
    // 没有速度的点永远不算「在运动」
    const still = makeTask({ id: "s" });
    expect(isMotionActive(still, NOW)).toBe(false);
    expect(isMotionStopped(still, NOW)).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/*                            方向描述 / 速度读数                              */
/* -------------------------------------------------------------------------- */

describe("describeDirection：8 向箭头 + 人话 + 角度", () => {
  const cases = [
    { v: [1, 0], arrow: "→", phrase: "更紧急", angle: 0, sector: 0 },
    { v: [1, -1], arrow: "↗", phrase: "更紧急、更重要", angle: 45, sector: 1 },
    { v: [0, -1], arrow: "↑", phrase: "更重要", angle: 90, sector: 2 },
    { v: [-1, -1], arrow: "↖", phrase: "更不紧急、更重要", angle: 135, sector: 3 },
    { v: [-1, 0], arrow: "←", phrase: "更不紧急", angle: 180, sector: 4 },
    { v: [-1, 1], arrow: "↙", phrase: "更不紧急、更不重要", angle: 225, sector: 5 },
    { v: [0, 1], arrow: "↓", phrase: "更不重要", angle: 270, sector: 6 },
    { v: [1, 1], arrow: "↘", phrase: "更紧急、更不重要", angle: 315, sector: 7 },
  ] as const;

  for (const entry of cases) {
    it(`(${entry.v[0]}, ${entry.v[1]}) → ${entry.arrow} ${entry.phrase} ${entry.angle}°`, () => {
      expect(describeDirection(entry.v[0], entry.v[1])).toMatchObject({
        arrow: entry.arrow,
        phrase: entry.phrase,
        angleDeg: entry.angle,
        sector: entry.sector,
      });
    });
  }

  it("零速度 / 非法值 → 静止", () => {
    expect(describeDirection(0, 0)).toEqual({
      arrow: "·",
      phrase: "静止",
      angleDeg: null,
      sector: null,
    });
    expect(describeDirection(Number.NaN, 0).phrase).toBe("静止");
  });

  it("方向按屏幕坐标解释：x>0 更紧急，y>0 更不重要（向下）", () => {
    expect(describeDirection(0.8, 0.1).phrase).toBe("更紧急");
    expect(describeDirection(0.1, 0.8).phrase).toBe("更不重要");
  });
});

describe("速度读数 / 线性与对数刻度", () => {
  it("formatSpeedValue：去掉无意义尾零，小速度多留一位", () => {
    expect(formatSpeedValue(0)).toBe("0");
    expect(formatSpeedValue(0.25)).toBe("0.25");
    expect(formatSpeedValue(0.5)).toBe("0.5");
    expect(formatSpeedValue(1)).toBe("1");
    expect(formatSpeedValue(2)).toBe("2");
    expect(formatSpeedValue(0.05)).toBe("0.05");
    expect(formatSpeedValue(0.0083)).toBe("0.0083");
  });

  it("speedReadout：速度 X/h · 约 Y 穿过平面", () => {
    expect(speedReadout(0)).toBe("速度 0/h · 静止");
    expect(speedReadout(0.25)).toBe("速度 0.25/h · 约 4 小时穿过平面");
    expect(speedReadout(2)).toBe("速度 2/h · 约 30 分钟穿过平面");
    expect(speedReadout(0.5)).toBe("速度 0.5/h · 约 2 小时穿过平面");
  });

  it("isLogScaleDrag：只有超过线性半径（120px）才进入对数刻度", () => {
    expect(isLogScaleDrag(0)).toBe(false);
    expect(isLogScaleDrag(119.9)).toBe(false);
    expect(isLogScaleDrag(120)).toBe(false);
    expect(isLogScaleDrag(120.1)).toBe(true);
    expect(isLogScaleDrag(Number.NaN)).toBe(false);
  });

  it("isVectorDragActive：4px 阈值", () => {
    expect(isVectorDragActive(VECTOR_DRAG_MIN_PX - 0.01)).toBe(false);
    expect(isVectorDragActive(VECTOR_DRAG_MIN_PX)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/*                              时间文案 / 中止点                               */
/* -------------------------------------------------------------------------- */

describe("formatLocalMoment：今天 / 明天 / 昨天 / 具体日期", () => {
  it("同一天 → 今天 HH:mm", () => {
    expect(formatLocalMoment(NOW + 2 * HOUR, NOW)).toBe("今天 12:00");
  });

  it("次日 → 明天 HH:mm；前一日 → 昨天 HH:mm", () => {
    const tomorrow = new Date(2026, 11, 17, 9, 5, 0, 0).getTime();
    expect(formatLocalMoment(tomorrow, NOW)).toBe("明天 09:05");
    const yesterday = new Date(2026, 11, 15, 18, 10, 0, 0).getTime();
    expect(formatLocalMoment(yesterday, NOW)).toBe("昨天 18:10");
  });

  it("同年其它日期 → M月D日 HH:mm；跨年带年份", () => {
    expect(formatLocalMoment(new Date(2026, 11, 20, 8, 0, 0, 0).getTime(), NOW)).toBe(
      "12月20日 08:00",
    );
    expect(formatLocalMoment(new Date(2027, 0, 2, 8, 0, 0, 0).getTime(), NOW)).toBe(
      "2027年1月2日 08:00",
    );
  });
});

describe("motionStatusLine：悬停卡 / peek 的小字", () => {
  it("静止点返回 null", () => {
    expect(motionStatusLine(makeTask({ id: "s" }), NOW)).toBeNull();
  });

  it("运动中 → 速度", () => {
    const task = movingTask({ id: "m", velocityX: 0.25, velocityY: 0 });
    expect(motionStatusLine(task, NOW)).toBe("运动中 · 约 4 小时穿过平面");
  });

  it("有中止点 → 附上停止时刻；到点后 → 已停止", () => {
    const task = movingTask({
      id: "m",
      velocityX: 0.25,
      velocityY: 0,
      velocityStopAt: NOW + 2 * HOUR,
    });
    expect(motionStatusLine(task, NOW)).toBe("运动中 · 约 4 小时穿过平面 · 将在 今天 12:00 停止");
    expect(motionStatusLine(task, NOW + 3 * HOUR)).toBe("已停止 · 今天 12:00 停在终点");
  });
});

describe("defaultStopTimeMs：到达时间默认值向上取整到分钟", () => {
  it("非整分钟向上取整", () => {
    const arrival = new Date(2026, 11, 16, 14, 32, 20, 0).getTime();
    expect(defaultStopTimeMs(arrival, NOW)).toBe(new Date(2026, 11, 16, 14, 33, 0, 0).getTime());
  });

  it("正好整分钟保持不变", () => {
    const arrival = new Date(2026, 11, 16, 14, 33, 0, 0).getTime();
    expect(defaultStopTimeMs(arrival, NOW)).toBe(arrival);
  });

  it("预计到达已不晚于现在 → 取下一分钟，保证默认值合法", () => {
    const arrival = new Date(2026, 11, 16, 9, 0, 0, 0).getTime();
    expect(defaultStopTimeMs(arrival, NOW)).toBe(new Date(2026, 11, 16, 10, 1, 0, 0).getTime());
    const nowAtMinute = new Date(2026, 11, 16, 10, 0, 0, 0).getTime();
    expect(defaultStopTimeMs(nowAtMinute, nowAtMinute)).toBe(
      new Date(2026, 11, 16, 10, 1, 0, 0).getTime(),
    );
  });

  it("arrival 为 null 时退化为 30 分钟后并向上取整", () => {
    const now = new Date(2026, 11, 16, 10, 0, 10, 0).getTime();
    expect(defaultStopTimeMs(null, now)).toBe(new Date(2026, 11, 16, 10, 31, 0, 0).getTime());
  });
});

describe("boundaryArrivalMs：预计到达边界", () => {
  it("取四条边里最早撞上的时间", () => {
    const task = movingTask({ id: "m", velocityX: 0.5, velocityY: 0.5 });
    // 0.4 → 1 需要 0.6/0.5 = 1.2h
    expect(boundaryArrivalMs(task, NOW)).toBeCloseTo(NOW + 1.2 * HOUR, 6);
  });

  it("向左/向上同样计算；已在边界且朝外 = 现在", () => {
    const left = movingTask({ id: "l", velocityX: -1, velocityY: 0 });
    expect(boundaryArrivalMs(left, NOW)).toBeCloseTo(NOW + 0.4 * HOUR, 6);
    const out = movingTask({ id: "o", posX: 1, posY: 0.5, velocityX: 0.5, velocityY: 0 });
    expect(boundaryArrivalMs(out, NOW)).toBe(NOW);
  });

  it("静止点返回 null", () => {
    expect(boundaryArrivalMs(makeTask({ id: "s" }), NOW)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/*                            详情面板的运动区块                                */
/* -------------------------------------------------------------------------- */

describe("buildMotionDetail：速度 / 方向 / 节点 / 中止点 / 边界", () => {
  it("运动中的点：速度、方向、3 个关键节点与预计到达边界", () => {
    const task = movingTask({
      id: "m",
      posX: 0.4,
      posY: 0.4,
      velocityX: 0.5,
      velocityY: -0.25,
    });
    const detail = buildMotionDetail(task, NOW);
    expect(detail.moving).toBe(true);
    expect(detail.active).toBe(true);
    expect(detail.speedLine).toBe("0.56/h · 约 1.8 小时穿过平面");
    expect(detail.directionLine).toBe("↗ 更紧急、更重要 · 27°");
    expect(detail.milestones.map((m) => m.label)).toEqual(["20 分钟后", "40 分钟后", "1 小时后"]);
    // +20 分钟：x=0.4+0.5/3=0.5667，y=0.4-0.25/3=0.3167
    expect(detail.milestones[0]!.target).toBe("紧急 0.57 · 重要 0.68");
    // +60 分钟：x=0.4+0.5=0.9，y=0.4-0.25=0.15 → 重要度 0.85
    expect(detail.milestones[2]!.target).toBe("紧急 0.90 · 重要 0.85");
    expect(detail.stop).toBeNull();
    expect(detail.boundary?.text).toBe("预计约 1.2 小时后到达边界（今天 11:12）");
    expect(detail.milestonesHint).toBeNull();
  });

  it("有中止点：显示「将在 … 停在 …」，不再显示边界预计", () => {
    const task = movingTask({
      id: "m",
      posX: 0.4,
      posY: 0.4,
      velocityX: 1,
      velocityY: 0,
      velocityStopAt: NOW + 2 * HOUR,
    });
    const detail = buildMotionDetail(task, NOW);
    expect(detail.stop).toMatchObject({
      reached: false,
      momentText: "今天 12:00",
      coordinateText: "紧急 1.00 · 重要 0.60",
      line: "将在 今天 12:00 停在 紧急 1.00 · 重要 0.60",
    });
    expect(detail.boundary).toBeNull();
  });

  it("已到中止点：状态为已停止、没有后续节点", () => {
    const stopAt = NOW - 1 * HOUR;
    const task = movingTask({
      id: "m",
      posX: 0.5,
      posY: 0.5,
      velocityX: 0.5,
      velocityY: 0,
      velocityAt: NOW - 3 * HOUR,
      velocityStopAt: stopAt,
    });
    const detail = buildMotionDetail(task, NOW);
    expect(detail.moving).toBe(true);
    expect(detail.active).toBe(false);
    expect(detail.milestones).toEqual([]);
    expect(detail.milestonesHint).toBe("已到达中止点，不再移动。");
    expect(detail.stop?.reached).toBe(true);
    expect(detail.stop?.line).toBe("已在 今天 09:00 停在 紧急 1.00 · 重要 0.50");
    expect(detail.boundary).toBeNull();
  });

  it("只有中止点、没有速度：状态静止、明确提示不会移动", () => {
    const task = makeTask({
      id: "zero",
      posX: 0.3,
      posY: 0.7,
      velocityStopAt: NOW + HOUR,
    });
    const detail = buildMotionDetail(task, NOW);
    expect(detail.moving).toBe(false);
    expect(detail.active).toBe(false);
    expect(detail.speedLine).toBe("静止");
    expect(detail.directionLine).toBe("静止");
    expect(detail.milestones).toEqual([]);
    expect(detail.milestonesHint).toBe("当前没有运动矢量：点不会移动。");
    expect(detail.stop?.line).toBe("将在 今天 11:00 停在 紧急 0.30 · 重要 0.30");
  });

  it("formatAxisPosition 把 y 换算成重要度并保留两位", () => {
    expect(formatAxisPosition(0.72, 0.2)).toBe("紧急 0.72 · 重要 0.80");
    expect(formatAxisPosition(1.4, -0.4)).toBe("紧急 1.00 · 重要 1.00");
    expect(formatAxisPosition(-1, 2)).toBe("紧急 0.00 · 重要 0.00");
  });
});

/* -------------------------------------------------------------------------- */
/*                               预测轨迹                                     */
/* -------------------------------------------------------------------------- */

describe("buildMotionTrajectory：虚线路径、节点与兜底", () => {
  it("从当前位置出发，穿过关键节点，末尾带箭头", () => {
    const task = movingTask({ id: "m", posX: 0.4, posY: 0.4, velocityX: 1, velocityY: 0 });
    const trajectory = buildMotionTrajectory(task, NOW, SIZE)!;
    expect(trajectory).not.toBeNull();
    expect(trajectory.start).toEqual({ x: 400, y: 240 });
    // 速度 1/h → 10 分钟一个节点（0.1667 ≥ 0.14）
    expect(trajectory.milestones.map((m) => m.label)).toEqual([
      "10 分钟后",
      "20 分钟后",
      "30 分钟后",
    ]);
    expect(trajectory.milestones.map((m) => Math.round(m.px))).toEqual([567, 733, 900]);
    expect(trajectory.milestones.every((m) => m.py === 240)).toBe(true);
    expect(trajectory.end.x).toBeCloseTo(900, 1);
    expect(trajectory.pathD).toBe("M 400 240 L 566.67 240 L 733.33 240 L 900 240");
    expect(trajectory.hitD).toBe(trajectory.pathD);
    expect(trajectory.lengthPx).toBeCloseTo(500, 1);
    expect(trajectory.arrow).not.toBeNull();
    expect(trajectory.arrow![0]).toEqual({ x: 900, y: 240 });
    expect(trajectory.usedFallbackDirection).toBe(false);
  });

  it("labelMode=ends 只给首尾节点标签", () => {
    const task = movingTask({ id: "m", velocityX: 1, velocityY: 0 });
    const trajectory = buildMotionTrajectory(task, NOW, SIZE, { labelMode: "ends" })!;
    expect(trajectory.milestones.map((m) => m.showLabel)).toEqual([true, false, true]);
  });

  it("有中止点：路径终点是中止点（即使还没到下一个节点）", () => {
    const task = movingTask({
      id: "m",
      posX: 0.4,
      posY: 0.4,
      velocityX: 0.5,
      velocityY: 0,
      velocityStopAt: NOW + 30 * MINUTE,
    });
    const trajectory = buildMotionTrajectory(task, NOW, SIZE)!;
    // 速度 0.5/h → 20 分钟一节点；30 分钟时停在 0.65
    expect(trajectory.milestones).toHaveLength(1);
    expect(trajectory.milestones[0]!.label).toBe("20 分钟后");
    expect(trajectory.end.x).toBeCloseTo(650, 1);
    expect(trajectory.end.y).toBeCloseTo(240, 1);
    expect(trajectory.lengthPx).toBeCloseTo(250, 1);
  });

  it("到中止时刻后不再有未来轨迹", () => {
    const task = movingTask({
      id: "m",
      velocityX: 0.5,
      velocityY: 0,
      velocityStopAt: NOW,
    });
    expect(buildMotionTrajectory(task, NOW, SIZE)).toBeNull();
  });

  it("贴边时节点被夹在平面内，不会画出平面", () => {
    const task = movingTask({ id: "m", posX: 0.9, posY: 0.5, velocityX: 2, velocityY: 0 });
    const trajectory = buildMotionTrajectory(task, NOW, SIZE)!;
    expect(trajectory.start.x).toBeCloseTo(900, 1);
    for (const milestone of trajectory.milestones) {
      expect(milestone.px).toBeGreaterThanOrEqual(0);
      expect(milestone.px).toBeLessThanOrEqual(SIZE.width);
      expect(milestone.py).toBeGreaterThanOrEqual(0);
      expect(milestone.py).toBeLessThanOrEqual(SIZE.height);
    }
    expect(trajectory.end.x).toBeCloseTo(1000, 1);
    expect(trajectory.lengthPx).toBeCloseTo(100, 1);
  });

  it("速度极慢、节点都挤在起点时，退化成一根方向线", () => {
    const task = movingTask({
      id: "m",
      posX: 0.5,
      posY: 0.5,
      velocityX: 1e-7,
      velocityY: 0,
    });
    const trajectory = buildMotionTrajectory(task, NOW, SIZE)!;
    expect(trajectory.usedFallbackDirection).toBe(true);
    expect(trajectory.points).toHaveLength(2);
    expect(trajectory.lengthPx).toBeCloseTo(48, 1);
    expect(trajectory.end.x).toBeCloseTo(548, 1);
    expect(trajectory.arrow).not.toBeNull();
  });

  it("已经在边界且继续朝外：不画反向箭头，路径长度为 0", () => {
    const task = movingTask({ id: "m", posX: 1, posY: 0.5, velocityX: 0.5, velocityY: 0 });
    const trajectory = buildMotionTrajectory(task, NOW, SIZE)!;
    expect(trajectory.usedFallbackDirection).toBe(false);
    expect(trajectory.lengthPx).toBe(0);
    expect(trajectory.arrow).toBeNull();
  });

  it("没有矢量 / 平面尺寸为 0 / 已停止 → null", () => {
    expect(buildMotionTrajectory(makeTask({ id: "s" }), NOW, SIZE)).toBeNull();
    expect(
      buildMotionTrajectory(movingTask({ id: "m", velocityX: 1, velocityY: 0 }), NOW, {
        width: 0,
        height: 0,
      }),
    ).toBeNull();
  });
});

describe("buildStopMarker：停止标记", () => {
  it("停在中止时刻的位置，带「在此停止 · 时间」标签", () => {
    const task = movingTask({
      id: "m",
      posX: 0.4,
      posY: 0.4,
      velocityX: 1,
      velocityY: 0,
      velocityStopAt: NOW + 2 * HOUR,
    });
    const marker = buildStopMarker(task, NOW, SIZE)!;
    expect(marker.taskId).toBe("m");
    expect(marker.reached).toBe(false);
    // 2 小时后 x 会被夹到 1
    expect(marker.px).toBeCloseTo(1000, 1);
    expect(marker.py).toBeCloseTo(240, 1);
    expect(marker.label).toBe("在此停止 · 今天 12:00");
    expect(marker.id).toBe("m:stop");
  });

  it("到点后 reached=true；没有中止点返回 null", () => {
    const task = movingTask({
      id: "m",
      posX: 0.5,
      posY: 0.5,
      velocityX: 0.5,
      velocityY: 0,
      velocityStopAt: NOW + HOUR,
    });
    expect(buildStopMarker(task, NOW + HOUR, SIZE)?.reached).toBe(true);
    expect(buildStopMarker(makeTask({ id: "s" }), NOW, SIZE)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/*                              节点标签避让                                   */
/* -------------------------------------------------------------------------- */

describe("layoutMotionLabels：节点 / 停止点标签摆放", () => {
  const measure = () => 80;

  it("默认放右侧，垂直居中于节点", () => {
    const [placement] = layoutMotionLabels(
      [
        {
          id: "a",
          taskId: "t",
          kind: "milestone",
          tone: "selected",
          label: "20 分钟后",
          px: 500,
          py: 300,
        },
      ],
      SIZE,
      { measure },
    );
    expect(placement).toMatchObject({ left: 509, top: 291, width: 80, side: "right" });
  });

  it("右边放不下翻到左侧", () => {
    const [placement] = layoutMotionLabels(
      [
        {
          id: "a",
          taskId: "t",
          kind: "milestone",
          tone: "selected",
          label: "20 分钟后",
          px: 950,
          py: 300,
        },
      ],
      SIZE,
      { measure },
    );
    expect(placement).toMatchObject({ left: 861, side: "left" });
  });

  it("靠近上下边界时夹在平面内", () => {
    const [top] = layoutMotionLabels(
      [{ id: "a", taskId: "t", kind: "milestone", tone: "selected", label: "x", px: 500, py: 5 }],
      SIZE,
      { measure },
    );
    expect(top!.top).toBe(4);
    const [bottom] = layoutMotionLabels(
      [{ id: "b", taskId: "t", kind: "milestone", tone: "selected", label: "x", px: 500, py: 598 }],
      SIZE,
      { measure },
    );
    expect(bottom!.top).toBe(578);
  });

  it("同一位置的多个标签上下错开，互不重叠", () => {
    const placements = layoutMotionLabels(
      [
        {
          id: "a",
          taskId: "t",
          kind: "milestone",
          tone: "selected",
          label: "20 分钟后",
          px: 500,
          py: 300,
        },
        {
          id: "b",
          taskId: "t",
          kind: "milestone",
          tone: "selected",
          label: "40 分钟后",
          px: 500,
          py: 300,
        },
        {
          id: "c",
          taskId: "t",
          kind: "milestone",
          tone: "selected",
          label: "60 分钟后",
          px: 500,
          py: 300,
        },
      ],
      SIZE,
      { measure },
    );
    expect(placements).toHaveLength(3);
    const tops = placements.map((p) => p.top);
    expect(new Set(tops).size).toBe(3);
    for (let i = 0; i < placements.length; i += 1) {
      for (let j = i + 1; j < placements.length; j += 1) {
        const a = placements[i]!;
        const b = placements[j]!;
        const overlap =
          a.left < b.left + b.width + 3 &&
          a.left + a.width + 3 > b.left &&
          a.top < b.top + b.height + 3 &&
          a.top + a.height + 3 > b.top;
        expect(overlap).toBe(false);
      }
    }
  });

  it("超宽标签被夹到平面宽度内", () => {
    const [placement] = layoutMotionLabels(
      [
        {
          id: "a",
          taskId: "t",
          kind: "stop",
          tone: "selected",
          label: "很长的标签",
          px: 150,
          py: 300,
        },
      ],
      { width: 300, height: 600 },
      { measure: () => 500 },
    );
    expect(placement!.width).toBe(292);
    expect(placement!.left).toBe(4);
    expect(placement!.left + placement!.width).toBeLessThanOrEqual(300 - 4);
  });

  it("空列表 / 零尺寸返回空", () => {
    expect(layoutMotionLabels([], SIZE)).toEqual([]);
    expect(
      layoutMotionLabels(
        [{ id: "a", taskId: "t", kind: "milestone", tone: "selected", label: "x", px: 10, py: 10 }],
        { width: 0, height: 0 },
      ),
    ).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/*                              矢量拖拽预览模型                                */
/* -------------------------------------------------------------------------- */

describe("buildVectorDragModel：矢量拖拽的读数与预览", () => {
  it("短距离（≤120px）走线性刻度，不显示对数徽标", () => {
    const model = buildVectorDragModel({
      taskId: "t",
      origin: { x: 0.2, y: 0.2 },
      pointerPx: { x: 260, y: 120 }, // 从 (200,120) 向右 60px
      size: SIZE,
      now: NOW,
    });
    expect(model.distancePx).toBeCloseTo(60, 6);
    expect(model.speed).toBeCloseTo(0.125, 6);
    expect(model.logScale).toBe(false);
    expect(model.scaleText).toBeNull();
    expect(model.speedText).toBe("速度 0.13/h · 约 8 小时穿过平面");
    expect(model.endPx).toEqual({ x: 260, y: 120 });
    expect(model.trajectory).not.toBeNull();
    expect(model.trajectory!.start).toEqual({ x: 200, y: 120 });
    expect(model.readout.width).toBe(280);
    expect(model.readout.height).toBe(30);
    expect(model.readout.left).toBe(272);
    expect(model.readout.top).toBe(132);
  });

  it("超过 120px 改走对数刻度并标出「对数刻度」", () => {
    const model = buildVectorDragModel({
      taskId: "t",
      origin: { x: 0.5, y: 0.5 },
      pointerPx: { x: 700, y: 300 }, // 向右 200px
      size: SIZE,
      now: NOW,
    });
    expect(model.distancePx).toBeCloseTo(200, 6);
    // 120px 线性到 0.25；200px 对数：0.25 + 1.75 * ln(200/120)/ln(10)
    expect(model.speed).toBeCloseTo(0.638235, 5);
    expect(model.logScale).toBe(true);
    expect(model.scaleText).toBe("对数刻度");
    expect(model.speedText).toBe("速度 0.64/h · 约 1.6 小时穿过平面");
    expect(model.velocityX).toBeCloseTo(model.speed, 6);
    expect(model.velocityY).toBeCloseTo(0, 6);
    expect(model.trajectory).not.toBeNull();
    // 速度 0.638/h → 20 分钟一个节点；预览轨迹从按下时的圆点位置出发
    expect(model.trajectory!.milestones.map((m) => m.label)).toEqual([
      "20 分钟后",
      "40 分钟后",
      "1 小时后",
    ]);
    expect(model.trajectory!.milestones[0]!.px).toBeCloseTo(500 + 0.638235 * (20 / 60) * 1000, 1);
    expect(model.readout.height).toBe(48);
  });

  it("方向：右上拖动 → 更紧急、更重要（x 增、y 减）", () => {
    const model = buildVectorDragModel({
      taskId: "t",
      origin: { x: 0.5, y: 0.5 },
      pointerPx: { x: 600, y: 200 },
      size: SIZE,
      now: NOW,
    });
    expect(model.velocityX).toBeGreaterThan(0);
    expect(model.velocityY).toBeLessThan(0);
    expect(model.trajectory!.end.x).toBeGreaterThan(500);
    expect(model.trajectory!.end.y).toBeLessThan(300);
  });

  it("指针拖出平面：速度按真实距离算，但线、轨迹、读数都夹在平面内", () => {
    const model = buildVectorDragModel({
      taskId: "t",
      origin: { x: 0.9, y: 0.9 },
      pointerPx: { x: 1100, y: 700 },
      size: SIZE,
      now: NOW,
    });
    expect(model.distancePx).toBeCloseTo(Math.hypot(200, 160), 6);
    expect(model.endPx).toEqual({ x: 996, y: 596 });
    expect(model.readout.left).toBeGreaterThanOrEqual(8);
    expect(model.readout.left + model.readout.width).toBeLessThanOrEqual(SIZE.width - 8);
    expect(model.readout.top).toBeGreaterThanOrEqual(8);
    expect(model.readout.top + model.readout.height).toBeLessThanOrEqual(SIZE.height - 8);
    for (const milestone of model.trajectory!.milestones) {
      expect(milestone.px).toBeGreaterThanOrEqual(0);
      expect(milestone.px).toBeLessThanOrEqual(SIZE.width);
      expect(milestone.py).toBeGreaterThanOrEqual(0);
      expect(milestone.py).toBeLessThanOrEqual(SIZE.height);
    }
  });

  it("零距离：速度 0、没有预览轨迹、读数显示静止", () => {
    const model = buildVectorDragModel({
      taskId: "t",
      origin: { x: 0.5, y: 0.5 },
      pointerPx: { x: 500, y: 300 },
      size: SIZE,
      now: NOW,
    });
    expect(model.speed).toBe(0);
    expect(model.speedText).toBe("速度 0/h · 静止");
    expect(model.trajectory).toBeNull();
    expect(model.arrow).toBeNull();
    expect(model.lineD).toBe("M 500 300");
    expect(model.logScale).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/*                              场景合成                                       */
/* -------------------------------------------------------------------------- */

describe("buildPlaneMotionScene：选中 / Shift 全量 / 抑制 / 矢量预览", () => {
  const selected = movingTask({
    id: "a",
    posX: 0.4,
    posY: 0.4,
    velocityX: 0.5,
    velocityY: 0,
    velocityAt: NOW,
  });
  const other = movingTask({
    id: "b",
    posX: 0.2,
    posY: 0.2,
    velocityX: 0,
    velocityY: -0.5,
    velocityAt: NOW,
  });
  const still = makeTask({ id: "c", posX: 0.8, posY: 0.8 });
  const stopped = movingTask({
    id: "d",
    posX: 0.6,
    posY: 0.6,
    velocityX: 0,
    velocityY: 0.5,
    velocityAt: NOW - 2 * HOUR,
    velocityStopAt: NOW - HOUR,
  });
  const withFutureStop = movingTask({
    id: "e",
    posX: 0.7,
    posY: 0.7,
    velocityX: 0.2,
    velocityY: 0,
    velocityAt: NOW,
    velocityStopAt: NOW + HOUR,
  });
  const stopOnly = makeTask({
    id: "f",
    posX: 0.3,
    posY: 0.7,
    velocityStopAt: NOW + HOUR,
  });
  const tasks = [selected, other, still, stopped, withFutureStop, stopOnly];

  it("只选中一个点：只画它的轨迹（全部节点标签），停止标记始终显示", () => {
    const scene = buildPlaneMotionScene({
      tasks,
      now: NOW,
      size: SIZE,
      selectedId: "a",
      showAll: false,
    });
    expect(scene.trajectories.map((t) => t.taskId)).toEqual(["a"]);
    expect(scene.selectedTaskId).toBe("a");
    expect(scene.trajectories[0]!.milestones.every((m) => m.showLabel)).toBe(true);
    expect(scene.stopMarkers.map((m) => m.taskId).sort()).toEqual(["d", "e", "f"]);
    expect(
      scene.labels
        .filter((l) => l.kind === "stop")
        .map((l) => l.taskId)
        .sort(),
    ).toEqual(["d", "e", "f"]);
    // 选中任务的 3 个节点标签 + 3 个停止点标签
    expect(scene.labels.filter((l) => l.kind === "milestone")).toHaveLength(3);
    expect(scene.labels.filter((l) => l.kind === "stop")).toHaveLength(3);
    expect(scene.vector).toBeNull();
  });

  it("按住 Shift：所有仍在运动的点都显示轨迹；未选中的更淡且只标首尾", () => {
    const scene = buildPlaneMotionScene({
      tasks,
      now: NOW,
      size: SIZE,
      selectedId: "a",
      showAll: true,
    });
    // 其它运动点在前、选中点最后（命中条叠在最上面）
    expect(scene.trajectories.map((t) => t.taskId)).toEqual(["b", "e", "a"]);
    const otherTrajectory = scene.trajectories.find((t) => t.taskId === "b")!;
    expect(otherTrajectory.milestones.map((m) => m.showLabel)).toEqual([true, false, true]);
    const selectedTrajectory = scene.trajectories.find((t) => t.taskId === "a")!;
    expect(selectedTrajectory.milestones.every((m) => m.showLabel)).toBe(true);
    // 已停止的 d 不画未来轨迹，但停止标记仍在
    expect(scene.trajectories.some((t) => t.taskId === "d")).toBe(false);
    expect(scene.stopMarkers.some((m) => m.taskId === "d")).toBe(true);
    // 标签：a 全部 3 个 + b 首尾 2 个 + e 首尾 1 个（只有一个节点）+ 3 个停止点
    expect(scene.labels.filter((l) => l.kind === "milestone")).toHaveLength(6);
    expect(scene.labels.filter((l) => l.kind === "stop")).toHaveLength(3);
  });

  it("被普通拖动 / 坐标预览占用的任务：旧轨迹与旧停止标记都先藏起来", () => {
    const scene = buildPlaneMotionScene({
      tasks,
      now: NOW,
      size: SIZE,
      selectedId: "e",
      showAll: false,
      suppressedTaskIds: new Set(["e"]),
    });
    expect(scene.trajectories).toEqual([]);
    expect(scene.stopMarkers.some((m) => m.taskId === "e")).toBe(false);
  });

  it("矢量拖拽预览：同一任务只画预览，不画旧轨迹 / 旧停止点；预览标签全部显示", () => {
    const scene = buildPlaneMotionScene({
      tasks,
      now: NOW,
      size: SIZE,
      selectedId: "e",
      showAll: false,
      vectorPreview: {
        taskId: "e",
        origin: { x: 0.7, y: 0.7 },
        pointerPx: { x: 900, y: 300 },
      },
    });
    expect(scene.trajectories).toEqual([]);
    expect(scene.stopMarkers.some((m) => m.taskId === "e")).toBe(false);
    expect(scene.vector).not.toBeNull();
    expect(scene.vector!.taskId).toBe("e");
    expect(scene.vector!.trajectory).not.toBeNull();
    expect(scene.labels.filter((l) => l.tone === "preview")).toHaveLength(3);
    expect(
      scene.labels.filter((l) => l.tone === "preview").every((l) => l.kind === "milestone"),
    ).toBe(true);
  });

  it("零尺寸 / 空任务不会崩，返回空场景", () => {
    expect(
      buildPlaneMotionScene({
        tasks,
        now: NOW,
        size: { width: 0, height: 0 },
        selectedId: "a",
        showAll: true,
      }),
    ).toEqual({
      trajectories: [],
      stopMarkers: [],
      labels: [],
      vector: null,
      selectedTaskId: null,
    });
    const empty = buildPlaneMotionScene({
      tasks: [],
      now: NOW,
      size: SIZE,
      selectedId: null,
      showAll: true,
    });
    expect(empty.trajectories).toEqual([]);
    expect(empty.labels).toEqual([]);
  });
});
