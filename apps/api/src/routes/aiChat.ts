import { Hono } from "hono";
import { AiChatRequestSchema } from "@detter/shared";
import type { AppEnv, ResolvedDeps } from "../env";
import { currentAuth, requireScope } from "../auth/middleware";
import { clientIp, ok, readJson } from "../lib/respond";
import { assertAiChatRequestSize, readAiChatConfig, runAiChat } from "../services/aiChat";

/**
 * 右侧 AI 助手面板的服务端代理。
 *
 * 安全边界：
 * - 浏览器只与本服务通信（同源 Cookie + CSRF），厂商密钥只存在服务端设置里；
 * - 模型能做的操作全部经 `callMcpTool`，写操作自动进 audit_log；
 * - 响应与错误信息都不回显密钥（厂商回显也会被 provider 层擦掉）。
 *
 * 非流式：一次请求返回最终文本 + 工具调用摘要。
 */

export function aiChatRoutes(deps: ResolvedDeps): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  /** 非敏感配置：provider / 生效的 baseUrl/model / 是否已配密钥 / 预设元数据。 */
  router.get("/ai/chat/config", requireScope("read"), async (c) => {
    const auth = currentAuth(c);
    return ok(c, await readAiChatConfig(deps.db, auth.userId));
  });

  router.post("/ai/chat", requireScope("write"), async (c) => {
    const auth = currentAuth(c);
    const raw = await readJson(c);

    // 先卡总大小（图片 base64 很容易把请求撑过全局限流），再按契约校验字段
    assertAiChatRequestSize(raw);
    const request = AiChatRequestSchema.parse(raw);

    const result = await runAiChat({
      db: deps.db,
      userId: auth.userId,
      scopes: auth.scopes,
      actor: auth.via === "cookie" ? "ai:web" : "ai:apikey",
      ip: clientIp(c),
      now: deps.now(),
      request,
    });

    return ok(c, result);
  });

  return router;
}
