-- 把旧的默认提醒改成「自动分档」。
--
-- 背景：用户说「固定提前 12 小时感觉不太合适」，希望按「创建时间 → 截止时间」
-- 的跨度取三档（3 天 / 24 小时 / 2 小时）。
--
-- 旧数据里的默认值只有两种：
--   [0]   —— 到期那一刻提醒（task.create 的默认）
--   [720] —— 提前 12 小时（课程考核/作业的默认）
-- 它们都不是用户手选的偏移量（界面上没有入口），所以统一改成空数组 =
-- 让服务端按新规则自动分档。
--
-- [10] 这一类不动：那是「上课前 10 分钟」的事前提醒，是产品上有意的设定。
--
-- 幂等：已经是空数组的行不满足长度 = 1，第二次执行不会改到任何东西。

UPDATE tasks
SET payload = json_set(payload, '$.remindOffsets', json('[]'))
WHERE json_valid(payload)
  AND json_type(payload, '$.remindOffsets') = 'array'
  AND json_array_length(payload, '$.remindOffsets') = 1
  AND CAST(json_extract(payload, '$.remindOffsets[0]') AS INTEGER) IN (0, 720);
