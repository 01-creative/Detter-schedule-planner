-- 任务的人类可读编号（T-1、T-2 …）。
--
-- 为什么不是哈希短码：用户说「跟 AI 说话时能指着它」，自增号是最容易说出口的；
-- 哈希短码会有 0.4% 撞码，而且说不清是哪一个。
--
-- 分配规则：每个用户一条独立序列，只增不减；删除不回收（避免「T-7 是哪个」
-- 在不同时间指向不同东西）。分配在服务端写入时做：REST 的 createEntity 与
-- 同步推送的 applyUpsert 都会在 seq 缺失时补一个。
--
-- 回填按创建时间排序，保证旧数据也有号、且与用户心里的先后一致。

ALTER TABLE tasks ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;

WITH ordered AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY user_id
      ORDER BY CAST(COALESCE(json_extract(payload, '$.createdAt'), 0) AS INTEGER), id
    ) AS n
  FROM tasks
)
UPDATE tasks
SET seq = (SELECT n FROM ordered WHERE ordered.id = tasks.id),
    payload = json_set(payload, '$.seq', (SELECT n FROM ordered WHERE ordered.id = tasks.id))
WHERE EXISTS (SELECT 1 FROM ordered WHERE ordered.id = tasks.id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_user_seq ON tasks (user_id, seq) WHERE seq > 0;
