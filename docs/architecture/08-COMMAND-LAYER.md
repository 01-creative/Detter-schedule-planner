# 08 · 命令层与统一工作项（架构改造方案）

> 背景：课程设计要求突出三件事——**AI 与人同构**、**平台化**、**功能联动**。
> 本方案不改框架（保留 React 19 + Hono + SQLite），只改架构。
> 状态：**P1 已实施**（命令层骨架 + 8 条命令 + 两侧执行器 + 等价性测试）。实施细节见文末 §7。

---

## 1. 改哪里

| 模块                                                | 动作                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| `packages/shared/src/commands/*`                    | **新增**：命令定义（schema + 纯函数 `plan()`）、命令注册表、错误码 |
| `packages/shared/src/commands/plan.ts`              | **新增**：`EntityOp` / `CommandPlan` / `Effect` 类型               |
| `apps/web/src/commands/executor.ts`                 | **新增**：浏览器执行器（Dexie 事务 + outbox）                      |
| `apps/api/src/commands/executor.ts`                 | **新增**：服务端执行器（SQLite 事务 + `changes`）                  |
| `apps/web/src/features/quadrant/task-actions.ts` 等 | **改**：从"直接 `saveEntity`"改为"调命令"                          |
| `apps/api/src/services/mcp.ts`                      | **改**：工具实现改为调同一批命令，删掉自带业务逻辑                 |
| `apps/api/src/repo/crud.ts`                         | **保留**：仅作为底层存储原语，不再承载业务语义                     |
| `apps/web/src/features/workitem/`                   | **新增**：统一工作项详情（目标/KR/坐标/日程/番茄一屏看完）         |
| `docs/architecture/09-WORK-ITEM.md`                 | **新增**：统一工作项模型说明                                       |

**不动的**：`apps/api/src/sync/*`（同步协议）、`apps/web/src/db/schema.ts`（本地库结构）、
`packages/shared/src/{entities,sync}.ts`（实体契约）。

---

## 2. 什么思路

### 2.1 问题：同一个用例有两套实现

| 路径                     | 谁在用 | 实现位置                                                  |
| ------------------------ | ------ | --------------------------------------------------------- |
| 前端写库 → outbox → 同步 | 人     | `apps/web/src/db/repo.ts` + 各 feature 的 `*-actions.ts`  |
| REST / MCP → 服务端写库  | AI     | `apps/api/src/repo/crud.ts` + `services/{mcp,courses}.ts` |

实例：「新增考核项时顺带建一条任务」在前端有 8 处引用、服务端有 16 处，规则天然会漂移。

### 2.2 解法：命令 = 一次业务动作的唯一描述

```ts
// packages/shared/src/commands/task.ts
export const taskCreate = defineCommand({
  name: "task.create",
  input: z.object({ title: z.string(), goalId: z.string().nullable(), quadrant: z.number() }),
  plan(input, ctx): CommandPlan {
    const id = ctx.newId();
    return {
      ops: [{ kind: "create", entity: "task", id, data: buildTask(input, ctx) }],
      effects: [{ kind: "reminder.schedule", taskId: id }],
    };
  },
});
```

- **`plan()` 是纯函数**：输入 + 上下文 → 要写的实体 + 副作用，不碰数据库、不碰 DOM。
- **执行器只有两个**（客户端 / 服务端），都只是"把 plan 落库"，不含业务判断。
- **UI 调命令**；**MCP 工具也只是命令的薄封装**（参数映射 + `ctx` 注入）。
- **接入说明不另写清单**：`defineCommand({ summary })` 的一句话说明 + zod schema 的参数，
  由 `describeCommands()` 生成 `/llms.txt` 与 `/.well-known/detter.json` 里的命令表。
- 等价性可以写成测试：同一命令、同一初始状态，两侧产出必须一致。

### 2.3 副作用怎么落地

`effects` 不直接执行，而是转成同一次事务里的 op：

| effect                | 客户端                    | 服务端            |
| --------------------- | ------------------------- | ----------------- |
| `reminder.schedule`   | 写 `reminders` 行（本地） | 写 `reminders` 行 |
| `task.deriveQuadrant` | 由坐标算，写进 task       | 同                |
| `notify`              | 入通知表                  | 同                |

保证「一条命令 = 一个事务 = 一组 changes」。

### 2.4 第一期命令清单（够证明架构，不贪多）

| 命令                                                                          | 为什么先做它                                                               |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `task.create` / `task.update` / `task.move` / `task.complete` / `task.delete` | 全站最高频，所有域都在用                                                   |
| `capture.add` / `inbox.triage`                                                | 人的入口与 AI 的入口都在这里汇合                                           |
| `inbox.merge` / `inbox.split` / `inbox.retext`                                | 收件箱的手工调整（合并 / 拆分 / 改原文），粘贴进来的清单被拆错时能就地修   |
| `course.addAssessment`                                                        | 现有两套实现最典型的一处（会自动建日程）                                   |
| `mindmap.move-nodes`                                                          | 拖动 / Shift 整棵子树 / 多选 / 整理 / 撤销整理，本质都是「一批节点换坐标」 |

`mindmap.move-nodes` 值得单独说明：一次 Shift 拖动可能动一整棵子树，一次「整理」动全图。
逐条写会产生几十个独立事务与几十条 outbox，中途失败就是半张图错位；做成一条批量命令后
「一条命令 = 一个事务」，撤销整理也只是把同一批 id 按快照写回旧坐标与固定状态。

其余命令按同一模板增量迁移，**不要求一次迁完**；未迁移的旧路径保持可用。

### 2.5 统一工作项（目标 3）

一条工作项 = 一份数据，五个视图：

```
Goal ──< KeyResult ──< Task ──< PomodoroSession
                        │
                        ├── 坐标（四象限）
                        ├── 树（思维导图）
                        ├── 时间（日历）
                        └── 汇总（KPI / 复盘）
```

- 新增 `/work/:id` 详情：属于哪个目标/KR、当前坐标与象限、排进哪个日程、番茄累计、历史变更。
- 四象限、思维导图、OKR 三个页面里的条目，点开都跳到这里（而不是各自的小面板）。
- 关联关系上收为**单一事实**：`task.goalId` / `task.krId`，其余视图只读。

---

## 3. 异常与边界

| 情形                                     | 处理                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| 命令校验失败                             | 抛 `CommandError`（带 `code` + 字段路径），执行器不写任何东西                 |
| 乐观并发冲突（`baseRev` 不符）           | 客户端走现有 outbox 重放；服务端返回 `conflict`，由同步机制解决，不做静默覆盖 |
| 离线执行                                 | 客户端照常落 Dexie + outbox；副作用（提醒）也写本地表，联网后随 changes 上行  |
| 命令被并发执行两次                       | 用 `opId` 幂等（沿用 `op_log` 的机制），第二次数值不变                        |
| 未迁移的旧代码路径                       | 允许并存；但新功能只能走命令，禁止再往 feature 里加 `saveEntity` 业务分支     |
| 命令需要读别的实体（如"考核项要读课程"） | `plan()` 接收只读快照 `ctx.snapshot`，由执行器预先加载，**不在 plan 里查库**  |

---

## 4. 需要人拍板

1. **迁移节奏**：先做 3 条命令（task/capture/course）验证架构，还是直接铺开全部域？（建议前者）
2. **工作项详情要不要取代现有的两个任务面板**（四象限的 `TaskDetailPanel` 与日历的 `EventDetailSheet`）？（建议取代，否则又是一处割裂）
3. **平台化里"工作区 + 角色"要不要做**？（课程设计是加分项，但会动鉴权模型；不做也不影响前两个目标）

---

## 5. 怎么验收

| 验收项           | 怎么证明                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| 命令层纯逻辑正确 | `packages/shared` 新增单测：每个命令的正常/边界/非法输入                                           |
| 两侧等价         | 新增等价性测试：同一命令分别跑客户端执行器与服务端执行器，比对实体结果（忽略 id/时间戳）与 changes |
| AI 与人同构      | 同一动作分别用 MCP 与 UI 触发，落库结果一致（脚本可复现）                                          |
| 无回归           | `pnpm -r typecheck` + `pnpm -r test` 全绿（用例数量只增不减）                                      |
| 功能联动         | 一条任务从捕获→分诊→四象限→日程→复盘全程可追溯，截图 + 测试                                        |
| 未迁移路径仍可用 | 手动走一遍旧入口（创建目标、模板铺开）不报错                                                       |

---

## 6. 分期

| 期  | 内容                                              | 交付判据                             |
| --- | ------------------------------------------------- | ------------------------------------ |
| P1  | 命令层骨架 + 3 条命令 + 两侧执行器 + 等价性测试   | 等价性测试通过，UI 与 MCP 都改走命令 |
| P2  | 统一工作项详情 + 三个视图点开同一处               | `/work/:id` 可用，旧面板下线         |
| P3  | 平台化补强（错误码统一、日志、备份恢复、CI 脚本） | 有可执行的运维脚本与文档             |

---

## 7. P1 实施记录

### 7.1 文件

| 路径                                           | 作用                                                                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `packages/shared/src/commands/plan.ts`         | `EntityOp` / `Effect` / `CommandPlan` / `CommandContext` / `CommandSnapshot` / `defineCommand()` / `CommandError` |
| `packages/shared/src/commands/task.ts`         | `task.create` / `task.update` / `task.move` / `task.complete` / `task.delete`                                     |
| `packages/shared/src/commands/capture.ts`      | `capture.add` / `inbox.triage` / `inbox.merge` / `inbox.split` / `inbox.retext`                                   |
| `packages/shared/src/commands/course.ts`       | `course.addAssessment`                                                                                            |
| `packages/shared/src/commands/index.ts`        | 注册表 `COMMANDS`、`getCommand()`、`commandReads()`                                                               |
| `apps/web/src/commands/executor.ts`            | 浏览器执行器：Dexie 事务（实体 + outbox + 副作用）                                                                |
| `apps/api/src/commands/executor.ts`            | 服务端执行器：SQLite 事务（实体 + changes + 副作用）                                                              |
| `apps/api/migrations/0004_command_effects.sql` | 服务端副作用表 `command_effects`                                                                                  |
| `apps/api/migrations/0005_task_color.sql`      | `tasks.color` 投影列（任务自带颜色，供右栏逐点改色）                                                              |

### 7.2 调用链

```
UI:  组件 → features/*-actions.ts → @/commands/executor.executeCommand(name, input)
        → COMMANDS[name].run(input, ctx)  （ctx.snapshot 由执行器预读）
        → plan.ops + plan.effects
        → Dexie 单事务：实体 put + outbox add + meta[commandEffect:*]
        → notifyLocalWrite() → 同步客户端推送

MCP: routes/mcp.ts → services/mcp.ts 工具（只做参数映射）
        → apps/api/src/commands/executor.executeCommand(...)
        → COMMANDS[name].run(input, ctx)
        → db.batch([实体语句, changes, command_effects])
```

### 7.3 副作用为什么不直接写 `reminders`

提醒的渠道选择（webpush / wechat / inapp 的优先级、降级、重试）属于 `services/reminders`
的业务规则。P1 命令执行器只把「这条任务应该在什么时间点提醒」记进同一次事务：

- 服务端 → `command_effects` 表；
- 客户端 → `meta` 表的 `commandEffect:*` 命名空间（不改本地库 schema）。

真正的 `reminders` 行仍由提醒 tick 从任务字段物化，避免两套渠道规则并存。
后续若要让命令直接排期，应把 `materializeUser` 的物化逻辑抽成可复用的纯函数再接入。

### 7.4 已迁移 / 未迁移

已迁移到命令：`task.*`（四象限、详情面板、目标栏、拖拽、撤销删除）、`inbox.triage`
（收件箱分诊、捕获面板「保存为 Q1」）、`capture.add`（捕获面板 / 分享入口）、
`inbox.merge` / `inbox.split` / `inbox.retext`（收件箱多选合并、按行 / 按编号拆分、
就地改原文；撤销仍由 UI 用操作前快照走 `restoreItem`）、
`course.addAssessment`（课程详情新增考核项）；MCP 的 `create_task` / `update_task` /
`complete_task` / `delete_task` / `capture` / `triage_inbox` / `add_assessment` 七个工具
（`inbox.merge` / `inbox.split` / `inbox.retext` 目前只有 UI 与命令层入口，MCP 的
`merge_inbox` / `split_inbox` / `retext_inbox` 工具尚未接）。

未迁移（旧路径保持可用）：目标 / OKR / KPI / 番茄钟 / 思维导图的全部写操作、
课程与作业的编辑/删除/一键生成日程、课表导入、日历的重复事件编辑、`restoreTask`
（撤销删除）、REST `/capture`（继续走 `captureToInbox` + `createEntity`）。
`apps/api/src/repo/crud.ts` 与 `services/courses.ts` 整体保留为存储/领域原语。

### 7.5 验收

- 单测：`packages/shared/src/commands/__tests__/commands.test.ts`（每条命令的正常/边界/非法输入）；
- 两侧等价：`apps/web/src/commands/__tests__/equivalence.test.ts`（同命令跑两个执行器，比对实体 + changes + 副作用）；
- 实跑：Playwright 在 UI 建考核项 + `curl` 调 MCP `add_assessment`，两侧落库字段一致（仅 `source` 与课程相关字段不同）。
