import { useEffect, useState } from "react";

/**
 * 最小媒体查询 hook（只读，用于决定抽屉方向这类「必须知道宽度」的地方）。
 * jsdom 里 matchMedia 由 test/setup.ts 兜底，返回 false。
 *
 * 为什么放在 lib 而不是 features/quadrant：画板、目标栏、日历这些 feature 要用，
 * 顶栏通知中心（components/shell）也要用；feature 之间互相 import 会绕成一个圈。
 * 旧路径 features/quadrant/useMediaQuery.ts 保留再导出，已有 import 不用改。
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener?.("change", update);
    return () => list.removeEventListener?.("change", update);
  }, [query]);

  return matches;
}

/**
 * 移动端断点：<768px。
 * 与 CSS 的 md: 断点（768px）对齐：画板单列、详情面板从底部起、通知中心走底部 Sheet。
 */
export function useIsMobile(): boolean {
  return !useMediaQuery("(min-width: 768px)");
}
