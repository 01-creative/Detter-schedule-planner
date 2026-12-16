import { beforeEach, describe, expect, it } from "vitest";
import {
  AI_CHAT_MAX_STORED_MESSAGES,
  AI_CHAT_STORAGE_KEY,
  clearStoredHistory,
  loadStoredHistory,
  readStoredHistories,
  saveStoredHistory,
  type ChatMessage,
} from "../history";

function message(index: number, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `m-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    content: `消息 ${index}`,
    createdAt: 1_000 + index,
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("AI 对话历史（localStorage）", () => {
  it("按预设分开保存；最多保留最近 40 条", () => {
    saveStoredHistory(
      "add-task",
      Array.from({ length: 50 }, (_, index) => message(index)),
    );
    saveStoredHistory("free", [message(0, { content: "自由对话里的消息" })]);

    const addTask = loadStoredHistory("add-task");
    expect(addTask).toHaveLength(AI_CHAT_MAX_STORED_MESSAGES);
    expect(addTask[0]?.id).toBe("m-10");
    expect(addTask.at(-1)?.id).toBe("m-49");

    expect(loadStoredHistory("free").map((item) => item.content)).toEqual(["自由对话里的消息"]);
    expect(loadStoredHistory("plan-today")).toEqual([]);
  });

  it("图片不写进 localStorage，只保留张数提示；工具调用摘要会持久化", () => {
    saveStoredHistory("add-task", [
      message(0, {
        content: "看图",
        images: ["data:image/jpeg;base64,AAAA", "data:image/jpeg;base64,BBBB"],
        imageCount: 2,
      }),
      message(1, {
        content: "已处理",
        toolCalls: [
          { name: "create_task", args: { title: "交作业" }, ok: true, resultPreview: "交作业" },
        ],
      }),
    ]);

    const raw = localStorage.getItem(AI_CHAT_STORAGE_KEY) ?? "";
    expect(raw).not.toContain("data:image");
    expect(raw).not.toContain("AAAA");

    const restored = loadStoredHistory("add-task");
    expect(restored[0]).toMatchObject({ content: "看图", imageCount: 2 });
    expect(restored[0]?.images).toBeUndefined();
    expect(restored[1]?.toolCalls).toEqual([
      { name: "create_task", args: { title: "交作业" }, ok: true, resultPreview: "交作业" },
    ]);
  });

  it("损坏的存储返回空历史；清空只影响指定预设", () => {
    localStorage.setItem(AI_CHAT_STORAGE_KEY, "{not-json");
    expect(readStoredHistories()).toEqual({});
    expect(loadStoredHistory("free")).toEqual([]);

    saveStoredHistory("free", [message(0)]);
    saveStoredHistory("add-task", [message(1)]);
    clearStoredHistory("free");

    expect(loadStoredHistory("free")).toEqual([]);
    expect(loadStoredHistory("add-task")).toHaveLength(1);
  });

  it("非法条目被丢弃，图片字段不会从存储里恢复", () => {
    localStorage.setItem(
      AI_CHAT_STORAGE_KEY,
      JSON.stringify({
        free: [
          {
            id: "ok",
            role: "user",
            content: "保留",
            createdAt: 1,
            images: ["data:image/jpeg;base64,AAAA"],
            extra: "未知字段",
          },
          { role: "system", content: "丢弃", createdAt: 2 },
          { role: "assistant", content: 42, createdAt: 3 },
          "garbage",
        ],
      }),
    );

    const loaded = loadStoredHistory("free");
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual({ id: "ok", role: "user", content: "保留", createdAt: 1 });
  });
});
