-- 任务自带颜色（P1「每个点一张卡」）。
--
-- 为什么需要它：
--   平面上每个点都要能单独上色，而右键新建的点通常没有目标；
--   颜色优先级 = task.color → goal.color → 默认灰，没有这一列前两者无法区分。
--
-- 列语义与 payload 一致：payload JSON 仍是唯一事实，这一列只是投影（可为 NULL）。
-- 迁移只加列、不改旧行：旧任务的 color 为 NULL，行为等价于「跟随目标」。

ALTER TABLE tasks ADD COLUMN color TEXT;
