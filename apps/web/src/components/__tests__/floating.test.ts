import { describe, expect, it } from "vitest";
import {
  computeFloatingPosition,
  FLOATING_MARGIN,
  FLOATING_OFFSET,
  type FloatingRect,
} from "../../../../../packages/ui/src/components/floating";

/**
 * 浮层定位的纯几何测试。
 *
 * 真实页面里这些边界很难同时出现（列表底部、视口右缘、矮窗口），
 * 所以用固定矩形把「翻转 / 夹取 / 对齐 / 超高」一条条钉死。
 */

const VIEWPORT = { width: 1024, height: 768 };
const PANEL = { width: 200, height: 160 };

function rect(left: number, top: number, width: number, height: number): FloatingRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

describe("computeFloatingPosition：对齐", () => {
  it("默认在触发器下方 8px，align=end 时面板右边贴触发器右边", () => {
    const position = computeFloatingPosition({
      trigger: rect(500, 100, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
    });
    expect(position).toEqual({ left: 332, top: 132, side: "bottom" });
  });

  it("align=start 时面板左边贴触发器左边", () => {
    const position = computeFloatingPosition({
      trigger: rect(500, 100, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
      align: "start",
    });
    expect(position.left).toBe(500);
    expect(position.top).toBe(132);
  });

  it("align=center 时以触发器中线居中", () => {
    const position = computeFloatingPosition({
      trigger: rect(500, 100, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
      align: "center",
    });
    expect(position.left).toBe(416);
  });

  it("side=top 且上方放得下时贴在触发器上方", () => {
    const position = computeFloatingPosition({
      trigger: rect(500, 500, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
      side: "top",
    });
    expect(position).toEqual({ left: 332, top: 332, side: "top" });
  });

  it("默认间距与视口留白都是 8px", () => {
    expect(FLOATING_OFFSET).toBe(8);
    expect(FLOATING_MARGIN).toBe(8);
  });
});

describe("computeFloatingPosition：上下翻转", () => {
  it("下方放不下、上方更宽裕时自动向上翻转", () => {
    // 触发器底边 724，下方只剩 768-724-8-8=28px，上方还有 684px
    const position = computeFloatingPosition({
      trigger: rect(500, 700, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
    });
    expect(position.side).toBe("top");
    expect(position.top).toBe(532); // 700 - 8 - 160
  });

  it("下方放得下时即使上方更宽裕也不翻转", () => {
    const position = computeFloatingPosition({
      trigger: rect(500, 400, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
    });
    expect(position.side).toBe("bottom");
    expect(position.top).toBe(432);
  });

  it("side=top 但上方放不下、下方更宽裕时翻到下方", () => {
    // 触发器顶边 60，上方只剩 60-8-8=44px，下方有 668px
    const position = computeFloatingPosition({
      trigger: rect(500, 60, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
      side: "top",
    });
    expect(position.side).toBe("bottom");
    expect(position.top).toBe(92); // 60 + 24 + 8
  });

  it("两侧都放不下时留在更宽裕的一侧（下方更宽裕），再夹进视口", () => {
    // 视口 300：下方 154px、上方 84px，面板 180px 两边都放不下
    const position = computeFloatingPosition({
      trigger: rect(500, 100, 32, 24),
      panel: { width: 200, height: 180 },
      viewport: { width: 1024, height: 300 },
    });
    expect(position.side).toBe("bottom");
    expect(position.top).toBe(112); // 300 - 8 - 180，夹在视口内，并盖住部分触发器
  });

  it("两侧都放不下且上方更宽裕时翻到上方，并夹进视口", () => {
    // 视口 300：下方 120px、上方 124px，面板 200px 两边都放不下 → 上方更宽裕
    const position = computeFloatingPosition({
      trigger: rect(500, 140, 32, 24),
      panel: { width: 200, height: 200 },
      viewport: { width: 1024, height: 300 },
    });
    expect(position.side).toBe("top");
    expect(position.top).toBe(8); // 140 - 8 - 200 = -68 → clamp 到 8
  });
});

describe("computeFloatingPosition：视口夹取", () => {
  it("align=end 靠近左缘时，面板左缘夹到 8px", () => {
    const position = computeFloatingPosition({
      trigger: rect(100, 100, 20, 20),
      panel: PANEL,
      viewport: VIEWPORT,
    });
    expect(position.left).toBe(8);
  });

  it("align=start 靠近右缘时，面板右缘夹到视口内 8px", () => {
    // 触发器在 x=1000，align=start 会让面板右边到 1200 → 夹到 1024-8-200=816
    const position = computeFloatingPosition({
      trigger: rect(1000, 100, 20, 20),
      panel: PANEL,
      viewport: VIEWPORT,
      align: "start",
    });
    expect(position.left).toBe(816);
  });

  it("align=center 贴左缘时同样夹到 8px", () => {
    const position = computeFloatingPosition({
      trigger: rect(10, 100, 20, 20),
      panel: PANEL,
      viewport: VIEWPORT,
      align: "center",
    });
    expect(position.left).toBe(8);
  });

  it("面板比视口还宽时限制 maxWidth 并贴左留白，右缘也留在 8px 内", () => {
    const position = computeFloatingPosition({
      trigger: rect(40, 100, 20, 20),
      panel: { width: 200, height: 120 },
      viewport: { width: 150, height: 400 },
      align: "start",
    });
    expect(position.left).toBe(8);
    expect(position.maxWidth).toBe(134); // 150 - 8*2
    expect(position.left + position.maxWidth!).toBe(142); // 150 - 8
  });

  it("面板比视口还宽且 align=end 时，右缘同样贴住 8px 留白", () => {
    const position = computeFloatingPosition({
      trigger: rect(100, 100, 20, 20),
      panel: { width: 200, height: 120 },
      viewport: { width: 150, height: 400 },
      align: "end",
    });
    expect(position.left).toBe(8);
    expect(position.maxWidth).toBe(134);
  });
});

describe("computeFloatingPosition：超高与 maxHeight", () => {
  it("面板比视口还高时给出 maxHeight=视口高度-16，并贴顶", () => {
    // 触发器在偏下位置，上方空间 184px 比下方 60px 宽裕，首选 top 得以保留
    const position = computeFloatingPosition({
      trigger: rect(500, 200, 32, 24),
      panel: { width: 200, height: 400 },
      viewport: { width: 1024, height: 300 },
      side: "top",
    });
    expect(position.maxHeight).toBe(284); // 300 - 8*2
    expect(position.top).toBe(8);
    expect(position.side).toBe("top");
  });

  it("面板放得下时不带 maxHeight", () => {
    const position = computeFloatingPosition({
      trigger: rect(500, 100, 32, 24),
      panel: PANEL,
      viewport: VIEWPORT,
    });
    expect(position.maxHeight).toBeUndefined();
    expect(position.maxWidth).toBeUndefined();
  });
});
