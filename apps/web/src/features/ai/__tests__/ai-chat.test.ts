import { describe, expect, it } from "vitest";
import { ApiError, NetworkFailure } from "@/lib/api";
import { aiChatErrorMessage, buildAiChatRequest, isAiNotConfigured } from "../ai-chat";

describe("buildAiChatRequest：请求消息构造", () => {
  it("只把图片挂在最新一条用户消息上；历史用户消息的图片被省略", () => {
    const request = buildAiChatRequest("add-task", [
      { role: "user", content: "第一张图", images: ["data:image/jpeg;base64,AAAA"] },
      { role: "assistant", content: "已记录" },
      { role: "user", content: "第二张图", images: ["data:image/jpeg;base64,BBBB"] },
    ]);

    expect(request.preset).toBe("add-task");
    expect(request.messages).toEqual([
      { role: "user", content: "第一张图" },
      { role: "assistant", content: "已记录" },
      { role: "user", content: "第二张图", images: ["data:image/jpeg;base64,BBBB"] },
    ]);
  });

  it("纯图片消息（content 为空）保留 images；没有图片时不带 images 字段", () => {
    const imageOnly = buildAiChatRequest("add-task", [
      { role: "user", content: "", images: ["data:image/jpeg;base64,AAAA"] },
    ]);
    expect(imageOnly.messages).toEqual([
      { role: "user", content: "", images: ["data:image/jpeg;base64,AAAA"] },
    ]);

    const textOnly = buildAiChatRequest("free", [{ role: "user", content: "你好" }]);
    expect(textOnly.messages[0]).toEqual({ role: "user", content: "你好" });
    expect(textOnly.messages[0]).not.toHaveProperty("images");
  });

  it("历史里的纯图片空消息补占位文字（否则服务端契约会拒绝空用户消息）", () => {
    const request = buildAiChatRequest("add-task", [
      { role: "user", content: "", images: ["data:image/jpeg;base64,AAAA"], imageCount: 1 },
      { role: "assistant", content: "收到截图，已记为任务。" },
      { role: "user", content: "再记一条文字通知" },
    ]);
    expect(request.messages).toEqual([
      { role: "user", content: "（上一轮发送的图片）" },
      { role: "assistant", content: "收到截图，已记为任务。" },
      { role: "user", content: "再记一条文字通知" },
    ]);
    expect(request.messages[0]).not.toHaveProperty("images");
  });

  it("最多保留最近 40 条消息；最新的用户图片最多保留 4 张", () => {
    const history = Array.from({ length: 45 }, (_, index) => ({
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `消息 ${index}`,
    }));
    const request = buildAiChatRequest("free", history);
    expect(request.messages).toHaveLength(40);
    expect(request.messages[0]?.content).toBe("消息 5");
    expect(request.messages.at(-1)?.content).toBe("消息 44");

    const manyImages = Array.from(
      { length: 6 },
      (_, index) => `data:image/jpeg;base64,${"A".repeat(8)}${index}`,
    );
    const withMany = buildAiChatRequest("add-task", [
      { role: "user", content: "图很多", images: manyImages },
    ]);
    expect(withMany.messages[0]?.images).toHaveLength(4);
  });

  it("hint 去掉首尾空白并截断；空消息列表直接抛错（不发空请求）", () => {
    const request = buildAiChatRequest("free", [{ role: "user", content: "hi" }], {
      hint: "  只处理数学作业  ",
    });
    expect(request.hint).toBe("只处理数学作业");
    expect(() => buildAiChatRequest("free", [])).toThrow("没有可发送的消息");
  });
});

describe("错误归类", () => {
  it("未配置类错误被识别；普通校验错误不算", () => {
    const notConfigured = new ApiError("not_configured", "还没配置", 503, {
      reason: "ai_not_configured",
    });
    expect(isAiNotConfigured(notConfigured)).toBe(true);
    expect(isAiNotConfigured(new ApiError("validation_error", "参数不对", 400))).toBe(false);
    expect(isAiNotConfigured(new Error("boom"))).toBe(false);
  });

  it("超时提示不再说「稍后会自动重试」；服务端错误信息原样透出", () => {
    const timeout = new NetworkFailure("timeout", "请求超时，稍后会自动重试");
    const message = aiChatErrorMessage(timeout);
    expect(message).toContain("AI 响应超时");
    expect(message).not.toContain("自动重试");

    const offline = aiChatErrorMessage(new NetworkFailure("network_error", "连不上服务器"));
    expect(offline).toContain("连不上服务器");

    const apiError = new ApiError("not_configured", "AI 对话还没有配置 API Key。", 503);
    expect(aiChatErrorMessage(apiError)).toBe("AI 对话还没有配置 API Key。");
  });
});
