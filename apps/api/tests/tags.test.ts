import { describe, expect, it } from "vitest";
import { call, createTestServer, setupUser } from "./helpers";

/**
 * 标签写入与搜索的端到端约束（API 层）。
 *
 * 用户反馈：「单独一个 #XXX 时把 # 也放进了标签，导致无法搜索、匹配」。
 * 现在 TaskSchema 统一清洗标签（所有写入路径都会经过它），MCP search 也能按标签搜。
 */
describe("标签：写入清洗与按标签搜索", () => {
  it("REST 新建/PATCH：标签前导 # 被剥掉并去重", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    const created = await call<{ id: string; tags: string[] }>(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "带标签的任务", tags: ["#作业", " 作业 ", "#数学", "", "C#"] },
    });
    expect(created.status).toBe(201);
    expect(created.body.data?.tags).toEqual(["作业", "数学", "C#"]);

    const patched = await call<{ tags: string[] }>(
      server,
      "PATCH",
      `/api/v1/tasks/${created.body.data?.id}`,
      { cookie, body: { tags: ["#新的", "#新的", "普通"] } },
    );
    expect(patched.status).toBe(200);
    expect(patched.body.data?.tags).toEqual(["新的", "普通"]);
  });

  it("MCP create_task：AI 传 #标签 也会落成干净标签，并有 T-N 编号", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);
    const key = await call<{ plaintext: string }>(server, "POST", "/api/v1/api-keys", {
      cookie,
      body: { name: "tags-test", scopes: ["read", "write"] },
    });
    const bearer = key.body.data?.plaintext ?? "";

    const rpc = await call(server, "POST", "/api/v1/mcp", {
      headers: { authorization: `Bearer ${bearer}` },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_task",
          arguments: { title: "AI 建的任务", tags: ["#AI标签", "作业"] },
        },
      },
    });
    expect(rpc.status).toBe(200);
    const raw = rpc.body as unknown as { result?: { content?: Array<{ text?: string }> } };
    const task = JSON.parse(raw.result?.content?.[0]?.text ?? "{}") as {
      tags?: string[];
      seq?: number;
    };
    expect(task.tags).toEqual(["AI标签", "作业"]);
    expect(task.seq).toBeGreaterThan(0);
  });

  it("MCP search 能按标签搜到任务（带不带 # 都行）", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);
    await call(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "普通标题", tags: ["特别标签"] },
    });

    const key = await call<{ plaintext: string }>(server, "POST", "/api/v1/api-keys", {
      cookie,
      body: { name: "search-test", scopes: ["read", "write"] },
    });
    const bearer = key.body.data?.plaintext ?? "";

    const search = async (q: string) => {
      const rpc = await call(server, "POST", "/api/v1/mcp", {
        headers: { authorization: `Bearer ${bearer}` },
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "search", arguments: { q } },
        },
      });
      const raw = rpc.body as unknown as { result?: { content?: Array<{ text?: string }> } };
      return JSON.parse(raw.result?.content?.[0]?.text ?? "{}") as {
        counts?: { tasks?: number };
        tasks?: Array<{ title: string }>;
      };
    };

    const byTag = await search("特别标签");
    expect(byTag.counts?.tasks).toBe(1);
    expect(byTag.tasks?.[0]?.title).toBe("普通标题");

    const byHashTag = await search("#特别标签");
    expect(byHashTag.counts?.tasks).toBe(1);
  });
});
