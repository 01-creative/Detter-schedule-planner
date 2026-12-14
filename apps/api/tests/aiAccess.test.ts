import { describe, expect, it, vi } from "vitest";
import { COMMAND_NAMES, describeCommands } from "@detter/shared";
import { call, createTestServer, setupUser, TEST_PASSWORD, type TestServer } from "./helpers";

/**
 * AI 接入说明的验收（公开说明 / 带密钥链接）。
 *
 * 重点不是文案，而是三条边界：
 * 1. 公开端点只讲「怎么用」，任何密钥、用户名、任务数据都不能出现；
 * 2. /ai 只有持有效密钥才能拿到说明，无效/过期统一 401，并限流；
 * 3. 命令清单必须来自 COMMANDS 注册表，新增命令时文档自动跟上。
 */

const LOCAL_NOW = new Date(2026, 11, 14, 9, 0, 0).getTime();
const SECRET_TASK_TITLE = "绝密任务-7c1e9a";
const SECRET_DISPLAY_NAME = "私密用户名-9f3a2b";

interface KeyData {
  id: string;
  prefix: string;
  plaintext: string;
}

async function createKey(
  server: TestServer,
  cookie: string,
  input: { scopes?: Array<"read" | "write" | "admin">; expiresInDays?: number } = {},
): Promise<KeyData> {
  const created = await call<KeyData>(server, "POST", "/api/v1/api-keys", {
    cookie,
    body: {
      name: "ai-link-test",
      scopes: input.scopes ?? ["read", "write"],
      ...(input.expiresInDays === undefined ? {} : { expiresInDays: input.expiresInDays }),
    },
  });
  expect(created.status).toBe(201);
  if (!created.body.data) throw new Error(`创建密钥失败：${JSON.stringify(created.body)}`);
  return created.body.data;
}

function request(
  server: TestServer,
  url: string,
  options: { accept?: string; headers?: Record<string, string>; method?: string; body?: unknown } = {},
): Promise<Response> {
  const headers = new Headers(options.headers ?? {});
  if (options.accept) headers.set("accept", options.accept);
  const hasBody = options.body !== undefined;
  if (hasBody) headers.set("content-type", "application/json");
  return Promise.resolve(
    server.app.request(url, {
      method: options.method ?? "GET",
      headers,
      body: hasBody ? JSON.stringify(options.body) : undefined,
    }),
  );
}

async function bodyText(response: Response): Promise<string> {
  return response.text();
}

/** 公开端点绝不该出现的字符串：真实密钥、密钥前缀、密码、用户名、任务标题。 */
function expectNoSecrets(text: string, key: KeyData): void {
  expect(text).not.toContain(key.plaintext);
  expect(text).not.toContain(key.prefix);
  expect(text).not.toContain(TEST_PASSWORD);
  expect(text).not.toContain(SECRET_DISPLAY_NAME);
  expect(text).not.toContain(SECRET_TASK_TITLE);
  // 连密钥形态都不出现：公开说明里只写 <你的 API Key>
  expect(text).not.toContain("dtk_");
}

async function seedUserAndSecrets(server: TestServer): Promise<{ cookie: string; key: KeyData }> {
  const cookie = await setupUser(server);
  await server.db.run("UPDATE users SET display_name = ?", [SECRET_DISPLAY_NAME]);

  const created = await call(server, "POST", "/api/v1/tasks", {
    cookie,
    body: { title: SECRET_TASK_TITLE },
  });
  expect(created.status).toBe(201);

  return { cookie, key: await createKey(server, cookie) };
}

describe("AI 接入说明 · 公开端点", () => {
  it("GET /llms.txt 是可读的纯文本，并包含产品、鉴权、命令与三个 curl", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const response = await request(server, "http://localhost/llms.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");

    const text = await bodyText(response);
    expect(text).toContain("Detter");
    expect(text).toContain("http://localhost/api/v1");
    expect(text).toContain("Authorization: Bearer");
    expect(text).toContain("浏览器会话 Cookie");
    expect(text).toContain("怎么拿到密钥");
    expect(text).toContain("tools/call");
    expect(text.match(/^### \d+\. /gm)?.length ?? 0).toBe(3);
  });

  it("命令清单逐条来自 COMMANDS 注册表（含说明与参数）", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const text = await bodyText(await request(server, "http://localhost/llms.txt"));
    const commands = describeCommands();

    expect(commands).toHaveLength(COMMAND_NAMES.length);
    for (const command of commands) {
      expect(command.summary.length, `${command.name} 缺少一句话说明`).toBeGreaterThan(0);
      expect(text).toContain(`\`${command.name}\` — ${command.summary}`);
      for (const param of command.params) {
        expect(text).toContain(param.name);
      }
    }
  });

  it("GET /.well-known/detter.json 的 commands 与注册表完全一致", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const response = await request(server, "http://localhost/.well-known/detter.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");

    const discovery = (await response.json()) as {
      name: string;
      apiBase: string;
      commands: Array<{ name: string; summary: string; params: Array<{ name: string; required: boolean; type: string }> }>;
      auth: { methods: Array<{ type: string }> };
      examples: unknown[];
    };
    expect(discovery.name).toBe("Detter");
    expect(discovery.apiBase).toBe("http://localhost/api/v1");
    expect(discovery.commands.map((command) => command.name)).toEqual([...COMMAND_NAMES]);
    expect(discovery.auth.methods.map((method) => method.type)).toEqual(["apiKey", "sessionCookie"]);
    expect(discovery.examples).toHaveLength(3);

    const createTask = discovery.commands.find((command) => command.name === "task.create");
    expect(createTask).toBeDefined();
    expect(createTask?.params).toContainEqual({ name: "title", required: true, type: "string" });
    expect(createTask?.params).toContainEqual({ name: "dueAt", required: false, type: "number" });
  });

  it("公开端点不包含密钥、密码、用户名或任务数据", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const { key } = await seedUserAndSecrets(server);

    const llms = await bodyText(await request(server, "http://localhost/llms.txt"));
    const discovery = await bodyText(
      await request(server, "http://localhost/.well-known/detter.json"),
    );

    expectNoSecrets(llms, key);
    expectNoSecrets(discovery, key);
  });
});

describe("AI 接入链接 · /ai?k=", () => {
  it("没给 key 返回 401，且响应里没有任何可用信息", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const response = await request(server, "http://localhost/ai");
    expect(response.status).toBe(401);

    const body = (await response.json()) as { ok: boolean; error?: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error?.code).toBe("unauthorized");
  });

  it("无效 key 返回 401，且不回显 key", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const { key } = await seedUserAndSecrets(server);
    const invalid = `${key.plaintext}0`;

    const response = await request(server, `http://localhost/ai?k=${encodeURIComponent(invalid)}`);
    expect(response.status).toBe(401);

    const text = await bodyText(response);
    expect(text).not.toContain(invalid);
    expect(text).not.toContain(key.plaintext);
    expect(text).not.toContain("dtk_");
  });

  it("过期 key 返回 401", async () => {
    let now = LOCAL_NOW;
    const server = await createTestServer({ now: () => now });
    const cookie = await setupUser(server);
    const key = await createKey(server, cookie, { expiresInDays: 1 });

    now += 2 * 24 * 60 * 60 * 1000;
    const response = await request(server, `http://localhost/ai?k=${encodeURIComponent(key.plaintext)}`);
    expect(response.status).toBe(401);
  });

  it("有效 key 返回填好 base URL 与 key 的 Markdown，并禁止缓存", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const { key } = await seedUserAndSecrets(server);

    const response = await request(server, `http://localhost/ai?k=${encodeURIComponent(key.plaintext)}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");

    const text = await bodyText(response);
    expect(text).toContain("http://localhost/api/v1");
    expect(text).toContain(key.plaintext);
    expect(text).toContain("task.create");
    expect(text).toContain("当前密钥权限：read / write");
  });

  it("同一 IP 每分钟最多 30 次，超了返回 429；换 IP 不受影响", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });

    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await request(server, "http://localhost/ai?k=bad", {
        headers: { "x-forwarded-for": "203.0.113.10" },
      });
      expect(response.status, `第 ${attempt + 1} 次应放行到鉴权层`).toBe(401);
    }

    const limited = await request(server, "http://localhost/ai?k=bad", {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();

    const otherIp = await request(server, "http://localhost/ai?k=bad", {
      headers: { "x-forwarded-for": "203.0.113.11" },
    });
    expect(otherIp.status).toBe(401);
  });

  it("限流窗口过去后恢复（不再是 429）", async () => {
    let now = LOCAL_NOW;
    const server = await createTestServer({ now: () => now });
    const { key } = await seedUserAndSecrets(server);

    for (let attempt = 0; attempt < 30; attempt += 1) {
      await request(server, "http://localhost/ai?k=bad");
    }
    expect((await request(server, "http://localhost/ai?k=bad")).status).toBe(429);

    now += 61_000;
    const recovered = await request(
      server,
      `http://localhost/ai?k=${encodeURIComponent(key.plaintext)}`,
    );
    expect(recovered.status).toBe(200);
  });

  it("密钥不会被写进日志（包括 401 的错误日志）", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const { key } = await seedUserAndSecrets(server);
    const spies = (["log", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );

    try {
      await request(server, `http://localhost/ai?k=${encodeURIComponent(key.plaintext)}`);
      await request(server, "http://localhost/ai?k=not-a-valid-key");
    } finally {
      const logged = spies
        .flatMap((spy) => spy.mock.calls)
        .map((args) => args.map((value) => String(value)).join(" "))
        .join("\n");
      spies.forEach((spy) => spy.mockRestore());
      expect(logged).not.toContain(key.plaintext);
      expect(logged).not.toContain("k=");
    }
  });

  it("/ai 说明里的 create_task 示例可以直接跑通（对应命令 task.create）", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const { key } = await seedUserAndSecrets(server);

    const markdown = await bodyText(
      await request(server, `http://localhost/ai?k=${encodeURIComponent(key.plaintext)}`),
    );
    const example = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_task",
        arguments: { title: "周五前交高数作业", quadrant: 1 },
      },
    };
    expect(markdown).toContain(JSON.stringify(example));

    const rpc = await request(server, "http://localhost/api/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${key.plaintext}` },
      body: example,
    });
    expect(rpc.status).toBe(200);
    const envelope = (await rpc.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const task = JSON.parse(envelope.result?.content?.[0]?.text ?? "{}") as {
      id: string;
      title: string;
      quadrant: number;
    };
    expect(task.title).toBe("周五前交高数作业");
    expect(task.quadrant).toBe(1);

    const listed = await call<{ items: Array<{ id: string; title: string }> }>(
      server,
      "GET",
      "/api/v1/tasks?limit=100",
      { headers: { authorization: `Bearer ${key.plaintext}` } },
    );
    expect(listed.status).toBe(200);
    expect(listed.body.data?.items.some((item) => item.id === task.id)).toBe(true);
  });
});

describe("首页内容协商", () => {
  it("Accept: text/markdown 时返回同一份说明", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const response = await request(server, "http://localhost/", { accept: "text/markdown" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("vary")).toContain("Accept");

    const text = await bodyText(response);
    expect(text).toContain("# Detter · AI 接入说明");
    expect(text).toContain("## 能做什么");
  });

  it("浏览器（Accept: text/html）不会拿到 Markdown", async () => {
    const server = await createTestServer({ now: () => LOCAL_NOW });
    const response = await request(server, "http://localhost/", {
      accept: "text/html,application/xhtml+xml",
    });
    expect(response.headers.get("content-type") ?? "").not.toContain("text/markdown");
    expect(response.status).toBe(404);
  });
});
