import { describe, expect, it } from "vitest";
import { call, createTestServer, pushOps, setupUser } from "./helpers";

/**
 * T-N 编号。
 *
 * 用户原话：「四象限里每一个点应该要有一个简单的 id，主要是方便和 AI 沟通」。
 * 这组测试钉住三件事：
 *   1) 编号由服务端分配（REST 与同步推送两条写入路径都算）；
 *   2) 只增不减，删除不回收；
 *   3) MCP 可以直接用 T-12 引用任务。
 */
describe("任务编号 T-N", () => {
  it("新建任务时分配递增编号", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    const first = await call<{ seq: number }>(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "第一件事" },
    });
    const second = await call<{ seq: number }>(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "第二件事" },
    });

    expect(first.status).toBe(201);
    expect(first.body.data?.seq).toBe(1);
    expect(second.body.data?.seq).toBe(2);
  });

  it("客户端自带的 seq 不认（防止设备之间撞号）", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    const created = await call<{ seq: number }>(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "带脏 seq 的任务", seq: 999 },
    });
    expect(created.body.data?.seq).toBe(1);
  });

  it("同步推送新建的任务也会拿到编号，且更新不会改写它", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    const pushed = await pushOps(server, cookie, "device-test", [
      {
        opId: "op-seq-1",
        entity: "task",
        op: "upsert",
        id: "task-sync-1",
        baseRev: 0,
        at: 1_700_000_000_000,
        payload: {
          id: "task-sync-1",
          title: "离线新建的任务",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      },
    ]);
    expect(pushed.body.data?.results[0]?.status).toBe("applied");

    const after = await call<{ items: Array<{ id: string; seq: number }> }>(
      server,
      "GET",
      "/api/v1/tasks",
      { cookie },
    );
    const task = after.body.data?.items.find((item) => item.id === "task-sync-1");
    expect(task?.seq).toBeGreaterThan(0);

    // 更新时把 seq 写回原值：老客户端 payload 里没有 seq 也不会清零
    const updated = await pushOps(server, cookie, "device-test", [
      {
        opId: "op-seq-2",
        entity: "task",
        op: "upsert",
        id: "task-sync-1",
        baseRev: 1,
        at: 1_700_000_001_000,
        payload: {
          id: "task-sync-1",
          title: "离线新建的任务（改）",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_001_000,
        },
      },
    ]);
    expect(updated.body.data?.results[0]?.status).toBe("applied");

    const again = await call<{ items: Array<{ id: string; seq: number }> }>(
      server,
      "GET",
      "/api/v1/tasks",
      { cookie },
    );
    const same = again.body.data?.items.find((item) => item.id === "task-sync-1");
    expect(same?.seq).toBe(task?.seq);
  });

  it("删除任务后编号不回收：下一个号继续往后", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    const a = await call<{ id: string; seq: number }>(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "A" },
    });
    await call(server, "DELETE", `/api/v1/tasks/${a.body.data?.id}`, { cookie });

    const b = await call<{ seq: number }>(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "B" },
    });
    expect(b.body.data?.seq).toBe(2);
  });

  it("MCP 可以直接用 T-2 引用任务", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    await call(server, "POST", "/api/v1/tasks", { cookie, body: { title: "一号" } });
    await call(server, "POST", "/api/v1/tasks", { cookie, body: { title: "二号" } });

    const key = await call<{ plaintext: string }>(server, "POST", "/api/v1/api-keys", {
      cookie,
      body: { name: "seq-test", scopes: ["read", "write"] },
    });
    const bearer = key.body.data?.plaintext ?? "";

    const rpc = await call<{ result?: { content?: Array<{ text?: string }> } }>(
      server,
      "POST",
      "/api/v1/mcp",
      {
        headers: { authorization: `Bearer ${bearer}` },
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_task", arguments: { id: "T-2" } },
        },
      },
    );
    expect(rpc.status).toBe(200);
    const parsed = JSON.parse(
      (rpc.body as unknown as { result?: { content?: Array<{ text?: string }> } }).result
        ?.content?.[0]?.text ?? "{}",
    ) as { title?: string };
    expect(parsed.title).toBe("二号");
  });

  it("命令层写入（MCP create_task）也分配 T-N：AI 建的任务不是 T-?", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    // 先有一个 REST 建的任务占住 T-1
    await call(server, "POST", "/api/v1/tasks", { cookie, body: { title: "已有任务" } });

    const key = await call<{ plaintext: string }>(server, "POST", "/api/v1/api-keys", {
      cookie,
      body: { name: "mcp-seq-test", scopes: ["read", "write"] },
    });
    const bearer = key.body.data?.plaintext ?? "";

    const created = await call<{ result?: { content?: Array<{ text?: string }> } }>(
      server,
      "POST",
      "/api/v1/mcp",
      {
        headers: { authorization: `Bearer ${bearer}` },
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "create_task", arguments: { title: "AI 建的任务", quadrant: 1 } },
        },
      },
    );
    expect(created.status).toBe(200);
    const task = JSON.parse(
      (created.body as unknown as { result?: { content?: Array<{ text?: string }> } }).result
        ?.content?.[0]?.text ?? "{}",
    ) as { id?: string; seq?: number; title?: string };
    expect(task.title).toBe("AI 建的任务");
    expect(task.seq).toBe(2);

    // 下一次 REST 新建接着 T-3，不撞号
    const next = await call<{ seq: number }>(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "后面的任务" },
    });
    expect(next.body.data?.seq).toBe(3);
  });

  it("命令层写入：triage_inbox 建出的任务也有编号", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);

    const key = await call<{ plaintext: string }>(server, "POST", "/api/v1/api-keys", {
      cookie,
      body: { name: "mcp-triage-seq", scopes: ["read", "write"] },
    });
    const bearer = key.body.data?.plaintext ?? "";

    const rpcCall = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await call(server, "POST", "/api/v1/mcp", {
        headers: { authorization: `Bearer ${bearer}` },
        body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
      });
      expect(res.status).toBe(200);
      const raw = res.body as unknown as {
        result?: { content?: Array<{ text?: string }> };
        error?: unknown;
      };
      const text = raw.result?.content?.[0]?.text ?? "{}";
      return JSON.parse(text) as Record<string, unknown>;
    };

    const captured = await rpcCall(3, "capture", { text: "明天下午 3 点交高数作业" });
    const inboxId = captured.inboxId as string;
    expect(inboxId).toBeTruthy();

    const triaged = await rpcCall(4, "triage_inbox", {
      id: inboxId,
      patch: { title: "交高数作业", quadrant: 1 },
    });
    const task = triaged.task as { id: string; seq: number; title: string };
    expect(task.title).toBe("交高数作业");
    expect(task.seq).toBe(1);

    // 列表接口读到的也是同一个编号（缺投影/字段对齐时这里会翻车）
    const list = await call<{ items: Array<{ id: string; title: string; seq: number }> }>(
      server,
      "GET",
      "/api/v1/tasks",
      { cookie },
    );
    const listed = list.body.data?.items.find((item) => item.id === task.id);
    expect(listed?.seq).toBe(1);
  });
});
