/**
 * 浮层定位计算（纯函数，不碰 DOM）。
 *
 * 为什么从 Popover 里拆出来：翻转 / 夹取 / 对齐是一组有明确输入输出的几何问题，
 * 单独放这里就能用固定矩形覆盖边界（视口底部、左右贴边、面板比视口还高），
 * 不必在组件测试里反复 mock 布局。
 */

export type FloatingAlign = "start" | "end" | "center";
export type FloatingSide = "bottom" | "top";

export interface FloatingRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

export interface FloatingSize {
  width: number;
  height: number;
}

export interface FloatingPositionInput {
  trigger: FloatingRect;
  panel: FloatingSize;
  viewport: FloatingSize;
  align?: FloatingAlign;
  side?: FloatingSide;
  /** 面板与触发器之间的间距 */
  offset?: number;
  /** 面板与视口边缘的最小留白 */
  margin?: number;
}

export interface FloatingPosition {
  left: number;
  top: number;
  /** 实际展开方向：下方/上方放不下时会翻转 */
  side: FloatingSide;
  /** 面板比视口还宽时给出的最大宽度，保证右缘也留在视口 8px 留白内 */
  maxWidth?: number;
  /** 面板比视口还高时给出的最大高度；调用方应同时开启内部滚动 */
  maxHeight?: number;
}

/** 面板与触发器的间距，对应非 portal 弹层的 `calc(100% + 8px)` */
export const FLOATING_OFFSET = 8;
/** 面板与视口边缘的最小留白 */
export const FLOATING_MARGIN = 8;
/**
 * 浮层菜单层级：高于 Header(30)/SideNav(40)/Sheet·Dialog(50)/GoalPanel·Toast(60)，
 * 低于快速记录(70)/右键菜单(75)/拖拽替身(80)。
 */
export const FLOATING_Z_INDEX = 65;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 按触发器矩形算出 fixed 定位的 left/top。
 *
 * 规则：
 * 1. 首选 side 放不下面板、另一侧更宽裕时翻转到另一侧；两侧都放不下时留在更宽裕的一侧；
 * 2. 面板比「视口宽/高 - 两侧留白」还大时给出 maxWidth / maxHeight，由调用方限制并滚动；
 * 3. 纵向按实际方向贴触发器 + offset，再夹在 [margin, viewportHeight - margin - height]；
 * 4. 横向按 align 对齐触发器，再夹在 [margin, viewportWidth - margin - width]。
 */
export function computeFloatingPosition({
  trigger,
  panel,
  viewport,
  align = "end",
  side: preferredSide = "bottom",
  offset = FLOATING_OFFSET,
  margin = FLOATING_MARGIN,
}: FloatingPositionInput): FloatingPosition {
  const viewportWidth = Math.max(0, viewport.width);
  const viewportHeight = Math.max(0, viewport.height);

  // 上下可用空间：各扣掉触发器与面板的间距、视口留白
  const spaceBelow = viewportHeight - trigger.bottom - offset - margin;
  const spaceAbove = trigger.top - offset - margin;

  let side = preferredSide;
  if (preferredSide === "bottom") {
    if (panel.height > spaceBelow && spaceAbove > spaceBelow) side = "top";
  } else if (panel.height > spaceAbove && spaceBelow > spaceAbove) {
    side = "bottom";
  }

  // 面板比整个视口（减去上下留白）还高：限制高度并让调用方内部滚动
  const maxViewportHeight = Math.max(0, viewportHeight - margin * 2);
  const maxHeight = panel.height > maxViewportHeight ? maxViewportHeight : undefined;
  const height = maxHeight ?? panel.height;

  // 纵向：先贴触发器，再夹到视口内
  const rawTop = side === "bottom" ? trigger.bottom + offset : trigger.top - offset - height;
  const top = clamp(rawTop, margin, Math.max(margin, viewportHeight - margin - height));

  // 面板比整个视口（减去左右留白）还宽：限制宽度，保证右缘不越界
  const maxViewportWidth = Math.max(0, viewportWidth - margin * 2);
  const maxWidth = panel.width > maxViewportWidth ? maxViewportWidth : undefined;
  const width = maxWidth ?? panel.width;

  // 横向：按 align 对齐触发器，再夹到视口内（限宽后左右都贴住 8px 留白）
  let rawLeft: number;
  if (align === "start") rawLeft = trigger.left;
  else if (align === "center") rawLeft = trigger.left + (trigger.width - width) / 2;
  else rawLeft = trigger.right - width;
  const left = clamp(rawLeft, margin, Math.max(margin, viewportWidth - margin - width));

  return {
    left,
    top,
    side,
    ...(maxWidth === undefined ? {} : { maxWidth }),
    ...(maxHeight === undefined ? {} : { maxHeight }),
  };
}
