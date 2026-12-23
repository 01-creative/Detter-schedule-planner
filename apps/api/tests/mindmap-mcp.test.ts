import { describe, expect, it } from "vitest";
import { call, createTestServer, setupUser, type TestServer } from "./helpers";

interface RpcEnvelope {
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
}

async function rpc(server: TestServer, key: string, body: unknown): Promise<{ json: RpcEnvelope }> {
  const response = await server.app.request("/api/v1/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { json: (text.length > 0 ? JSON.parse(text) : {}) as RpcEnvelope };
}

function toolData<T>(envelope: RpcEnvelope): T {
  const result = envelope.result as ToolCallResult | undefined;
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string") throw new Error(JSON.stringify(envelope));
  return JSON.parse(text) as T;
}

async function callTool(server: TestServer, key: string, name: string, args: unknown = {}) {
  return (
    await rpc(server, key, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    })
  ).json;
}

async function createKey(server: TestServer, cookie: string): Promise<string> {
  const created = await call<{ plaintext: string }>(server, "POST", "/api/v1/api-keys", {
    cookie,
    body: { name: "mindmap-test", scopes: ["read", "write"] },
  });
  expect(created.status).toBe(201);
  return created.body.data?.plaintext ?? "";
}

describe("MCP 思维导图工具", () => {
  it("能读取、编辑、翻转、搜索、转任务并删除整棵子树", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);
    const key = await createKey(server, cookie);

    const created = toolData<{ map: { id: string }; root: { id: string } }>(
      await callTool(server, key, "create_mind_map", { title: "期末复习", rootText: "期末复习" }),
    );
    const mapId = created.map.id;
    const rootId = created.root.id;

    const first = toolData<{ id: string }>(
      await callTool(server, key, "create_mind_node", {
        mapId,
        parentId: rootId,
        text: "第一周考",
        notes: "高数、英语、概率",
        estimateMin: 90,
        side: -1,
      }),
    );
    const child = toolData<{ id: string }>(
      await callTool(server, key, "create_mind_node", {
        mapId,
        parentId: first.id,
        text: "学术英语写作",
        estimateMin: 60,
      }),
    );

    const detail = toolData<{
      count: number;
      nodes: Array<{ id: string; depth: number; notes: string; estimateMin: number }>;
    }>(await callTool(server, key, "get_mind_map", { id: mapId }));
    expect(detail.count).toBe(3);
    expect(detail.nodes.find((node) => node.id === first.id)).toMatchObject({
      depth: 1,
      notes: "高数、英语、概率",
      estimateMin: 90,
    });
    expect(detail.nodes.find((node) => node.id === child.id)?.depth).toBe(2);

    const flipped = toolData<{ side: number; notes: string; estimateMin: number }>(
      await callTool(server, key, "update_mind_node", {
        id: first.id,
        side: 1,
        notes: "改成英语和概率",
        estimateMin: 120,
      }),
    );
    expect(flipped).toMatchObject({ side: 1, notes: "改成英语和概率", estimateMin: 120 });

    const locked = toolData<{ locked: boolean; x: number; y: number }>(
      await callTool(server, key, "update_mind_node", {
        id: first.id,
        locked: true,
        x: 10,
        y: 20,
      }),
    );
    expect(locked).toMatchObject({ locked: true, x: 10, y: 20 });

    const unlockWithoutOffsets = await callTool(server, key, "update_mind_node", {
      id: first.id,
      locked: false,
    });
    expect(unlockWithoutOffsets.error?.message).toContain("offsetX");
    const unlocked = toolData<{ locked: boolean; offsetX: number; offsetY: number }>(
      await callTool(server, key, "update_mind_node", {
        id: first.id,
        locked: false,
        offsetX: 0,
        offsetY: 0,
      }),
    );
    expect(unlocked).toMatchObject({ locked: false, offsetX: 0, offsetY: 0 });

    await callTool(server, key, "update_mind_node", {
      id: first.id,
      offsetX: 50,
      offsetY: 20,
    });
    await callTool(server, key, "update_mind_node", { id: first.id, side: -1 });
    const aligned = toolData<{
      nodes: Array<{ id: string; offsetX: number; offsetY: number }>;
    }>(await callTool(server, key, "get_mind_map", { id: mapId, includePositions: true }));
    expect(aligned.nodes.find((node) => node.id === child.id)).toMatchObject({
      offsetX: 50,
      offsetY: 20,
    });

    const cycle = await callTool(server, key, "update_mind_node", {
      id: first.id,
      parentId: child.id,
    });
    expect(cycle.error?.message).toContain("子树");

    const found = toolData<{
      mindNodes: Array<{ id: string }>;
      counts: { mindNodes: number };
    }>(await callTool(server, key, "search", { q: "英语" }));
    expect(found.counts.mindNodes).toBeGreaterThanOrEqual(2);
    expect(found.mindNodes.some((node) => node.id === child.id)).toBe(true);

    const converted = toolData<{
      task: { id: string; title: string; quadrant: number };
      node: { kind: string; refId: string };
    }>(await callTool(server, key, "convert_mind_node_to_task", { id: first.id }));
    expect(converted.task).toMatchObject({ title: "第一周考", quadrant: 2 });
    expect(converted.node.kind).toBe("task");
    expect(converted.node.refId).toBe(converted.task.id);

    const removed = toolData<{ deletedCount: number }>(
      await callTool(server, key, "delete_mind_node", { id: first.id }),
    );
    expect(removed.deletedCount).toBe(2);
    const remaining = toolData<{ count: number }>(
      await callTool(server, key, "get_mind_map", { id: mapId }),
    );
    expect(remaining.count).toBe(1);

    const deletedMap = toolData<{ deletedNodes: number }>(
      await callTool(server, key, "delete_mind_map", { id: mapId }),
    );
    expect(deletedMap.deletedNodes).toBe(1);
    const list = toolData<{
      items: Array<{ id: string }>;
    }>(await callTool(server, key, "list_mind_maps"));
    expect(list.items.some((map) => map.id === mapId)).toBe(false);
  });

  it("从目标生成导图，并校验根节点唯一与硬固定坐标", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);
    const key = await createKey(server, cookie);

    const goal = await call<{ id: string }>(server, "POST", "/api/v1/goals", {
      cookie,
      body: { title: "期末复习" },
    });
    const goalId = goal.body.data?.id ?? "";
    await call(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "复习高数", goalId },
    });
    await call(server, "POST", "/api/v1/tasks", {
      cookie,
      body: { title: "复习英语", goalId },
    });

    const generated = toolData<{
      map: { id: string; title: string };
      root: { id: string; text: string; kind: string };
      children: Array<{ text: string; kind: string }>;
    }>(await callTool(server, key, "generate_mind_map_from_goal", { goalId }));
    expect(generated.map.title).toBe("期末复习");
    expect(generated.root).toMatchObject({ text: "期末复习", kind: "goal" });
    expect(generated.children.map((child) => child.text).sort()).toEqual(["复习英语", "复习高数"]);
    expect(generated.children.every((child) => child.kind === "task")).toBe(true);

    const duplicateRoot = await callTool(server, key, "create_mind_node", {
      mapId: generated.map.id,
      text: "第二个根",
    });
    expect(duplicateRoot.error?.message).toContain("根节点");

    const child = toolData<{ id: string }>(
      await callTool(server, key, "create_mind_node", {
        mapId: generated.map.id,
        parentId: generated.root.id,
        text: "手动节点",
      }),
    );
    const lockWithoutPosition = await callTool(server, key, "update_mind_node", {
      id: child.id,
      locked: true,
    });
    expect(lockWithoutPosition.error?.message).toContain("x 和 y");

    const softPosition = await callTool(server, key, "update_mind_node", {
      id: child.id,
      x: 10,
      y: 20,
    });
    expect(softPosition.error?.message).toContain("locked=true");

    const badLockedCreate = await callTool(server, key, "create_mind_node", {
      mapId: generated.map.id,
      parentId: generated.root.id,
      text: "坏固定",
      locked: true,
      x: null,
      y: null,
    });
    expect(badLockedCreate.error?.message).toContain("x/y");
  });

  it("MCP 翻侧会递归对齐整支后代，而不只是直接子节点", async () => {
    const server = await createTestServer();
    const cookie = await setupUser(server);
    const key = await createKey(server, cookie);
    const created = toolData<{ map: { id: string }; root: { id: string } }>(
      await callTool(server, key, "create_mind_map", { title: "递归翻侧" }),
    );
    const mapId = created.map.id;
    const parent = toolData<{ id: string }>(
      await callTool(server, key, "create_mind_node", {
        mapId,
        parentId: created.root.id,
        text: "第一周考",
        side: -1,
      }),
    );
    const child = toolData<{ id: string }>(
      await callTool(server, key, "create_mind_node", {
        mapId,
        parentId: parent.id,
        text: "学术英语写作",
      }),
    );
    const grandchild = toolData<{ id: string }>(
      await callTool(server, key, "create_mind_node", {
        mapId,
        parentId: child.id,
        text: "听力部分",
      }),
    );

    await callTool(server, key, "update_mind_node", { id: parent.id, side: 1 });
    const detail = toolData<{
      nodes: Array<{ id: string; side: number | null; offsetX: number; offsetY: number }>;
    }>(await callTool(server, key, "get_mind_map", { id: mapId, includePositions: true }));
    const parentNode = detail.nodes.find((node) => node.id === parent.id)!;
    for (const id of [child.id, grandchild.id]) {
      expect(detail.nodes.find((node) => node.id === id)).toMatchObject({
        side: null,
        offsetX: parentNode.offsetX,
        offsetY: parentNode.offsetY,
      });
    }
  });
});
