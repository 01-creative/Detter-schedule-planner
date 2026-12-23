# AI 集成

> 目标：**让任何 AI 客户端（Claude Desktop / Cursor / Cherry Studio / 自建 agent / 手机快捷指令）都能读写你的日程**，
> 而不把产品绑死在某个模型或某个平台上。

三条通道，按接入成本从低到高：

| 通道                       | 适合                               | 是否需要 Key |
| -------------------------- | ---------------------------------- | ------------ |
| ① 上下文包导出（复制粘贴） | 临时分析、"帮我看看这周"           | 不需要       |
| ② REST API                 | 脚本、iOS 快捷指令、自动化         | 需要         |
| ③ MCP Server               | Claude Desktop / Cursor 等直接接管 | 需要         |

---

## 1. 凭证模型

```
Authorization: Bearer dtk_<8位prefix>_<32位secret>
```

- 在「设置 → AI 接入」里创建，**明文只显示一次**。
- scope：`read` / `write` / `admin`。给 AI 用 `write`，不要给 `admin`。
- 可设置过期时间；列表里能看到 `lastUsedAt`（发现异常立刻吊销）。
- 所有写操作进 `audit_log`，actor 记为 `apikey:<prefix>`。

### 1.1 一条链接接入（把网址发给 AI）

目标：在任意对话里想让 AI 记一笔时，只发一条链接；AI 打开后自己就知道地址、密钥和用法。

| 端点                               | 鉴权 | 内容                                                        |
| ---------------------------------- | ---- | ----------------------------------------------------------- |
| `GET /llms.txt`                    | 无   | 纯文本说明；命令清单由 `COMMANDS` 注册表生成                |
| `GET /.well-known/detter.json`     | 无   | 同内容的 JSON 结构（机器读）                                |
| `GET /ai`                          | 无   | 接入说明（浏览器看 HTML，`Accept: text/markdown` 看纯文本） |
| `GET /`（`Accept: text/markdown`） | 无   | 公开版说明；浏览器看到的仍是正常页面                        |

规则：

- 公开端点只讲「怎么用」，不含密钥、用户名、任务数据；连密钥形态（`dtk_`）都不出现。
- `/ai` 按 IP 每分钟最多 30 次（`ai_access_hits` 表），响应 `Cache-Control: no-store`、
  `Referrer-Policy: no-referrer`；查询串不写日志。
- 命令说明来自每条命令的 `summary`，参数从它的 zod schema 推导；新增命令只改注册表，
  公开说明自动跟上（`describeCommands()`）。
- 设置页「设置 → AI 接入 → 把这条链接发给 AI」：新建密钥后生成 `https://你的域名/ai#k=<新密钥>`，
  一键复制给 AI。**密钥放在 `#` 片段里**：浏览器不会把片段发给服务器，反向代理日志、CDN、
  浏览器历史都看不到；页面由一小段本地脚本把密钥填进示例。
  旧的 `?k=` 写法返回 410，避免密钥被中间层记进日志。

---

## 2. 上下文包（Context Pack）

### 2.1 用途

把「AI 需要知道的一切」压缩成一份结构化文档，用户复制给任意 AI：

- 这周有哪些任务、哪些逾期
- 目标与 OKR 进展
- KPI 达成情况、专注时长
- 收件箱里待整理的东西
- 给模型的操作建议（能调用哪些工具、字段含义）

### 2.2 接口

```
GET /api/v1/context/pack?range=week&format=markdown
GET /api/v1/context/pack?range=today&format=json
```

`range`: `today | week | month | quarter`

### 2.3 JSON 结构

```json
{
  "generatedAt": 1764...,
  "range": "week",
  "period": { "start": 1764..., "end": 1764..., "label": "2026-11-23 周" },
  "profile": { "displayName": "", "timezone": "Asia/Shanghai", "quadrantScheme": "eisenhower" },
  "tasks": [ { "id": "...", "title": "...", "quadrant": 1, "status": "todo", "dueAt": 1764..., "goal": "高数不挂科" } ],
  "goals": [ { "id": "...", "title": "...", "kind": "recurring", "progress": 0.4 } ],
  "okr": [ { "objective": "...", "krs": [ { "title": "...", "current": 3, "target": 5 } ] } ],
  "kpis": [ { "name": "深度工作时长", "value": 620, "target": 900, "unit": "分钟" } ],
  "pomodoro": { "sessions": 12, "focusMinutes": 300 },
  "inbox": [ { "id": "...", "rawText": "明天下午3点 交高数作业" } ],
  "stats": { "doneThisWeek": 9, "overdue": 2, "q2Ratio": 0.42 },
  "briefing": "本周共 23 项任务，完成 9 项；2 项逾期；Q2（重要不紧急）占比 42%，偏低；深度工作 5 小时，未达 KPI 目标 15 小时。"
}
```

### 2.4 Markdown 形态（给聊天窗口粘贴）

```markdown
# Detter 周报 · 2026-11-23 ~ 2026-11-29

## 一句话总结

本周 23 项任务完成 9 项，逾期 2 项；深度工作 5h（目标 15h）。

## 四象限分布

- Q1 重要且紧急：4 项（2 项逾期）
- Q2 重要不紧急：10 项 ← 本周重心
  ...

## 待办清单

- [ ] 交高数作业（明天 15:00，@高数不挂科）  
      ...

## 目标进展

- 高数不挂科（周期）：40%
  ...

## 你可以这样帮我

1. 把收件箱里的 5 条整理到合适象限
2. 指出哪三件事最该今天做
3. 把「复习线代」拆成 3 个 45 分钟的子任务
```

---

## 3. MCP Server

### 3.1 传输

`POST /api/v1/mcp` —— JSON-RPC 2.0 over HTTP（Streamable HTTP，无 SSE 长连接；请求-响应足够）。

```
Authorization: Bearer dtk_...
Content-Type: application/json
```

支持方法：`initialize`、`tools/list`、`tools/call`、`ping`。

### 3.2 客户端配置示例

**Claude Desktop**（`claude_desktop_config.json`）：

```json
{
  "mcpServers": {
    "detter": {
      "type": "http",
      "url": "https://your-domain.com/api/v1/mcp",
      "headers": { "Authorization": "Bearer dtk_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy" }
    }
  }
}
```

**Cursor**（`.cursor/mcp.json`）同上结构。

### 3.3 工具清单

| 工具                          | 参数                                                                              | 说明                                           |
| ----------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------- |
| `list_tasks`                  | `from?` `to?` `status?` `quadrant?` `goalId?` `limit?`                            | 查任务                                         |
| `get_task`                    | `id`                                                                              | 单条详情                                       |
| `create_task`                 | `title` `quadrant?` `dueAt?` `startAt?` `goalId?` `tags?` `notes?` + 显示时间字段 | 建任务                                         |
| `update_task`                 | `id` + 任意字段（含显示时间字段）                                                 | 改任务                                         |
| `complete_task`               | `id`                                                                              | 标记完成                                       |
| `delete_task`                 | `id`                                                                              | 软删除                                         |
| `apply_day_visibility`        | `dryRun?`                                                                         | 把未完成日程点批量设为「当天显示」             |
| `list_goals`                  | `status?` `kind?`                                                                 | 查目标                                         |
| `create_goal`                 | `title` `kind?` `horizon?` `rrule?`                                               | 建目标                                         |
| `update_goal`                 | `id` + 字段                                                                       | 改目标                                         |
| `capture`                     | `text`                                                                            | 快速捕获（走同一套 NLP）                       |
| `list_inbox`                  | `status?`                                                                         | 收件箱                                         |
| `triage_inbox`                | `id` `patch`                                                                      | 把收件箱条目转成任务                           |
| `get_okr`                     | `period?` `periodStart?`                                                          | OKR + KR                                       |
| `set_key_result`              | `krId` `currentValue`                                                             | 更新 KR 进度                                   |
| `log_kpi`                     | `kpiId` `value` `date?`                                                           | KPI 打卡                                       |
| `get_kpi_summary`             | `from?` `to?`                                                                     | KPI 达成率                                     |
| `get_agenda`                  | `date?`                                                                           | 某天日程（默认今天）                           |
| `get_context_pack`            | `range?`                                                                          | 上下文包                                       |
| `search`                      | `q` `limit?`                                                                      | 全局搜索（任务/目标/收件箱/导图标题与节点）    |
| `list_courses`                | `includeArchived?`                                                                | 课程 + 权重合计 + 本周周次 / 是否缺作业        |
| `create_course`               | `name` `code?` `teacher?` `credits?` `semesterStart?` `weeklyHomework?` `goalId?` | 建课程                                         |
| `update_course`               | `courseId?`/`course?` + 任意字段                                                  | 改课程（可归档）                               |
| `add_assessment`              | `courseId?`/`course?` `title` `kind?` `weight?` `date?` `note?`                   | 加考核项，**自动建 Task**                      |
| `add_assignment`              | `courseId?`/`course?` `title` `weekNo?` `date?`                                   | 记一次每周作业，自动建 Task                    |
| `get_course_plan`             | `courseId?`/`course?`                                                             | 完整考核计划 + 占分构成 + 作业历史 + 缺记的周  |
| `set_semester_start`          | `date` `courseId?`                                                                | 设置学期第 1 周周一（全局或单门课）            |
| `list_mind_maps`              | `goalId?` `limit?`                                                                | 导图列表 + 节点数                              |
| `get_mind_map`                | `id` `includePositions?`                                                          | 导图与全部节点（先序、带层级）                 |
| `create_mind_map`             | `title` `goalId?` `rootText?`                                                     | 新建导图并自动建根节点                         |
| `update_mind_map`             | `id` `title?` `goalId?`                                                           | 改标题 / 关联目标                              |
| `delete_mind_map`             | `id`                                                                              | 删除导图与全部节点                             |
| `create_mind_node`            | `mapId` `parentId?` `text` + 任意节点字段                                         | 新建节点（根/子节点）                          |
| `update_mind_node`            | `id` + 任意节点字段                                                               | 改文字/备注/用时/颜色/收起/固定/移动/重挂/翻侧 |
| `delete_mind_node`            | `id`                                                                              | 删除节点及其子树                               |
| `convert_mind_node_to_task`   | `id`                                                                              | 导图节点转任务（Q2，沿用目标）                 |
| `generate_mind_map_from_goal` | `goalId`                                                                          | 从目标生成导图（根 + 最多 12 个任务）          |

**课程工具的宽松约定**（为了让「把 PPT 拍照发给 AI」这条路走得通）：

- 课程参数 `course` 传课程名即可，**不存在时自动建课**（`add_assignment` 会把新课程标记为「每周有作业」）；
- 日期参数接受 `2026-12-01`（按当天 23:59 处理）或 ISO 时间戳（带时区则按绝对时间）；
- 权重接受 `30` / `"30%"` / `"30分"`，负数与无法解析的值报参数错误，超过 100 夹到 100；
- 考核项与作业都会生成真实 Task（标题形如 `[英语] 大作业`），因此**日历、四象限与提醒立即可见**。

调用示例（Cursor / Claude Desktop 的工具调用等价于下面这段 curl）：

```bash
curl -sS http://127.0.0.1:8778/api/v1/mcp \
  -H "authorization: Bearer dtk_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"add_assessment","arguments":{
        "course":"英语","title":"大作业","kind":"project","weight":"30%","date":"2026-12-01"}}}'
```

返回（`content[0].text` 里是这份 JSON 的字符串）：

```json
{
  "course": { "id": "0199…", "name": "英语", "created": true },
  "assessment": {
    "id": "0199…", "courseId": "0199…", "title": "大作业", "kind": "project",
    "weight": 30, "dueAt": 1796140799999, "status": "planned", "taskId": "0199…"
  },
  "task": { "id": "0199…", "title": "[英语] 大作业", "dueAt": 1796140799999 },
  "weight": { "total": 30, "remaining": 70, "overflow": 0, "count": 1, "byKind": [ … ] }
}
```

**设计原则**：

- 工具名用动词开头，参数扁平，避免嵌套对象（模型更容易填对）。
- 时间参数一律**毫秒时间戳**，并在 `description` 里写清楚时区约定。
- 每个工具返回结构化 JSON，不返回大段 Markdown（让模型自己组织语言）。

### 3.4 工具描述示例

```json
{
  "name": "create_task",
  "description": "在 Detter 中创建一条任务。时间用毫秒时间戳（本地时区 Asia/Shanghai）。quadrant: 1=重要且紧急, 2=重要不紧急, 3=紧急不重要, 4=不重要不紧急。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "title": { "type": "string" },
      "quadrant": { "type": "integer", "minimum": 1, "maximum": 4 },
      "dueAt": { "type": "number", "description": "截止时间，毫秒时间戳" },
      "goalId": { "type": "string" },
      "tags": { "type": "array", "items": { "type": "string" } }
    },
    "required": ["title"]
  }
}
```

---

## 4. 典型用法

### 4.1 "帮我把收件箱整理一下"

```
用户：这是我的上下文包 <粘贴 Markdown>，把收件箱里的条目按四象限分好，
     每条给一个 1 行的理由，并把能关联到现有目标的标出来。
```

AI 输出建议 → 用户确认 → 用 `triage_inbox` 批量写入（或手动点几下）。

### 4.2 "每天早上给我一份今日计划"

定时脚本：`GET /context/pack?range=today&format=markdown` → 丢给模型 → 推送回微信/邮件。
（这一层不在本产品内，属于用户自己的自动化，接口已备好。）

### 4.3 "我这个月到底在忙什么"

`GET /context/pack?range=month` → 分析 Q2 占比、目标推进情况、KPI 偏离。

---

## 5. 安全约束

1. **AI 不是特权方**：与人类请求走同一套 zod 校验、scope 检查、审计。
2. **不做隐式授权**：AI 不能创建 API Key、不能改密码（那是 `admin` scope，不给 AI）。
3. **可撤销**：任何时刻吊销 key，立即失效。
4. **可追溯**：`audit_log` 记录 `apikey:<prefix>` 的每次写操作。
5. **不泄露内部结构**：MCP 错误信息只给人类可读的一句话，不回传堆栈/SQL。

---

## 6. 内置 AI 助手（右侧抽屉）

> 2026-12-16 实现。此前列在「未来」里的内置助手已经落地。

### 6.1 入口与交互

- 顶栏（桌面）/ 移动端标题栏的 ✦ 按钮打开右侧抽屉（420px；窄屏全宽），`Esc` 或点遮罩关闭。
- 顶部四个预设：**记为任务**（默认）、整理收件箱、今日安排（只读）、自由对话。
  选了预设后，用户只需要把通知文字粘进来，或 `Ctrl+V` 贴截图，直接发送即可，不用再解释意图。
- 消息区渲染用户文字/图片、助手文字、工具调用折叠条（参数与结果摘要）；支持重试、清空、按预设保存最近的对话（图片不落 localStorage）。
- 设置页「AI 对话」：provider（`deepseek` / `openai`）、API Key、可选 Base URL 与模型名；密钥读取时掩码为 `••••••••`，回传掩码不会覆盖真实值。

### 6.2 服务端链路（密钥不出服务器）

```
浏览器 ──(同源 Cookie + CSRF)──▶ POST /api/v1/ai/chat
                                      │
                                      ├─ 读 settings: ai.chat.*（含真实密钥，仅服务端内部）
                                      ├─ buildSystemPrompt(preset, now, timezone, listMcpTools())
                                      ├─ 调厂商 {baseUrl}/chat/completions（OpenAI 格式，60s 超时）
├─ 若返回 tool_calls → callMcpTool(...)（scope 检查 + 审计，最多 12 轮）
                                      └─ 返回 { message, toolCalls[], model }
```

- 端点：`GET /api/v1/ai/chat/config`（非敏感配置 + 预设元数据）、`POST /api/v1/ai/chat`（需 session 的 `write` scope；受 `protectedApi` 的 CSRF 校验保护）。
- **操作范围只在平台内部**：模型工具清单直接由 `listMcpTools()` 生成（当前 37 个工具，含思维导图与显示时间），执行一律经 `callMcpTool`；浏览器不直连模型厂商，密钥不进前端、不进响应、不进日志。
- **只读预设双重收紧**：「今日安排」既不向模型暴露写工具，又用 `scopes: ["read"]` 调 `callMcpTool`；即使模型硬调 `create_task` 也会被拒并作为工具错误回填。
- **系统提示词分节**（参考 DeepSeek Harness 的组装方式）：固定身份与边界 → 工具使用规则 → 决策规则 → 回复风格 → 当前预设指令 → 动态运行时上下文（当前时间、时区、星期）→ 工具清单。提示词只在服务端，`GET config` 只回预设 id/名称/描述。
- **图片**：用户消息可带 data URL 图片（最多 4 张、请求体 JSON ≤ 900KB；前端先用 canvas 压到长边 ≤1600px / JPEG 0.82 并按预算降档）。厂商报「不支持图片」时翻译成清晰提示；DeepSeek 官方 `deepseek-chat` 目前不支持图片。
- **错误语义**：未配 key → `code: not_configured` + `details.reason: "ai_not_configured"`（503）；厂商 401 → `ai_auth_failed`（密钥擦除）；429 → `rate_limited`；超时 → 504。响应与日志都不回显密钥。
- **审计**：浏览器会话触发的工具写操作以 `actor: "ai:web"` 记入 `audit_log`（如 `mcp.create_task`），与 API Key 调用（`ai:apikey`）可区分。
- **T-N**：经命令层/MCP 创建的任务由服务端分配 `seq`（见 `apps/api/src/commands/executor.ts`），AI 建完可用 `T-N` 向用户确认。
- **标签**：AI 传 `tags: ["#作业"]` 也会由 `TaskSchema` 统一清洗成 `作业`（见 `01-DATA-MODEL.md §3.3.3`）；`search` 工具同时按标题、备注与标签查找，`#标签` / `标签` 都能命中。

### 6.3 已知边界

- 真实 DeepSeek / OpenAI 接口未纳入自动化测试（测试用假 `fetch` 固定工具循环、错误映射与图片片段）；上线后需用真实 key 手测一次。
- 删除类操作目前是提示词规则 + 审计，不是服务端硬确认；`baseUrl` 由用户自填（自托管单用户场景视为可接受）。
- 非流式返回：工具循环最多 12 轮，单轮总时长受 60s 超时限制。

---

## 7. 未来（不在 v1）

- 语音捕获（Web Speech API → 同一套 NLP）。
- 自动周报生成（Cron + 模型摘要 → 推送）。
- AI 对话流式输出与危险操作确认协议。
