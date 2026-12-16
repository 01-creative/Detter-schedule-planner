import type { ComponentType } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  createRoutePrefetcher,
  normalizePrefetchPath,
  type LazyPageLoader,
} from "../route-loaders";

const Page = (() => null) as unknown as ComponentType;

function deferredLoader() {
  let resolve!: (value: { default: ComponentType }) => void;
  const loader = vi.fn(
    () =>
      new Promise<{ default: ComponentType }>((res) => {
        resolve = res;
      }),
  );
  return {
    loader: loader as unknown as LazyPageLoader,
    resolve: () => resolve({ default: Page }),
    spy: loader,
  };
}

/**
 * 路由预取：解决更新后首次点侧栏入口要现下 chunk（1~2 秒）。
 * 这里钉住去重、失败重试、/courses/:id 归一化与 prefetchAll 覆盖所有页面。
 */
describe("normalizePrefetchPath", () => {
  it("去掉 query/hash 与尾斜杠", () => {
    expect(normalizePrefetchPath("/inbox")).toBe("/inbox");
    expect(normalizePrefetchPath("/inbox/")).toBe("/inbox");
    expect(normalizePrefetchPath("/inbox?tab=1#x")).toBe("/inbox");
    expect(normalizePrefetchPath("/")).toBe("/");
  });

  it("课程详情归一到 /courses/:courseId", () => {
    expect(normalizePrefetchPath("/courses/c-123")).toBe("/courses/:courseId");
    expect(normalizePrefetchPath("/courses/")).toBe("/courses");
    expect(normalizePrefetchPath("/courses")).toBe("/courses");
  });
});

describe("createRoutePrefetcher", () => {
  it("同一路径只加载一次；成功后不再重复；并发调用不重复触发", async () => {
    const inbox = deferredLoader();
    const prefetcher = createRoutePrefetcher({ "/inbox": inbox.loader });

    expect(prefetcher.loaderFor("/inbox/")).toBe(inbox.loader);
    expect(prefetcher.loaderFor("/nope")).toBeNull();
    expect(prefetcher.getPreloadedComponent("/inbox")).toBeNull();

    const first = prefetcher.prefetch("/inbox");
    expect(first).not.toBeNull();
    expect(prefetcher.prefetch("/inbox")).toBeNull();
    expect(inbox.spy).toHaveBeenCalledTimes(1);

    inbox.resolve();
    await first;
    expect(prefetcher.getPreloadedComponent("/inbox")).toBe(Page);
    expect(prefetcher.getPreloadedComponent("/inbox/")).toBe(Page);
    expect(prefetcher.prefetch("/inbox")).toBeNull();
    expect(inbox.spy).toHaveBeenCalledTimes(1);
  });

  it("预取失败不抛错，且允许下次真正点击时重试", async () => {
    let attempt = 0;
    const flaky = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("network down");
      return { default: Page };
    });
    const prefetcher = createRoutePrefetcher({
      "/kpi": flaky as unknown as LazyPageLoader,
    });

    await expect(prefetcher.prefetch("/kpi")).resolves.toBeNull();
    expect(flaky).toHaveBeenCalledTimes(1);
    expect(prefetcher.getPreloadedComponent("/kpi")).toBeNull();
    await expect(prefetcher.prefetch("/kpi")).resolves.toBeNull();
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(prefetcher.getPreloadedComponent("/kpi")).toBe(Page);
    expect(prefetcher.prefetch("/kpi")).toBeNull();
  });

  it("prefetchAll 覆盖所有页面（含课程详情模块）；/courses/xxx 命中详情 loader", async () => {
    const loaders = {
      "/inbox": vi.fn(async () => ({ default: Page })),
      "/courses": vi.fn(async () => ({ default: Page })),
      "/courses/:courseId": vi.fn(async () => ({ default: Page })),
    };
    const prefetcher = createRoutePrefetcher(loaders as unknown as Record<string, LazyPageLoader>);

    expect(prefetcher.loaderFor("/courses/c-9")).toBe(
      loaders["/courses/:courseId"] as unknown as LazyPageLoader,
    );
    prefetcher.prefetchAll();
    await Promise.resolve();
    await Promise.resolve();
    expect(loaders["/inbox"]).toHaveBeenCalledTimes(1);
    expect(loaders["/courses"]).toHaveBeenCalledTimes(1);
    expect(loaders["/courses/:courseId"]).toHaveBeenCalledTimes(1);
    expect(prefetcher.getPreloadedComponent("/courses/c-9")).toBe(Page);

    await prefetcher.prefetch("/courses/c-9");
    expect(loaders["/courses/:courseId"]).toHaveBeenCalledTimes(1);
  });
});
