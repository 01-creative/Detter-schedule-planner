import { describe, expect, it } from "vitest";
import { call, createTestServer, setupUser, type TestServer } from "./helpers";

interface RpcEnvelope {
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
}

async function rpc(server: TestServer, key: string, body: unknown): Promise<RpcEnvelope> {
  const response = await server.app.request("/api/v1/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return (text.length > 0 ? JSON.parse(text) : {}) as RpcEnvelope;
}

function toolData<T>(envelope: RpcEnvelope): T {
  const result = envelope.result as ToolCallResult | undefined;
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string") throw new Error(JSON.stringify(envelope));
  return JSON.parse(text) as T;
}

async function callTool(server: TestServer, key: string, name: string, args: unknown = {}) {
  return {
    envelope: await rpc(server, key, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  };
}

async function createKey(server: TestServer, cookie: string): Promise<string> {
  const created = await call<{ plaintext: string }>(server, "POST", "/api/v1/api-keys", {
    cookie,
    body: { name: "plane-visibility-test", scopes: ["read", "write"] },
  });
  expect(created.status).toBe(201);
  return created.body.data?.plaintext ?? "";
}

describe("MCP 四象限显示时间", () => {
  it("create_task / update_task 支持绝对时间与相对规则，并可清空", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);
    const key = await createKey(server, cookie);
    const startAt = Date.now() + 24 * 60 * 60 * 1000;

    const created = toolData<{
      id: string;
      planeShowFrom: number | null;
      planeShowRule: { anchor: string; offsetDays: number } | null;
      planeHideRule: { anchor: string; offsetDays: number } | null;
    }>(
      (
        await callTool(server, key, "create_task", {
          title: "期末复习",
          startAt,
          planeShowRule: { anchor: "occurrence", offsetDays: 0 },
          planeHideRule: { anchor: "occurrence", offsetDays: 0 },
        })
      ).envelope,
    );
    expect(created.planeShowFrom).toBeNull();
    expect(created.planeShowRule).toEqual({ anchor: "occurrence", offsetDays: 0 });
    expect(created.planeHideRule).toEqual({ anchor: "occurrence", offsetDays: 0 });

    const updated = toolData<{
      planeShowFrom: number | null;
      planeShowRule: { anchor: string; offsetDays: number } | null;
      planeHideRule: { anchor: string; offsetDays: number } | null;
    }>(
      (
        await callTool(server, key, "update_task", {
          id: created.id,
          planeShowFrom: startAt - 86_400_000,
          planeShowRule: null,
          planeHideRule: null,
        })
      ).envelope,
    );
    expect(updated.planeShowFrom).toBe(startAt - 86_400_000);
    expect(updated.planeShowRule).toBeNull();
    expect(updated.planeHideRule).toBeNull();
  });

  it("apply_day_visibility 只处理未完成、有开始时间且无截止时间的日程点，可 dryRun", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);
    const key = await createKey(server, cookie);
    const startAt = Date.now() + 24 * 60 * 60 * 1000;
    const dueAt = startAt + 60 * 60 * 1000;

    const make = async (body: Record<string, unknown>) => {
      const result = await call<{ id: string }>(server, "POST", "/api/v1/tasks", {
        cookie,
        body,
      });
      expect(result.status).toBe(201);
      return result.body.data?.id ?? "";
    };

    const scheduled = await make({ title: "当天日程", startAt });
    const deadline = await make({ title: "截止任务", dueAt });
    const both = await make({ title: "开始且截止", startAt, dueAt });
    const done = await make({ title: "已完成", startAt, status: "done" });
    const event = await make({ title: "日程事件", kind: "event", startAt });

    const dry = toolData<{ dryRun: boolean; count: number; updated: number }>(
      (await callTool(server, key, "apply_day_visibility", { dryRun: true })).envelope,
    );
    expect(dry).toMatchObject({ dryRun: true, count: 2, updated: 0 });

    const applied = toolData<{ dryRun: boolean; count: number; updated: number }>(
      (await callTool(server, key, "apply_day_visibility")).envelope,
    );
    expect(applied).toMatchObject({ dryRun: false, count: 2, updated: 2 });

    const tasks = await server.db.all<{ id: string; payload: string }>(
      "SELECT id, payload FROM tasks WHERE deleted_at IS NULL",
    );
    const byId = new Map(
      tasks.map((row) => [row.id, JSON.parse(row.payload) as Record<string, unknown>]),
    );
    for (const id of [scheduled, event]) {
      expect(byId.get(id)).toMatchObject({
        planeShowRule: { anchor: "occurrence", offsetDays: 0 },
        planeHideRule: { anchor: "occurrence", offsetDays: 0 },
      });
    }
    for (const id of [deadline, both, done]) {
      expect(byId.get(id)?.planeShowRule).toBeFalsy();
    }

    const again = toolData<{ updated: number }>(
      (await callTool(server, key, "apply_day_visibility")).envelope,
    );
    expect(again.updated).toBe(0);
  });
});
