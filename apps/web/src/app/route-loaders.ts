import type { ComponentType } from "react";

/**
 * 路由级懒加载与预取（第二轮反馈：更新后左侧栏切换要等 1~2 秒）。
 *
 * 为什么更新后会慢：Vite 的 chunk 名带内容哈希，且懒加载 chunk 会引用入口 chunk 的文件名；
 * 入口（shared 包）一改，**所有页面 chunk 都换名**。更新后浏览器/SW/Cloudflare 里都没有新名字，
 * 第一次点每个侧栏入口都要现下 4~5 个 chunk，在慢一点的网络下就是 1~2 秒。
 *
 * 对策不是重新发明路由，而是把「点击才发现要下载」提前成「还没点就开始下载」：
 * - 鼠标移到/聚焦到侧栏入口时，立刻 import 对应页面（点击时通常已在内存里，路由切换 <100ms）；
 * - AppShell 空闲时预取其余页面，首屏渲染完一两秒后，所有入口都已就绪；
 * - 预取失败不抛错、不阻塞，用户真点时照样会重新加载并照常显示骨架。
 *
 * 单独抽成模块是为了：
 * 1. router 与预取共用同一份路径 → loader 映射，不会出现「预取了 A、点开却是 B」；
 * 2. 纯工厂 `createRoutePrefetcher` 可以单测去重/失败重试/`/courses/:id` 归一化，不会在单测里拖起整页。
 */

export type LazyPageLoader = () => Promise<{ default: ComponentType }>;

/** 侧栏/路由里真正懒加载的页面（四象限首页是同步加载的，不在表里） */
export const LAZY_PAGE_LOADERS = {
  "/inbox": () => import("@/pages/InboxPage"),
  "/calendar": () => import("@/pages/CalendarPage"),
  "/courses": () => import("@/pages/CoursesPage"),
  "/courses/:courseId": () => import("@/pages/CourseDetailPage"),
  "/okr": () => import("@/pages/OkrPage"),
  "/review": () => import("@/pages/ReviewPage"),
  "/kpi": () => import("@/pages/KpiPage"),
  "/focus": () => import("@/pages/FocusPage"),
  "/mindmap": () => import("@/pages/MindMapPage"),
  "/settings": () => import("@/pages/SettingsPage"),
} as const satisfies Record<string, LazyPageLoader>;

export type LazyPagePath = keyof typeof LAZY_PAGE_LOADERS;

/** 把实际 pathname 归一到预取表的 key：/courses/xxx → /courses/:courseId，去掉尾斜杠 */
export function normalizePrefetchPath(path: string): string {
  const clean = (path.split(/[?#]/)[0] ?? "").replace(/\/+$/, "") || "/";
  if (clean.startsWith("/courses/") && clean !== "/courses/") return "/courses/:courseId";
  return clean;
}

export interface RoutePrefetcher {
  loaderFor: (path: string) => LazyPageLoader | null;
  /** 预取一个路径；已预取过/正在预取返回 null，否则返回加载 Promise（永不 reject） */
  prefetch: (path: string) => Promise<unknown> | null;
  prefetchAll: () => void;
  /**
   * 已预取完成的页面组件；未完成返回 null。
   *
   * 为什么要单独拿组件而不是继续让 React.lazy 接管：实测 React.lazy 即使模块已预取
   * （loader 4ms 就 resolve）也要约 300ms 才提交页面，首次切页仍有明显等待。
   * 预取完成后直接渲染缓存里的组件，首屏/切页都能立刻出内容；未预取时才回退 lazy。
   */
  getPreloadedComponent: (path: string) => ComponentType | null;
}

/**
 * 预取器工厂。
 *
 * `settled` 记录已经成功加载过的 key；`inflight` 记录还没结束的 Promise。
 * 失败时把 key 从 inflight 移除，允许下次真正点击时重试（不能因为一次网络抖动就永久放弃）。
 * 成功/失败都吞掉错误——预取只是优化，不能变成新的报错源。
 */
export function createRoutePrefetcher(loaders: Record<string, LazyPageLoader>): RoutePrefetcher {
  const inflight = new Map<string, Promise<unknown>>();
  const settled = new Set<string>();
  const components = new Map<string, ComponentType>();

  const loaderFor = (path: string): LazyPageLoader | null => {
    const key = normalizePrefetchPath(path);
    return loaders[key] ?? null;
  };

  const prefetch = (path: string): Promise<unknown> | null => {
    const clean = normalizePrefetchPath(path);
    const loader = loaders[clean];
    if (!loader || settled.has(clean) || inflight.has(clean)) return null;
    const run = loader()
      .then((module) => {
        if (module?.default) components.set(clean, module.default);
        settled.add(clean);
        return null;
      })
      .catch(() => null)
      .finally(() => {
        inflight.delete(clean);
      });
    inflight.set(clean, run);
    return run;
  };

  const prefetchAll = (): void => {
    for (const key of Object.keys(loaders)) {
      void prefetch(key);
    }
  };

  const getPreloadedComponent = (path: string): ComponentType | null => {
    return components.get(normalizePrefetchPath(path)) ?? null;
  };

  return { loaderFor, prefetch, prefetchAll, getPreloadedComponent };
}

const prefetcher = createRoutePrefetcher(LAZY_PAGE_LOADERS);

export const loaderForRoute = prefetcher.loaderFor;
export const prefetchRoute = prefetcher.prefetch;
export const prefetchAllRoutes = prefetcher.prefetchAll;
export const getPreloadedComponent = prefetcher.getPreloadedComponent;
