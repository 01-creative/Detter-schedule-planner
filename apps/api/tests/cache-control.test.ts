import { describe, expect, it } from "vitest";
import { cacheControlForPath } from "../src/lib/cache-control";

/**
 * 前端更新后切页慢/拿旧入口的缓存侧修复：
 * 带哈希的 /assets 可以一年强缓存；HTML、SW、预缓存清单、未哈希的 theme-init.js 必须回源校验。
 */
describe("cacheControlForPath", () => {
  it("带哈希的 /assets 永久强缓存", () => {
    expect(cacheControlForPath("/assets/index-D0d_9BhN.js")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(cacheControlForPath("/assets/CalendarPage-CYvGl8Z0.js")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(cacheControlForPath("/assets/index-B06125c0.css")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it("HTML 与 SPA 深链每次回源校验，避免部署后仍拿旧入口", () => {
    expect(cacheControlForPath("/")).toBe("no-cache");
    expect(cacheControlForPath("/index.html")).toBe("no-cache");
    expect(cacheControlForPath("/inbox")).toBe("no-cache");
    expect(cacheControlForPath("/courses/abc")).toBe("no-cache");
    expect(cacheControlForPath("/quadrant?x=1")).toBe("no-cache");
  });

  it("SW、预缓存清单与未哈希的 theme-init.js 不可长缓存", () => {
    expect(cacheControlForPath("/sw.js")).toBe("no-cache, no-store, must-revalidate");
    expect(cacheControlForPath("/precache-manifest.json")).toBe(
      "no-cache, no-store, must-revalidate",
    );
    expect(cacheControlForPath("/theme-init.js")).toBe("no-cache");
  });

  it("API 与各路由自管缓存的不覆盖", () => {
    expect(cacheControlForPath("/api/v1/tasks")).toBeNull();
    expect(cacheControlForPath("/api")).toBeNull();
    expect(cacheControlForPath("/ai")).toBeNull();
    expect(cacheControlForPath("/ai/task")).toBeNull();
    expect(cacheControlForPath("/llms.txt")).toBeNull();
    expect(cacheControlForPath("/.well-known/ai")).toBeNull();
  });

  it("图标/manifest 等普通静态文件保持 serveStatic 默认", () => {
    expect(cacheControlForPath("/icon-192.png")).toBeNull();
    expect(cacheControlForPath("/manifest.webmanifest")).toBeNull();
  });
});
