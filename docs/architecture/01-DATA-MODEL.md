# 数据模型

> 唯一事实来源是 `packages/shared/src/entities.ts` 的 zod schema 与 `apps/api/migrations/0001_init.sql`。
> 本文解释「为什么这样设计」，字段级细节以代码为准。

---

## 1. 通用字段

所有可同步实体都有：

| 字段        | 类型           | 说明                               |
| ----------- | -------------- | ---------------------------------- |
| `id`        | string         | UUIDv7，**客户端生成**，离线也能建 |
| `createdAt` | number         | 毫秒时间戳                         |
| `updatedAt` | number         | 毫秒；冲突比较的主依据             |
| `deletedAt` | number \| null | 软删除标记（墓碑）                 |
| `rev`       | number         | 服务端递增版本，乐观并发           |
| `deviceId`  | string         | 最后写入的设备                     |

**为什么用 UUIDv7**：时间有序、可离线生成、SQLite 索引友好。

---

## 2. 实体关系

```
Goal（目标）
  ├─◄ Task.goalId        1:N
  └─◄ KeyResult.linkedGoalIds（多对多，JSON 数组）

Okr（周期目标）
  └─◄ KeyResult.okrId    1:N（KR 嵌入 OKR 展示，但独立表存储）
        └─◄ Task.krId

Kpi（指标定义）
  └─◄ KpiEntry.kpiId     1:N（按天一条，唯一键 kpiId+date）

Task
  ├─◄ PomodoroSession.taskId   1:N
  └─◄ MindNode.refId（kind=task）

MindMap
  └─◄ MindNode.mapId     1:N（树：parentId 自引用）

InboxItem
  └─► Task.id（分诊后回填 taskId）

Course（课程）
  ├─◄ Assessment.courseId   1:N（考核构成，带权重）
  ├─◄ Assignment.courseId   1:N（每周作业，按 weekNo）
  ├─► Goal.id（可选，goalId：自动生成的 Task 继承它）
  ├─► Task.id（每个上课时段一条带 rrule 的 event Task，靠 tags 里的 `course:<id>` 关联）
  └─ Assessment.taskId / Assignment.taskId → Task.id（提醒 / 日历 / 四象限只认 Task）

Setting
  └─ courses.semesterStart / courses.periodTimes / courses.homeworkReminder
```

没有外键约束。理由：同步场景下删除是墓碑，外键会阻碍乱序应用；一致性由应用层维护。

**课程 → 日程的唯一约定**：课程是「计划」，Task 是「日程」。

- 上课时段：导入时为每个时段（按周次拆段）建一条带 `rrule` 的 `kind=event` Task，幂等键是标签 `course:<id>` + `slot:<星期-节次-起始周>`；
- 考核项 / 每周作业：每条记录对应一条真实 Task（`taskId` 回指），标题带 `[课程名]` 前缀，`goalId` 继承课程的 `goalId`。
  因为提醒调度扫的是 `tasks` 表、日历与四象限也只读 Task，没有 Task 的记录只是「计划」，不会出现在日程里。

---

## 3. 关键设计决策

### 3.1 Task 与 Event 合一

`kind: "task" | "event"`：

- `task` 有完成态，进四象限；
- `event` 是时间块（上课、会议），到点即过，不要求打卡。

好处：日历和四象限读同一张表，拖拽不用跨模型转换；重复规则只实现一次。

### 3.2 象限是「派生字段」

- `posX / posY` 是事实来源（见 3.3），`quadrant` 保存时由坐标推导；
- `quadrant` 仍写库，因为筛选、统计、接口都用它；
- `importance / urgency`（1..5）与 `manualQuadrant` 是旧入口/同步协议的兼容字段，平面不再用它们推导象限。

旧版按刻度推导的规则仍保留在 `packages/shared/src/quadrant.ts`，供日历、捕获等未改入口使用。

### 3.3 坐标 `posX/posY`：全平面归一化坐标

首页是一张连续的坐标系平面，不是四个容器：

- `posX` = 紧急度，`0` 最左（不紧急）、`1` 最右（紧急）；
- `posY` = 纵向屏幕位置，`0` 最上、`1` 最下；`importance = 1 - posY`；
- `(0.5, 0.5)` 是两条轴的原点；象限由符号自动推导：
  `posX ≥ 0.5 && 1 - posY ≥ 0.5` → Q1，其余同理。

`quadrant` 是派生字段（筛选 / 统计 / 接口仍读它），写入时由坐标推导，不单独接受用户输入。
新任务不传坐标时默认 `(0.44, 0.44)`（Q2 近中心），画板创建时还会按螺旋避让已有点。

旧数据（象限 + 格内相对坐标）通过 `settings["quadrant.coordVersion"] = "plane-v1"` 一次性迁移：

```
x = (q1|q3) ? 0.5 + posX*0.5 : posX*0.5
y = (q1|q2) ? posY*0.5     : 0.5 + posY*0.5
```

迁移会把换算后重合的点错开（仍在原象限内），标记写库后不再执行。

### 3.3.1 运动矢量 `velocity*`（2026-12-16）

让一个点随时间在平面上自然移动（例如越来越重要）：

```
velocityX / velocityY   平面坐标 / 小时（x 向右更紧急，y 向下更不重要；±10 封顶）
velocityAt              锚点时刻 ms；posX/posY 表示这一刻的位置
velocityStopAt          中止时刻 ms | null；到点后停在计算出的终点
```

- 位置是时间函数：`pos(t) = posX/posY + v * (min(t, stopAt) - velocityAt)`，再夹到 0..1；
  统一由 `packages/shared/src/motion.ts` 的 `effectivePosition(task, now)` 计算（纯函数、有单测）。
- 库里只存锚点与速度，不逐秒写库；拖动运动点、改坐标、移动到其它象限时用 `reanchorAfterDrag` 重设锚点，速度保留。
- 拖拽尺度（2026-12-16 重做，`speedFromDragPx` / `dragScaleOf`）：按「穿过一个平面需要多久」定义锚点——**2px≈180 天、50px≈7 天、120px≈12 小时、240px≈30 分钟（封顶，最快 2/h）**。0–50px 为指数段（速度随距离指数增长）、50–120px 为线性段、120–240px 为对数段、≥240px 封顶且视觉矢量长度也按 240px 封顶；两两在锚点处连续、全程单调。拖拽生效阈值为 2px（不足视为 Ctrl+点击，取消）。
- 时间节点由 `motionMilestones` 按速度从整数档位里挑步长（如 20/40/60 分钟或 12/24/36 小时）。
- 只增字段、不改投影：老任务缺这些字段时按默认值（0 / null）解析，无需 SQL 迁移。

### 3.3.2 任务编号 `seq`（T-N）

- `tasks.seq` 每个用户独立递增，只增不减；唯一索引 `(user_id, seq) WHERE seq > 0`。
- 服务端统一分配：REST 新建（`repo/crud.ts`）、同步新建（`sync/engine.ts`）、**命令层新建**（`commands/executor.ts`，覆盖 MCP `create_task`、`triage_inbox`、`add_assignment` 等）三条路径。
- 客户端新建时 `seq = 0`，同步回包后补上；界面在 `seq > 0` 时显示 `T-N`。

### 3.3.3 标签规范化、手动隐藏与显示时间

- **标签 `tags`**：统一清洗规则在 `packages/shared/src/tags.ts` 的 `normalizeTagList`——去首尾空白、去前导 `#`、丢空标签、去重保序（保留 `C#` 这类内部 `#`）。`TaskSchema.tags` 在解析时做兜底，因此 UI（TagField / 捕获）、MCP、REST、同步任何入口写进来的 `#作业` 都落成 `作业`；TagField 的课程联想也会先剥掉前导 `#`，`#数学` 能正常匹配课程。MCP `search` 同时匹配标题、备注与标签（`#标签` / `标签` 均可）。
- **`planeHidden`（boolean，默认 false）**：已完成任务手动提前从四象限隐藏。
  - 已完成任务的平面可见条件：未手动隐藏且完成未满 24h；即 `done && (planeHidden || finishedAt + 24h <= now)` 时隐藏。
  - 右栏与详情不受影响，可在工作栏卡片或平面右键菜单「重新显示在平面」；超过 24h 的自动隐藏不可通过该开关恢复。
  - 任务由 done 改回其它状态时，`task.update` 自动把 `planeHidden` 清为 false（避免下次完成又凭空消失）。
- **显示时间（`planeShowFrom` / `planeShowRule` / `planeHideAt` / `planeHideRule`）**：
  - `planeShowFrom` / `planeHideAt` 是绝对毫秒时间戳，`null` 表示该侧不限制；早于显示起点或到达隐藏起点时点从平面隐藏（右栏与详情仍保留）。
  - `planeShowRule` / `planeHideRule` 是相对规则 `{ anchor, offsetDays }`：`anchor` 为 `start` / `due` / `created` / `completed` / `occurrence`；`offsetDays` 为相对锚点当天的整数天数（负=提前，正=延后）。
  - 显示规则按锚点当天 00:00 起算；隐藏规则按锚点当天结束（次日 00:00）起算。
  - `occurrence` 表示日程当天：普通任务取 `startAt ?? dueAt ?? createdAt`，重复任务按 `rrule` 每次发生分别计算，默认形成「当天 00:00 显示、当天结束后隐藏」的窗口。
  - 绝对时间与相对规则同时存在时：显示取较晚者、隐藏取较早者（两个条件都满足才显示）。
  - 未配置显示时间的任务保持旧行为：未完成永远显示（不受 `planeHidden` 影响），已完成按 24h/手动规则隐藏。`task.create` / `task.update` / MCP `create_task` / `update_task` 都支持这些字段。

### 3.4 重复任务：一个系列 + 若干实例

- 系列父任务：`rrule` 有值，`recurrenceId = null`；
- 实例：渲染时**不落库**，由 `rrule` 在给定区间展开（虚拟实例）；
- 只有「例外」（改期、跳过、单独完成）才落库：`recurrenceId` 指向父任务，`occurrenceKey` 记录原始开始时间戳。

这样避免无限膨胀，也能正确处理"这一次改到明天"。

### 3.5 OKR 与 KPI 的边界

|      | OKR                         | KPI                          |
| ---- | --------------------------- | ---------------------------- |
| 目的 | 牵引方向（有野心）          | 监控健康度（可持续）         |
| 周期 | 周/月/季/年                 | 天/周/月                     |
| 进度 | KR 从 start→target 的百分比 | 达标次数 / 目标次数          |
| 关联 | 挂 Goal 与 Task             | 可从番茄钟、任务完成自动聚合 |

一个常见组合：OKR「Q4 提升英语」→ KR「每周 5 次听力」；KPI「每周专注时长 ≥ 10h」由番茄钟自动汇总。

### 3.6 任务颜色 `color`（P1「每个点一张卡」）

`Task.color: string | null`，默认 `null`。迁移：`apps/api/migrations/0005_task_color.sql`（`tasks.color TEXT`）。

取色优先级只有一条，写在 `apps/web/src/lib/task-color.ts`：

```
task.color  →  goal.color  →  #94a3b8（默认灰）
```

为什么颜色必须挂在 Task 上而不是只靠 Goal：右键新建的点通常没有目标，
但它同样要能从右侧卡片上改颜色；如果颜色只存在于 Goal，
「没有目标的点」就永远只能是灰的，也就退回了「没有交互价值」的老问题。

### 3.7 导图节点位置：软偏移 + 硬固定

`MindNode` 的位置字段：

```
offsetX / offsetY   软偏移：相对自动布局基准（baseX/baseY）的位移；拖动只改它
locked              硬固定：用 x/y 绝对坐标，自动布局不再移动；只有用户显式切换才置 true
pinned              旧版「拖过 = 固定」标记，仅用于迁移旧数据
```

布局规则：`locked` 或迁移前的 `pinned` 用 `x/y`；其余节点用「结构基准 + 软偏移」。
新建节点默认 `locked=false`、`offsetX=offsetY=0`，父节点自动居中于兄弟分支；
新建后由 `alignChildrenToParent` 把同一父节点下的兄弟分支对齐到父节点当前偏移。
拖动跨过父节点中轴时翻转该节点（及未显式覆盖的后代）的 `side`。

迁移：`apps/api/migrations/0007_mindnode_pinned.sql` 保留旧的 `pinned` 列与回填；
客户端 `pinned-migration.ts`（settings 键 `mindmap.pinVersion = "pinned-v2"`）把所有旧
`pinned=true` 节点按当前绝对位置换算成 `offsetX/offsetY` 并清掉 `pinned`，
之后它们重新参与自动布局。硬固定节点（`locked=true`）不受迁移影响。

节点还带 `notes`（备注）和 `estimateMin`（计划用时，分钟，可选；与 Task 同单位）。

### 3.8 设置项

`settings` 是 `key/value` 表，`value` 为任意 JSON。约定键：

```
appearance.theme         "light" | "dark" | "system"
appearance.accent        "#6355F6"
capture.defaultQuadrant  2
focus.pomodoro           {focusMin, shortBreakMin, longBreakMin, longBreakEvery}
notify.channels          ["webpush"]
ai.enabled               boolean
ai.mcpEnabled            boolean
ai.chat.provider         "deepseek" | "openai"   应用内 AI 助手（默认 deepseek）
ai.chat.apiKey           服务端密钥（SECRET_SETTING_KEYS，GET 只回掩码；回传掩码不覆盖）
ai.chat.baseUrl          可选自定义 Base URL（OpenAI 兼容）
ai.chat.model            可选模型名（默认 deepseek-chat / gpt-4o-mini）
mindmap.snapToGrid       boolean   导图「对齐格点」开关（默认 false，关掉不改任何位置）
mindmap.pinVersion       "pinned-v2"  本地位置模型迁移的一次性标记
```

课程相关（`packages/shared/src/courses.ts` 里的 `COURSE_SETTING_KEYS`）：

```
courses.semesterStart     "2026-09-07"    学期第 1 周周一；课程自己的 semesterStart 优先
courses.periodTimes       [{start:"08:00",end:"08:45"}, …]  11 节作息（默认值）
courses.homeworkReminder  {enabled:true, weekday:7, time:"20:00"}  每周作业遗漏提醒的时刻
```

---

## 4. 投影列（DB 里的冗余字段）

为了让 SQL 能过滤，部分实体在表里冗余了少量列，写入时从 payload 派生：

| 表                  | 投影列                                                                 |
| ------------------- | ---------------------------------------------------------------------- |
| `tasks`             | status, quadrant, kind, goal_id, start_at, due_at, completed_at, color |
| `goals`             | status, kind, sort_index                                               |
| `inbox_items`       | status, captured_at                                                    |
| `okrs`              | period, period_start, status                                           |
| `key_results`       | okr_id                                                                 |
| `kpis`              | sort_index                                                             |
| `kpi_entries`       | kpi_id, date                                                           |
| `pomodoro_sessions` | task_id, started_at                                                    |
| `mind_nodes`        | map_id, parent_id, pinned                                              |
| `courses`           | archived, goal_id                                                      |
| `assessments`       | course_id, status, kind, due_at                                        |
| `assignments`       | course_id, week_no, status, due_at                                     |
| `settings`          | key（唯一索引 user_id+key）                                            |

**payload 才是权威**：读取时以 payload 为准，投影列只用于 `where/order by`。
派生函数集中在 `apps/api/src/db/projections.ts`，**任何新增实体都必须同时更新它**。

---

## 5. 索引与容量

单人 5 年数据量估算：

- 任务 ~ 20/天 × 1800 天 = 36000 行
- 番茄钟 ~ 6/天 = 10800 行
- KPI 条目 ~ 5 指标 × 1800 = 9000 行

D1 免费额度 5GB / 500 万行读/天，**完全够**。SQLite 在这个量级下所有查询都在毫秒级。

必须存在的索引（已在迁移里）：

```
tasks(user_id, deleted_at, status)
tasks(user_id, start_at)
tasks(user_id, due_at)
tasks(user_id, goal_id)
changes(user_id, seq)
kpi_entries(user_id, kpi_id, date)
```

---

## 6. 数据导出格式

`GET /api/v1/export/json`：

```json
{
  "format": "detter-export-v1",
  "exportedAt": 1764...,
  "user": { "displayName": "..." },
  "entities": { "task": [ ... ], "goal": [ ... ], ... }
}
```

`GET /api/v1/export/markdown?range=week`：给 AI 阅读的周报（见 06-AI-INTEGRATION）。

`GET /api/v1/export/ics`：日历订阅，只导出 `kind=event` 与有 `startAt` 的 task。
