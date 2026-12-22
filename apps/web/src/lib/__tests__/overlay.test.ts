import { afterEach, describe, expect, it } from "vitest";
import { hasVisibleOverlay, isVisibleOverlay } from "@/lib/overlay";

/**
 * 回归：思维导图 Tab/Enter 失效。
 * 根因是 AI 助手抽屉常驻挂载、关闭时 visibility:hidden，但仍带 role="dialog"；
 * 只按存在性判断会让所有全局快捷键一直以为弹层开着。
 */
afterEach(() => {
  document.body.innerHTML = "";
});

function dialog(html: string): Element {
  document.body.innerHTML = html;
  return document.querySelector('[role="dialog"]')!;
}

describe("hasVisibleOverlay", () => {
  it("页面没有弹层时为 false", () => {
    expect(hasVisibleOverlay()).toBe(false);
  });

  it("可见的 dialog 才算打开着", () => {
    const element = dialog('<div role="dialog" aria-label="设置"></div>');
    expect(isVisibleOverlay(element)).toBe(true);
    expect(hasVisibleOverlay()).toBe(true);
  });

  it("常驻但隐藏的弹层（visibility / display / aria-hidden / 父级隐藏）都不算打开", () => {
    document.body.innerHTML = `
      <div role="dialog" aria-label="AI 助手" style="visibility: hidden"></div>
      <div role="dialog" aria-label="显示关闭" style="display: none"></div>
      <div role="dialog" aria-label="读屏隐藏" aria-hidden="true"></div>
      <div aria-hidden="true"><div role="dialog" aria-label="祖先隐藏"></div></div>
      <div style="display: none"><div role="dialog" aria-label="祖先不显示"></div></div>
    `;
    expect(hasVisibleOverlay()).toBe(false);
  });

  it("隐藏与可见弹层同时存在时，以可见的为准", () => {
    document.body.innerHTML = `
      <div role="dialog" aria-label="AI 助手" style="visibility: hidden"></div>
      <div role="dialog" aria-label="全局搜索"></div>
    `;
    expect(hasVisibleOverlay()).toBe(true);
  });

  it("按 selector 只检查对应弹层（目标栏只关心模态 dialog）", () => {
    document.body.innerHTML = '<div role="dialog" aria-label="非模态面板"></div>';
    expect(hasVisibleOverlay("[role='dialog'][aria-modal='true']")).toBe(false);
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div role="dialog" aria-modal="true" aria-label="模态框"></div>',
    );
    expect(hasVisibleOverlay("[role='dialog'][aria-modal='true']")).toBe(true);
  });
});
