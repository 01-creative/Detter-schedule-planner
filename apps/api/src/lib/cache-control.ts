/**
 * 静态资源缓存策略（单端口自托管时由 server.ts 套到响应上）。
 *
 * 背景（第二轮反馈：更新之后左侧栏切换要等 1~2 秒）：
 * - Vite 构建的页面 chunk 名带内容哈希，入口（shared 包）一改，所有懒加载 chunk 都换名；
 * - 原来静态响应统一 `Cache-Control: max-age=14400`（4 小时），HTML 还没有显式 no-cache；
 *   于是更新后既可能拿到旧入口 HTML（引用已删除的旧 chunk），又让新 chunk 在浏览器里缓存偏短；
 * - 这里按资源类型分开：
 *   - `/assets/*`：文件名自带哈希 → 一年 immutable，浏览器与 CDN 都可以放心长期缓存；
 *   - `/`、`/index.html`、SPA 深链：必须回源校验（no-cache），部署后刷新即生效；
 *   - `/sw.js`、`/precache-manifest.json`、`/theme-init.js`：未带哈希的小文件，不能长缓存，
 *     否则 SW 更新与主题初始化脚本会被旧副本卡住；
 *   - `/api/*`、`/ai`、`/llms.txt`、`/.well-known/*`：由各自路由处理，不覆盖。
 */
export function cacheControlForPath(pathname: string): string | null {
  const path = pathname.split(/[?#]/)[0] ?? "/";
  if (path === "/api" || path.startsWith("/api/")) return null;
  if (
    path === "/ai" ||
    path.startsWith("/ai/") ||
    path === "/llms.txt" ||
    path.startsWith("/.well-known/")
  ) {
    return null;
  }
  if (path.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  if (path === "/sw.js" || path === "/precache-manifest.json") {
    return "no-cache, no-store, must-revalidate";
  }
  if (path === "/theme-init.js") return "no-cache";
  if (path === "/" || path === "/index.html" || !/\.[A-Za-z0-9]+$/.test(path)) return "no-cache";
  // 图标、manifest 等普通静态文件继续用 serveStatic 的默认缓存（4 小时）
  return null;
}
