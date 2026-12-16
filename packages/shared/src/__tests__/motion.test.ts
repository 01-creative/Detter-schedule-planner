import { describe, expect, it } from "vitest";
import {
  MOTION_TIME_STEPS_MIN,
  arrivalMsForPoint,
  clearMotion,
  describeSpeed,
  effectivePosition,
  formatMilestone,
  hasMotion,
  motionMilestones,
  motionSpeed,
  pickTimeStepMinutes,
  positionAt,
  reanchorAfterDrag,
  releaseStop,
  setMotion,
  speedFromDragPx,
  stopAtPoint,
  velocityForDrag,
  dragScaleOf,
  DRAG_EXP_END_PX,
  DRAG_EXP_START_PX,
  DRAG_HOURS_AT_120PX,
  DRAG_HOURS_AT_2PX,
  DRAG_HOURS_AT_240PX,
  DRAG_HOURS_AT_50PX,
  DRAG_LINEAR_END_PX,
  DRAG_MAX_DISTANCE_PX,
  DRAG_SPEED_AT_120PX,
  DRAG_SPEED_AT_2PX,
  DRAG_SPEED_AT_240PX,
  DRAG_SPEED_AT_50PX,
  DRAG_SPEED_MAX,
  HOUR_MS,
} from "../motion";

const NOW = 1_800_000_000_000;

function task(over: Record<string, unknown> = {}) {
  return {
    posX: 0.4,
    posY: 0.5,
    velocityX: 0,
    velocityY: 0,
    velocityAt: null,
    velocityStopAt: null,
    ...over,
  };
}

/**
 * 运动矢量的纯数学。用户第二轮对拖拽尺度的原话：
 *   「0-50px 慢速指数（2px≈180天/平面，50px≈7天/平面）；50-120px 线性（120px≈12小时/平面）；
 *    120-240px 对数（240px≈30分钟/平面）；到 240 封顶。」
 */
describe("speedFromDragPx：指数 → 线性 → 对数 → 封顶（新曲线）", () => {
  it("锚点：2px=180天、50px=7天、120px=12小时、240px=30分钟（穿过一个平面）", () => {
    expect(DRAG_HOURS_AT_2PX).toBe(4320);
    expect(DRAG_HOURS_AT_50PX).toBe(168);
    expect(DRAG_HOURS_AT_120PX).toBe(12);
    expect(DRAG_HOURS_AT_240PX).toBe(0.5);
    expect(1 / speedFromDragPx(DRAG_EXP_START_PX)).toBeCloseTo(4320, 6);
    expect(1 / speedFromDragPx(DRAG_EXP_END_PX)).toBeCloseTo(168, 6);
    expect(1 / speedFromDragPx(DRAG_LINEAR_END_PX)).toBeCloseTo(12, 6);
    expect(1 / speedFromDragPx(DRAG_MAX_DISTANCE_PX)).toBeCloseTo(0.5, 6);
    expect(speedFromDragPx(DRAG_MAX_DISTANCE_PX)).toBeCloseTo(DRAG_SPEED_AT_240PX, 10);
    expect(DRAG_SPEED_MAX).toBe(2);
  });

  it("0 / 负数 / 非法值 → 0；0<d<2 按同式外推（比 180 天更慢但为正）", () => {
    expect(speedFromDragPx(0)).toBe(0);
    expect(speedFromDragPx(-10)).toBe(0);
    expect(speedFromDragPx(Number.NaN)).toBe(0);
    const slow = speedFromDragPx(1);
    expect(slow).toBeGreaterThan(0);
    expect(slow).toBeLessThan(DRAG_SPEED_AT_2PX);
    expect(1 / slow).toBeGreaterThan(DRAG_HOURS_AT_2PX);
  });

  it("指数段：v(d)=v2*exp(k*(d-2))，2→50 单调增长", () => {
    let previous = speedFromDragPx(2);
    for (let d = 2.5; d <= 50; d += 0.5) {
      const current = speedFromDragPx(d);
      expect(current).toBeGreaterThan(previous);
      previous = current;
    }
    const k = Math.log(DRAG_SPEED_AT_50PX / DRAG_SPEED_AT_2PX) / 48;
    expect(speedFromDragPx(10)).toBeCloseTo(DRAG_SPEED_AT_2PX * Math.exp(k * 8), 10);
    expect(speedFromDragPx(30)).toBeCloseTo(DRAG_SPEED_AT_2PX * Math.exp(k * 28), 10);
  });

  it("线性段：50→120 速度线性增长，中点取两端平均", () => {
    const mid = speedFromDragPx(85);
    expect(mid).toBeCloseTo((DRAG_SPEED_AT_50PX + DRAG_SPEED_AT_120PX) / 2, 10);
    expect(speedFromDragPx(60)).toBeCloseTo(
      DRAG_SPEED_AT_50PX + ((DRAG_SPEED_AT_120PX - DRAG_SPEED_AT_50PX) * 10) / 70,
      10,
    );
  });

  it("对数段：120→240 按 ln(d/120)/ln(2) 增长；几何中点 120√2 取两端速度均值", () => {
    expect(speedFromDragPx(120 * Math.SQRT2)).toBeCloseTo(
      DRAG_SPEED_AT_120PX + (DRAG_SPEED_AT_240PX - DRAG_SPEED_AT_120PX) * 0.5,
      10,
    );
    expect(speedFromDragPx(180)).toBeCloseTo(
      DRAG_SPEED_AT_120PX +
        (DRAG_SPEED_AT_240PX - DRAG_SPEED_AT_120PX) * (Math.log(1.5) / Math.log(2)),
      10,
    );
  });

  it("分段处连续：50 / 120 / 240 左右两侧值一致", () => {
    expect(speedFromDragPx(50 - 1e-6)).toBeCloseTo(speedFromDragPx(50 + 1e-6), 5);
    expect(speedFromDragPx(120 - 1e-6)).toBeCloseTo(speedFromDragPx(120 + 1e-6), 5);
    expect(speedFromDragPx(240 - 1e-6)).toBeCloseTo(speedFromDragPx(240 + 1e-6), 5);
  });

  it("全程单调不减；240px 起封顶在 2/h", () => {
    const samples = [
      0.001, 0.5, 1, 2, 10, 30, 49.9, 50, 50.1, 85, 119.9, 120, 120.1, 180, 239.9, 240, 240.1, 300,
      600, 1200, 5000,
    ];
    let previous = -1;
    for (const d of samples) {
      const speed = speedFromDragPx(d);
      expect(speed).toBeGreaterThanOrEqual(previous);
      previous = speed;
    }
    for (const d of [240, 240.1, 300, 600, 5000]) {
      expect(speedFromDragPx(d)).toBeCloseTo(DRAG_SPEED_MAX, 10);
    }
  });
});

describe("dragScaleOf：刻度段判定", () => {
  it("指数段：0 与 (0,50]；线性段：(50,120]；对数段：(120,240)；封顶：[240,∞)", () => {
    expect(dragScaleOf(0)).toBe("exp");
    expect(dragScaleOf(1)).toBe("exp");
    expect(dragScaleOf(2)).toBe("exp");
    expect(dragScaleOf(50)).toBe("exp");
    expect(dragScaleOf(50.1)).toBe("linear");
    expect(dragScaleOf(85)).toBe("linear");
    expect(dragScaleOf(120)).toBe("linear");
    expect(dragScaleOf(120.1)).toBe("log");
    expect(dragScaleOf(180)).toBe("log");
    expect(dragScaleOf(239.9)).toBe("log");
    expect(dragScaleOf(240)).toBe("capped");
    expect(dragScaleOf(300)).toBe("capped");
    expect(dragScaleOf(Number.NaN)).toBe("exp");
  });
});

describe("velocityForDrag：方向与大小", () => {
  it("向右拖 → x 正；向上拖 → y 负（屏幕向下为正）", () => {
    const right = velocityForDrag(100, 0, 1000, 600);
    expect(right.velocityX).toBeGreaterThan(0);
    expect(right.velocityY).toBeCloseTo(0, 6);

    const up = velocityForDrag(0, -100, 1000, 600);
    expect(up.velocityY).toBeLessThan(0);
    expect(up.velocityX).toBeCloseTo(0, 6);
  });

  it("屏幕上的斜向拖拽在平面里也是同样方向（按宽高归一化）", () => {
    const diag = velocityForDrag(200, 200, 1000, 600);
    // 屏幕上 200,200 的斜向拖拽，在屏幕上每小时走出的位移方向应与拖拽一致（45°）
    const screenDx = diag.velocityX * 1000;
    const screenDy = diag.velocityY * 600;
    expect(screenDy / screenDx).toBeCloseTo(1, 6);
  });

  it("零距离返回零矢量", () => {
    expect(velocityForDrag(0, 0, 1000, 600)).toEqual({ velocityX: 0, velocityY: 0, speed: 0 });
  });

  it("速度按新曲线换算；超过 240px 封顶在 2/h，方向仍取实际拖拽方向", () => {
    expect(velocityForDrag(120, 0, 1000, 600).speed).toBeCloseTo(DRAG_SPEED_AT_120PX, 10);
    expect(velocityForDrag(240, 0, 1000, 600).speed).toBeCloseTo(2, 10);
    const capped = velocityForDrag(300, 0, 1000, 600);
    expect(capped.speed).toBeCloseTo(2, 10);
    expect(capped.velocityX).toBeCloseTo(2, 10);
    expect(capped.velocityY).toBeCloseTo(0, 10);
    // 斜向：速度大小封顶 2，方向仍是 45°
    const diagonal = velocityForDrag(300, 300, 1000, 600);
    expect(diagonal.speed).toBeCloseTo(2, 10);
    expect((diagonal.velocityY * 600) / (diagonal.velocityX * 1000)).toBeCloseTo(1, 6);
  });
});

describe("effectivePosition / positionAt", () => {
  it("没有矢量的点原地不动", () => {
    expect(effectivePosition(task(), NOW + 10 * HOUR_MS)).toEqual({ x: 0.4, y: 0.5 });
    expect(hasMotion(task())).toBe(false);
  });

  it("1 小时后按速度移动；x 正 = 更紧急，y 负 = 更重要", () => {
    const t = task({ velocityX: 0.1, velocityY: -0.05, velocityAt: NOW });
    expect(hasMotion(t)).toBe(true);
    expect(effectivePosition(t, NOW + HOUR_MS).x).toBeCloseTo(0.5, 6);
    expect(effectivePosition(t, NOW + HOUR_MS).y).toBeCloseTo(0.45, 6);
    expect(effectivePosition(t, NOW + 2 * HOUR_MS).x).toBeCloseTo(0.6, 6);
  });

  it("到达边界后夹住（不会跑出平面）", () => {
    const t = task({ velocityX: 1, velocityY: 0, velocityAt: NOW });
    expect(effectivePosition(t, NOW + 2 * HOUR_MS).x).toBe(1);
  });

  it("设了中止时刻：到点后停在终点，不再前进", () => {
    const t = task({ velocityX: 0.1, velocityAt: NOW, velocityStopAt: NOW + HOUR_MS });
    expect(effectivePosition(t, NOW + HOUR_MS).x).toBeCloseTo(0.5, 6);
    expect(effectivePosition(t, NOW + 5 * HOUR_MS).x).toBeCloseTo(0.5, 6);
    // 中止时刻之前正常移动
    expect(effectivePosition(t, NOW + HOUR_MS / 2).x).toBeCloseTo(0.45, 6);
  });

  it("锚点在未来 / 无锚点时退回锚点位置", () => {
    const future = task({ velocityX: 0.1, velocityAt: NOW + HOUR_MS });
    expect(effectivePosition(future, NOW)).toEqual({ x: 0.4, y: 0.5 });
    const noAnchor = task({ velocityX: 0.1, velocityAt: null });
    expect(hasMotion(noAnchor)).toBe(false);
    expect(effectivePosition(noAnchor, NOW + HOUR_MS)).toEqual({ x: 0.4, y: 0.5 });
  });
});

describe("时间标尺与关键节点", () => {
  it("速度适中时，步长取整数分钟（20 分钟档）", () => {
    expect(pickTimeStepMinutes(0.5)).toBe(20); // 0.5/h * 20min = 0.167 平面 ≥ 0.14
    expect(pickTimeStepMinutes(0.02)).toBe(480); // 8 小时
    expect(pickTimeStepMinutes(0.012)).toBe(720); // 12 小时（对应用户举例的 12/24 小时）
    expect(pickTimeStepMinutes(0)).toBeNull();
  });

  it("步长一定来自预置的整数档位", () => {
    for (const speed of [0.001, 0.01, 0.05, 0.2, 0.8, 2]) {
      const step = pickTimeStepMinutes(speed);
      expect(step).not.toBeNull();
      expect(MOTION_TIME_STEPS_MIN).toContain(step);
    }
  });

  it("快速点：默认标 3 个节点（20 / 40 / 60 分钟）", () => {
    const t = task({ velocityX: 0.5, velocityAt: NOW });
    const marks = motionMilestones(t, NOW);
    expect(marks.map((m) => m.minutesFromNow)).toEqual([20, 40, 60]);
    expect(formatMilestone(20)).toBe("20 分钟");
    expect(formatMilestone(1440)).toBe("1 天");
  });

  it("慢速点：节点间隔自动放大（小时/天级）", () => {
    const t = task({ velocityX: 0.012, velocityAt: NOW });
    const marks = motionMilestones(t, NOW);
    expect(marks[0]?.minutesFromNow).toBe(720);
    expect(formatMilestone(720)).toBe("12 小时");
  });

  it("静止点没有节点", () => {
    expect(motionMilestones(task(), NOW)).toEqual([]);
  });

  it("节点不越过中止点", () => {
    const t = task({ velocityX: 0.5, velocityAt: NOW, velocityStopAt: NOW + 30 * 60_000 });
    const marks = motionMilestones(t, NOW);
    expect(marks.map((m) => m.minutesFromNow)).toEqual([20]);
  });

  it("节点位置就是那个时刻的位置", () => {
    const t = task({ velocityX: 0.1, velocityAt: NOW });
    const marks = motionMilestones(t, NOW);
    for (const mark of marks) {
      const p = positionAt(t, mark.atMs);
      expect(mark.x).toBeCloseTo(p.x, 6);
      expect(mark.y).toBeCloseTo(p.y, 6);
    }
  });
});

describe("中止点", () => {
  it("arrivalMsForPoint：按当前速度算出走到该点的时刻", () => {
    const t = task({ velocityX: 0.1, velocityY: 0, velocityAt: NOW });
    const arrival = arrivalMsForPoint(t, { x: 0.5, y: 0.5 }, NOW);
    expect(arrival).toBeCloseTo(NOW + HOUR_MS, 0);
  });

  it("arrivalMsForPoint：不会早于 now，也不会晚于中止点", () => {
    const t = task({ velocityX: 0.1, velocityAt: NOW, velocityStopAt: NOW + 0.5 * HOUR_MS });
    expect(arrivalMsForPoint(t, { x: 0.2, y: 0.5 }, NOW)).toBe(NOW);
    const clamped = arrivalMsForPoint(t, { x: 0.9, y: 0.5 }, NOW);
    expect(clamped).toBeLessThanOrEqual(NOW + 0.5 * HOUR_MS);
  });

  it("stopAtPoint：改时间后重算速度，到那个时刻正好停在该点", () => {
    const t = task({ velocityX: 0.1, velocityY: 0, velocityAt: NOW });
    const clicked = { x: 0.55, y: 0.5 };
    const chosen = NOW + 3 * HOUR_MS;
    const patch = stopAtPoint(t, clicked, chosen, NOW);
    expect(patch).not.toBeNull();
    const next = { ...t, ...patch };
    expect(next.velocityStopAt).toBe(chosen);
    const atStop = effectivePosition(next, chosen);
    expect(atStop.x).toBeCloseTo(clicked.x, 6);
    expect(atStop.y).toBeCloseTo(clicked.y, 6);
    // 停住之后不再动
    expect(effectivePosition(next, chosen + 5 * HOUR_MS)).toEqual(atStop);
  });

  it("stopAtPoint：时间不晚于现在就返回 null", () => {
    const t = task({ velocityX: 0.1, velocityAt: NOW });
    expect(stopAtPoint(t, { x: 0.5, y: 0.5 }, NOW, NOW)).toBeNull();
    expect(stopAtPoint(t, { x: 0.5, y: 0.5 }, NOW - 1, NOW)).toBeNull();
  });

  it("releaseStop：取消中止点后从当前位置按原速度继续走", () => {
    const t = task({ velocityX: 0.1, velocityAt: NOW, velocityStopAt: NOW + HOUR_MS });
    const patch = releaseStop(t, NOW + 2 * HOUR_MS);
    const next = { ...t, ...patch };
    expect(next.velocityStopAt).toBeNull();
    expect(next.velocityAt).toBe(NOW + 2 * HOUR_MS);
    expect(effectivePosition(next, NOW + 2 * HOUR_MS).x).toBeCloseTo(0.5, 6);
    expect(effectivePosition(next, NOW + 3 * HOUR_MS).x).toBeCloseTo(0.6, 6);
  });
});

describe("设置 / 清除 / 拖动重锚", () => {
  it("setMotion：从当前位置锚定，清除旧中止点", () => {
    const t = task({ velocityX: 0.1, velocityAt: NOW - HOUR_MS, velocityStopAt: NOW + HOUR_MS });
    // 现在位置是 0.5
    const patch = setMotion(t, { velocityX: 0, velocityY: -0.2 }, NOW);
    expect(patch.posX).toBeCloseTo(0.5, 6);
    expect(patch.velocityAt).toBe(NOW);
    expect(patch.velocityStopAt).toBeNull();
    expect(patch.velocityY).toBe(-0.2);
  });

  it("clearMotion：停在当前位置，速度清零", () => {
    const t = task({ velocityX: 0.1, velocityAt: NOW - HOUR_MS });
    const patch = clearMotion(t, NOW);
    expect(patch.posX).toBeCloseTo(0.5, 6);
    expect(patch.velocityX).toBe(0);
    expect(patch.velocityAt).toBeNull();
    expect(patch.velocityStopAt).toBeNull();
  });

  it("reanchorAfterDrag：拖到新位置，保留速度；过期的中止点作废", () => {
    const t = task({
      velocityX: 0.1,
      velocityAt: NOW - 2 * HOUR_MS,
      velocityStopAt: NOW - HOUR_MS,
    });
    const patch = reanchorAfterDrag(t, { x: 0.8, y: 0.2 }, NOW);
    expect(patch.posX).toBe(0.8);
    expect(patch.velocityX).toBe(0.1);
    expect(patch.velocityAt).toBe(NOW);
    expect(patch.velocityStopAt).toBeNull();
  });

  it("reanchorAfterDrag：静止点被拖动不会凭空获得锚点", () => {
    const patch = reanchorAfterDrag(task(), { x: 0.8, y: 0.2 }, NOW);
    expect(patch.velocityAt).toBeNull();
    expect(patch.velocityStopAt).toBeNull();
  });
});

describe("读数", () => {
  it("describeSpeed 用人话描述快慢", () => {
    expect(describeSpeed(0)).toBe("静止");
    expect(describeSpeed(0.25)).toBe("约 4 小时穿过平面");
    expect(describeSpeed(0.5)).toBe("约 2 小时穿过平面");
    expect(describeSpeed(0.001)).toContain("天");
    // 新刻度的四个锚点读数
    expect(describeSpeed(DRAG_SPEED_AT_2PX)).toBe("约 180 天穿过平面");
    expect(describeSpeed(DRAG_SPEED_AT_50PX)).toBe("约 7 天穿过平面");
    expect(describeSpeed(DRAG_SPEED_AT_120PX)).toBe("约 12 小时穿过平面");
    expect(describeSpeed(DRAG_SPEED_AT_240PX)).toBe("约 30 分钟穿过平面");
    expect(motionSpeed(task({ velocityX: 0.3, velocityY: 0.4, velocityAt: NOW }))).toBeCloseTo(
      0.5,
      6,
    );
  });
});
