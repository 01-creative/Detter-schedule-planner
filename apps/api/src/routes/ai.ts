import { Hono } from "hono";
import type { AppEnv, ResolvedDeps } from "../env";
import { authenticateApiKey } from "../auth/apikey";
import { checkAiAccessRateLimit } from "../auth/ratelimit";
import { clientIp } from "../lib/respond";
import { buildAiDiscovery, renderAiGuideMarkdown } from "../services/aiDocs";

/**
 * 公开接入说明 + 带密钥的一键接入。
 *
 * 安全边界：
 * - /llms.txt 与 /.well-known/detter.json 完全公开，但只包含「怎么用」，
 *   不包含任何密钥、用户名、任务数据；命令清单从注册表生成。
 * - /ai?k=... 里有密钥，所以 Cache-Control: no-store、Referrer-Policy: no-referrer，
 *   并且按 IP 限流；密钥无效/过期统一 401，不透露它是否存在。
 * - 三个端点都不把查询串写进日志（项目的 errorLogger 只记 pathname）。
 */

const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";
const DISCOVERY_CACHE = "public, max-age=300";

function requestOrigin(url: string): string {
  return new URL(url).origin;
}

/**
 * 首页内容协商。
 *
 * 人用浏览器打开时 Accept 里是 text/html，交给后面的静态资源处理器（生产）或 404（纯 API）；
 * AI 用 fetch 且显式要 text/markdown 时，返回与 /llms.txt 同源的说明。
 */
function wantsMarkdown(accept: string | undefined): boolean {
  return /text\/markdown/i.test(accept ?? "");
}

export function aiAccessRoutes(deps: ResolvedDeps): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.get("/llms.txt", (c) => {
    const body = renderAiGuideMarkdown({
      origin: requestOrigin(c.req.url),
      version: deps.config.version,
    });
    return c.body(body, 200, {
      "content-type": TEXT_TYPE,
      "cache-control": DISCOVERY_CACHE,
      "x-content-type-options": "nosniff",
    });
  });

  router.get("/.well-known/detter.json", (c) => {
    const discovery = buildAiDiscovery({
      origin: requestOrigin(c.req.url),
      version: deps.config.version,
    });
    return c.json(discovery, 200, {
      "cache-control": DISCOVERY_CACHE,
      "x-content-type-options": "nosniff",
    });
  });

  router.get("/", async (c, next) => {
    if (!wantsMarkdown(c.req.header("accept"))) {
      // 正常浏览器 / 生产静态页：交回后续处理器
      return next();
    }
    const body = renderAiGuideMarkdown({
      origin: requestOrigin(c.req.url),
      version: deps.config.version,
    });
    return c.body(body, 200, {
      "content-type": MARKDOWN_TYPE,
      "cache-control": "no-store",
      vary: "Accept",
      "x-content-type-options": "nosniff",
    });
  });

  router.get("/ai", async (c) => {
    // 先限流再做密钥校验：无效 key 也计数，避免靠高频尝试碰运气
    const gate = await checkAiAccessRateLimit(
      deps.db,
      clientIp(c),
      deps.now(),
    );
    if (!gate.allowed) {
      c.header("retry-after", String(gate.retryAfterSec));
      return c.json(
        { ok: false, error: { code: "rate_limited", message: "请求太频繁，稍后再试" } },
        429,
      );
    }

    const apiKey = (c.req.query("k") ?? "").trim();
    const auth = apiKey ? await authenticateApiKey(deps.db, apiKey, deps.now()) : null;
    if (!auth) {
      // 统一 401：不区分「没给」「格式不对」「不存在」「已过期」，也不回显任何内容
      return c.json(
        { ok: false, error: { code: "unauthorized", message: "链接无效或已过期" } },
        401,
      );
    }

    const body = renderAiGuideMarkdown({
      origin: requestOrigin(c.req.url),
      version: deps.config.version,
      apiKey,
      scopes: auth.scopes,
    });
    return c.body(body, 200, {
      "content-type": MARKDOWN_TYPE,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
  });

  return router;
}
