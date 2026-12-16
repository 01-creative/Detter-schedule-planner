import { useEffect, useState } from "react";

/**
 * 定时刷新的「现在」。
 *
 * 用途：让依赖时间的界面自己往前走——已完成 24 小时的点从平面消失、
 * 带运动矢量的点随每秒/每分钟移动。没有它，页面开着不动就永远停在
 * 打开那一刻的时间上。
 *
 * 默认 30 秒：对「24 小时」这类窗口足够；运动矢量需要更细的粒度时
 * 调用方传更小的 intervalMs（四象限用 usePlaneClock：有矢量 1 秒、没有 30 秒）。
 *
 * 两个容易忽略的细节：
 * - intervalMs 变化（节奏切换）时立刻对齐一次，避免沿用上一档留下的旧 now；
 * - 窗口重新聚焦 / 标签页切回来时立刻补一次（后台标签页的定时器会被浏览器节流）。
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    refresh();
    const timer = window.setInterval(refresh, intervalMs);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [intervalMs]);
  return now;
}
