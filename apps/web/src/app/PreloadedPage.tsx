import type { ComponentType } from "react";
import { getPreloadedComponent, type LazyPagePath } from "./route-loaders";

/**
 * 路由页面出口：已预取的页面直接渲染缓存组件，未预取才回退 React.lazy。
 *
 * 实测（2026-12-16）：模块预取完成后，React.lazy 自身仍要约 300ms 才把页面挂上
 * （loader 4ms 就 resolve 了）；直接渲染预取到的组件则首帧即出页面。
 * 这里不引入状态订阅：预取通常发生在 hover/首屏空闲，点击时缓存已就绪；
 * 若点击时还没预取完，回退的 lazy 组件会在加载好后自行渲染，行为与原来一致。
 */
export function PreloadedPage({
  routeKey,
  fallback: Fallback,
}: {
  routeKey: LazyPagePath;
  /** 未预取时使用的 React.lazy 组件 */
  fallback: ComponentType;
}) {
  const Ready = getPreloadedComponent(routeKey);
  return Ready ? <Ready /> : <Fallback />;
}
