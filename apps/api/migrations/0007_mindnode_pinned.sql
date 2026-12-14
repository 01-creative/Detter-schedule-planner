-- 导图节点：显式的「位置已固定」标记。
--
-- 为什么需要它：
--   旧规则用「x/y 是否非 0」推断节点有没有被手动拖过，固定在原点 (0,0) 的节点
--   会被误判成「没拖过」，下一次布局就把它拉走。用户这次要求拖动语义与
--   「有没有被单独拖过」彻底脱钩，先把「固定在哪儿」和「有没有固定」拆开。
--
-- 旧数据回填：x/y 非 0 的一律视为 pinned=true（用户原话：「旧数据里 x/y 非 0 的视为 true」）。
--   判断依据是 payload，改也是改 payload —— payload JSON 是唯一事实源，
--   pinned 列只是索引骨架（见 apps/api/src/db/projections.ts）。
--
-- 幂等性：ALTER TABLE 不幂等，由 _migrations 表保证只执行一次；
--   UPDATE 本身幂等（已经 pinned=true 的行不满足 WHERE）。

ALTER TABLE mind_nodes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;

UPDATE mind_nodes
SET pinned = 1,
    payload = json_set(payload, '$.pinned', json('true'))
WHERE COALESCE(json_extract(payload, '$.pinned'), 0) = 0
  AND (
    COALESCE(json_extract(payload, '$.x'), 0) <> 0
    OR COALESCE(json_extract(payload, '$.y'), 0) <> 0
  );
