/**
 * 弹层可见性判断。
 *
 * 为什么不能只用 `document.querySelector('[role="dialog"]')`：
 * AI 助手抽屉是常驻挂载的，关闭时用 `visibility:hidden` 藏在 DOM 里；
 * 但它仍然带着 `role="dialog"`。只按「节点存在」判断，会让所有全局快捷键
 * （思维导图 Tab/Enter、专注页空格、目标栏 Esc 等）误以为弹层还开着而失效。
 *
 * 这里按真实可见性判断：自身或祖先 aria-hidden、display:none、visibility:hidden
 * 都不算打开着的弹层。
 */
export function isVisibleOverlay(element: Element): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/** 页面里是否存在真正打开着的弹层（默认只看 role="dialog"）。 */
export function hasVisibleOverlay(selector = '[role="dialog"]'): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  return Array.from(document.querySelectorAll(selector)).some(isVisibleOverlay);
}
