import { describeCommands, type ApiScope, type CommandInfo } from "@detter/shared";
import { AI_ACCESS_MAX_PER_MINUTE } from "../auth/ratelimit";

/**
 * AI 接入说明的单一生成器。
 *
 * 三处输出必须同源，否则「AI 按说明调用失败」会变成最难查的一类 bug：
 *   - GET /llms.txt            → 公开 Markdown（不带密钥）
 *   - GET /.well-known/detter.json → 公开 JSON（机器读）
 *   - GET /ai?k=...            → 带密钥的 Markdown（示例里的 base URL 与 key 已填好）
 *   - GET /（Accept: text/markdown）→ 同 /ai 的公开版本
 *
 * 命令清单只来自 @detter/shared 的命令注册表：新增命令时这里不用改。
 */

export interface AiGuideOptions {
  /** 站点 origin，例如 http://127.0.0.1:8773 */
  origin: string;
  version: string;
  /** 仅在 /ai 通过了密钥校验后传入；公开端点必须留空 */
  apiKey?: string | null;
  /** 当前密钥的权限，用于在说明里如实告知能不能写 */
  scopes?: ApiScope[];
}

interface CurlExample {
  title: string;
  description: string;
  method: string;
  url: string;
  body: unknown;
  curl: string;
}

const PRODUCT_DESCRIPTION =
  "Detter 是一个本地优先的个人日程管理器：任务、四象限、目标 / OKR、KPI、课程作业和番茄钟都在里面。";

function apiBase(origin: string): string {
  return `${origin}/api/v1`;
}

function commandParamLine(command: CommandInfo): string {
  if (command.params.length === 0) return "  参数：无";
  const parts = command.params.map(
    (param) => `\`${param.name}${param.required ? "*" : ""}\`（${param.type}）`,
  );
  return `  参数：${parts.join("、")}`;
}

function buildExamples(origin: string, key: string): CurlExample[] {
  const mcpUrl = `${apiBase(origin)}/mcp`;
  const body = (name: string, args: Record<string, unknown>, id: number): unknown => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

  const listTasks = body("list_tasks", { limit: 5 }, 1);
  const createTask = body(
    "create_task",
    { title: "周五前交高数作业", quadrant: 1 },
    2,
  );
  const getAgenda = body("get_agenda", {}, 3);

  const render = (payload: unknown): string =>
    [
      `curl -sS "${mcpUrl}" \\`,
      `  -H "authorization: Bearer ${key}" \\`,
      '  -H "content-type: application/json" \\',
      `  -d '${JSON.stringify(payload)}'`,
    ].join("\n");

  return [
    {
      title: "先看看有哪些任务（只读）",
      description: "确认地址和密钥都通；返回 JSON，不会改任何数据。",
      method: "POST",
      url: mcpUrl,
      body: listTasks,
      curl: render(listTasks),
    },
    {
      title: "记一笔（对应命令 task.create）",
      description: "在 Detter 里创建一条 Q1（重要且紧急）任务。",
      method: "POST",
      url: mcpUrl,
      body: createTask,
      curl: render(createTask),
    },
    {
      title: "看今天的日程（只读）",
      description: "date 不传就是今天；时间参数一律是毫秒时间戳。",
      method: "POST",
      url: mcpUrl,
      body: getAgenda,
      curl: render(getAgenda),
    },
  ];
}

function authLines(options: AiGuideOptions): string[] {
  return [
    "两种方式，任选一种：",
    "",
    "1. API Key（推荐给 AI、脚本、MCP）",
    "   请求头：`Authorization: Bearer <你的 API Key>`",
    "   密钥在 Detter 的「设置 → AI 接入 → 新建密钥」创建；明文只显示一次。",
    "2. 浏览器会话 Cookie（只适合浏览器内的页面）",
    "   先在 Detter 正常登录，之后同源请求会自动带上服务端下发的会话 Cookie。",
    "",
    "没带凭据或密钥无效会返回 401；写操作需要这把密钥带 write 权限。",
  ];
}

/** 面向 LLM 的 Markdown 说明。公开调用时不会出现任何真实密钥。 */
export function renderAiGuideMarkdown(options: AiGuideOptions): string {
  const base = apiBase(options.origin);
  const mcpUrl = `${base}/mcp`;
  const key = options.apiKey ?? "<你的 API Key>";
  const commands = describeCommands();
  const examples = buildExamples(options.origin, key);

  const lines: string[] = [
    "# Detter · AI 接入说明",
    "",
    PRODUCT_DESCRIPTION,
    "你可以直接查、建、改、删日程数据；所有写操作都会记进审计日志。",
    "",
    `- 站点：${options.origin}`,
    `- API 根地址：${base}`,
    `- MCP 地址：${mcpUrl}（JSON-RPC 2.0，推荐）`,
    `- 版本：${options.version}`,
    "",
  ];

  if (options.apiKey) {
    const scopes = options.scopes ?? [];
    lines.push(
      "> 这份说明里的地址与密钥已经填好。",
      "> 它等同于你的密钥：只发给你信任的 AI，不要贴到公开聊天或公开仓库里。",
      `> 当前密钥权限：${scopes.length > 0 ? scopes.join(" / ") : "未知"}${
        scopes.includes("write") || scopes.includes("admin")
          ? ""
          : "（只有读权限，写操作会失败；需要写就回设置页新建一把带写权限的密钥）"
      }`,
      "",
    );
  }

  lines.push("## 怎么鉴权", "", ...authLines(options), "");

  lines.push(
    "## 能做什么",
    "",
    "下面这份清单由服务端的命令注册表生成，和网页、MCP 用的是同一套实现。",
    "`*` 表示必填；括号里是参数的大致类型。",
    "",
  );
  for (const command of commands) {
    lines.push(`- \`${command.name}\` — ${command.summary || "（暂无说明）"}`);
    lines.push(commandParamLine(command));
  }
  lines.push(
    "",
    "约定：",
    "- 时间参数一律是毫秒时间戳（本地时区 Asia/Shanghai），不要传 ISO 字符串。",
    "- quadrant：1=重要且紧急，2=重要不紧急，3=紧急不重要，4=不重要不紧急。",
    "- 课程类日期（add_assessment / add_assignment / set_semester_start）是例外：可以传 `2026-12-01` 这样的日期。",
    "- REST 也有一套读写接口，例如 `GET /api/v1/tasks?limit=5`。",
    "",
    "## 直接照抄的 curl",
    "",
    "三个例子都只改标题里的参数就能跑。",
    "",
  );
  examples.forEach((example, index) => {
    lines.push(`### ${index + 1}. ${example.title}`, "", example.description, "", "```bash", example.curl, "```", "");
  });

  lines.push(
    "MCP 客户端也可以先发 `tools/list` 看完整工具表（`initialize` → `tools/list` → `tools/call`）。",
    "",
    "## 怎么拿到密钥",
    "",
    "1. 浏览器登录 Detter，打开「设置 → AI 接入」。",
    "2. 点「新建密钥」，权限选「读取 + 写入」。",
    "3. 明文只显示一次，立刻复制保存。",
    "4. 想少填配置，把这条链接发给 AI：",
    `   ${options.origin}/ai?k=<你的 API Key>`,
    "   拿到链接的 AI 打开后，会看到填好地址和密钥的这份说明。",
    "",
  );

  return lines.join("\n");
}

export interface AiDiscovery {
  name: string;
  description: string;
  version: string;
  apiBase: string;
  mcp: {
    url: string;
    protocol: string;
    methods: string[];
    recommended: boolean;
  };
  auth: {
    methods: Array<{
      type: "apiKey" | "sessionCookie";
      header?: string;
      note: string;
    }>;
  };
  commands: CommandInfo[];
  conventions: Record<string, string>;
  examples: Array<{
    title: string;
    description: string;
    method: string;
    url: string;
    body: unknown;
    curl: string;
  }>;
  links: {
    llmsTxt: string;
    discovery: string;
    aiAccess: string;
  };
}

/** 机器可读的接入发现文档（不含密钥、用户名、任务数据）。 */
export function buildAiDiscovery(options: AiGuideOptions): AiDiscovery {
  const base = apiBase(options.origin);
  return {
    name: "Detter",
    description: PRODUCT_DESCRIPTION,
    version: options.version,
    apiBase: base,
    mcp: {
      url: `${base}/mcp`,
      protocol: "JSON-RPC 2.0 over HTTP",
      methods: ["initialize", "tools/list", "tools/call", "ping"],
      recommended: true,
    },
    auth: {
      methods: [
        {
          type: "apiKey",
          header: "Authorization: Bearer <API_KEY>",
          note: "在「设置 → AI 接入 → 新建密钥」创建，明文只显示一次；写操作需要 write 权限。",
        },
        {
          type: "sessionCookie",
          note: "先登录 Detter，浏览器同源请求会自动带会话 Cookie；脚本与 MCP 不要用这种方式。",
        },
      ],
    },
    commands: describeCommands(),
    conventions: {
      time: "时间参数一律是毫秒时间戳（Asia/Shanghai），课程类日期可传 2026-12-01。",
      quadrant: "1=重要且紧急，2=重要不紧急，3=紧急不重要，4=不重要不紧急。",
      scopes: "read 只能读；write 能增删改；admin 还能管理密钥和密码。给 AI 用 read + write。",
      rateLimit: `GET /ai 每个 IP 每分钟最多 ${AI_ACCESS_MAX_PER_MINUTE} 次。`,
    },
    examples: buildExamples(options.origin, "<你的 API Key>"),
    links: {
      llmsTxt: `${options.origin}/llms.txt`,
      discovery: `${options.origin}/.well-known/detter.json`,
      aiAccess: `${options.origin}/ai?k=<你的 API Key>`,
    },
  };
}
