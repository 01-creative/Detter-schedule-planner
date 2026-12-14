-- AI 接入链接（/ai?k=...）的限流计数。
--
-- 为什么不放内存：Workers 每次请求都会新建 app 实例，内存计数等于没有；
-- Node 进程重启也会清零。按 IP + 分钟窗口落库，Node 与 Workers 行为一致。
-- 只存 IP 与计数，不存密钥、不存请求内容。

CREATE TABLE IF NOT EXISTS ai_access_hits (
  ip           TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hits         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, window_start)
);

CREATE INDEX IF NOT EXISTS idx_ai_access_hits_window ON ai_access_hits(window_start);
