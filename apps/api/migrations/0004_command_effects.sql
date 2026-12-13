-- 命令层副作用表（P1）。
--
-- 为什么单独一张表而不是直接写 reminders：
--   提醒渠道选择（webpush / wechat / inapp 的优先级与降级）属于调度器的业务规则，
--   命令执行器只负责「同一次事务里把副作用意图记下来」。物化 reminders 行仍由
--   services/reminders 的 tick 负责，避免两套渠道规则。
--
-- 一次命令 = 一个事务：实体写入 + changes + 这里的副作用行要么全成功，要么全回滚。

CREATE TABLE IF NOT EXISTS command_effects (
  id      TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  command TEXT NOT NULL,
  kind    TEXT NOT NULL,
  payload TEXT NOT NULL,
  at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_command_effects_at ON command_effects(user_id, at);
