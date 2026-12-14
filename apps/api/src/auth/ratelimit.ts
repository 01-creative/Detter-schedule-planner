import type { Db } from "../db/types";
import { uuidv7 } from "../lib/ids";

/**
 * 登录失败限流：同 IP 15 分钟内失败 ≥ 10 次 → 429。
 *
 * 为什么存库而不是内存：Worker 实例随时会被回收，内存计数在公网上等于没有。
 * 单用户场景下 login_attempts 的行数可以忽略，顺手在登录时清理 24h 之前的记录。
 */
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 10;
const RETENTION_MS = 24 * 60 * 60 * 1000;

export async function countRecentFailures(db: Db, ip: string, now: number): Promise<number> {
  const row = await db.first<{ failures: number }>(
    "SELECT COUNT(*) AS failures FROM login_attempts WHERE ip = ? AND success = 0 AND at >= ?",
    [ip, now - LOGIN_WINDOW_MS],
  );
  return Number(row?.failures ?? 0);
}

export async function recordLoginAttempt(db: Db, ip: string, now: number, success: boolean): Promise<void> {
  await db.run("INSERT INTO login_attempts (id, ip, at, success) VALUES (?, ?, ?, ?)", [
    uuidv7(now),
    ip,
    now,
    success ? 1 : 0,
  ]);
}

export async function pruneLoginAttempts(db: Db, now: number): Promise<void> {
  await db.run("DELETE FROM login_attempts WHERE at < ?", [now - RETENTION_MS]);
}

/* -------------------------------------------------------------------------- */
/*                        AI 接入链接（/ai?k=...）限流                          */
/* -------------------------------------------------------------------------- */

/**
 * 按 IP + 分钟窗口限流。
 *
 * 为什么和登录失败一样落库：内存计数在 Workers（每次请求新建实例）和 Node 重启后都不可靠。
 * 这里只记 ip / window_start / hits，不记密钥、不记请求内容。
 */
export const AI_ACCESS_WINDOW_MS = 60_000;
export const AI_ACCESS_MAX_PER_MINUTE = 30;
const AI_ACCESS_RETENTION_MS = 60 * 60 * 1000;

export interface AiAccessGate {
  allowed: boolean;
  remaining: number;
  /** 被限流时还要等多少秒（已向上取整） */
  retryAfterSec: number;
}

export async function checkAiAccessRateLimit(
  db: Db,
  ip: string,
  now: number,
): Promise<AiAccessGate> {
  const windowStart = Math.floor(now / AI_ACCESS_WINDOW_MS) * AI_ACCESS_WINDOW_MS;
  const row = await db.first<{ hits: number }>(
    "SELECT hits FROM ai_access_hits WHERE ip = ? AND window_start = ?",
    [ip, windowStart],
  );
  const hits = Number(row?.hits ?? 0);

  if (hits >= AI_ACCESS_MAX_PER_MINUTE) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil((windowStart + AI_ACCESS_WINDOW_MS - now) / 1000)),
    };
  }

  await db.run(
    `INSERT INTO ai_access_hits (ip, window_start, hits) VALUES (?, ?, 1)
     ON CONFLICT(ip, window_start) DO UPDATE SET hits = hits + 1`,
    [ip, windowStart],
  );

  // 每次开新窗口时顺手清理一小时前的计数，表不会无限增长
  if (hits === 0) {
    await db.run("DELETE FROM ai_access_hits WHERE window_start < ?", [now - AI_ACCESS_RETENTION_MS]);
  }

  return {
    allowed: true,
    remaining: AI_ACCESS_MAX_PER_MINUTE - hits - 1,
    retryAfterSec: 0,
  };
}
