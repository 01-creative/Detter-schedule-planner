import { Hono } from "hono";
import type { AppEnv, ResolvedDeps } from "../env";
import { checkAiAccessRateLimit } from "../auth/ratelimit";
import { clientIp } from "../lib/respond";
import { buildAiDiscovery, renderAiGuideHtml, renderAiGuideMarkdown } from "../services/aiDocs";

/**
 * 公开接入说明。
 *
 * 安全边界：
 * - /llms.txt、/.well-known/detter.json、/ai 全部**公开且不含任何密钥**，
 *   只说明「怎么用」；命令清单从注册表生成。
 * - 密钥走 URL 的 `#` 片段（`/ai#k=...`）：浏览器不会把片段发给服务器，
 *   反向代理的访问日志、CDN、浏览器历史里都不会留下密钥。
 *   代价是服务端渲染不出密钥，页面用一段本地脚本填进去（见 renderAiGuideHtml）。
 * - 旧的 `/ai?k=...` 明确拒绝（410），避免有人继续用会在日志里留密钥的写法。
 * - 三个端点都不把查询串写进日志（项目的 errorLogger 只记 pathname）。
 */

const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const HTML_TYPE = "text/html; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";
const DISCOVERY_CACHE = "public, max-age=300";
/** 接入页要跑一段内联脚本；页面本身没有用户数据、没有外部资源 */
const GUIDE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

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
    /*
     * 旧的 `?k=` 写法直接拒绝。
     *
     * 它会把密钥留在反向代理的访问日志和浏览器历史里，既然换了新格式，
     * 就不要再让老链接默默可用——直接告诉对方换成 `#k=`。
     */
    if (c.req.query("k")) {
      return c.json(
        {
          ok: false,
          error: {
            code: "gone",
            message: "这个链接格式已废弃：密钥会被中间层日志记录。请改用 /ai#k=… 的新链接。",
          },
        },
        410,
      );
    }

    // 公开页面也做一层限流，避免被当成免费的内容抓取源
    const gate = await checkAiAccessRateLimit(deps.db, clientIp(c), deps.now());
    if (!gate.allowed) {
      c.header("retry-after", String(gate.retryAfterSec));
      return c.json(
        { ok: false, error: { code: "rate_limited", message: "请求太频繁，稍后再试" } },
        429,
      );
    }

    const options = { origin: requestOrigin(c.req.url), version: deps.config.version };

    // AI 读页面时给它纯文本，省掉解析 HTML
    if (wantsMarkdown(c.req.header("accept"))) {
      return c.body(renderAiGuideMarkdown(options), 200, {
        "content-type": MARKDOWN_TYPE,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
    }

    return c.body(renderAiGuideHtml(options), 200, {
      "content-type": HTML_TYPE,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": GUIDE_CSP,
      "x-content-type-options": "nosniff",
    });
  });

  return router;
}
