#!/usr/bin/env node
/**
 * 一次性修复历史「已过 X」通知标题（2026-12-16）。
 *
 * 旧逻辑按 (now - 提醒计划时刻) 写标题：一条提前 3 天的提醒只要晚发 51 秒，
 * 标题就成了「已过 1 分钟」，但截止时间其实还在三天后。生成逻辑已在
 * apps/api/src/services/reminders/schedule.ts 修复；本脚本把已经落库的
 * 「已过 …」历史通知按「相对截止/开始」重算标题（正文与已读状态不动）。
 *
 * 用法：
 *   node scripts/backfill-notification-lead.mjs [dbPath] [--dry-run]
 *   DETTER_DB=./data/detter.sqlite node scripts/backfill-notification-lead.mjs
 *
 * 只更新标题以「已过」开头的通知，且只改标题；可重复运行（幂等）。
 */
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dbPath =
  args.find((arg) => !arg.startsWith("--")) ?? process.env.DETTER_DB ?? "data/detter.sqlite";

const db = new DatabaseSync(dbPath);

function formatLeadDuration(minutes) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m}分钟`;
  if (m < 24 * 60) {
    const hours = Math.floor(m / 60);
    const rest = m % 60;
    return rest === 0 ? `${hours}小时` : `${hours}小时${rest}分`;
  }
  const days = Math.floor(m / (24 * 60));
  const restHours = Math.round((m - days * 24 * 60) / 60);
  if (restHours === 0) return `${days}天`;
  if (restHours === 24) return `${days + 1}天`;
  return `${days}天${restHours}小时`;
}

function leadAt({ base, fireAt, createdAt, isDue }) {
  const remainingMin = Math.round((base - createdAt) / 60_000);
  if (remainingMin <= -1) return `已过 ${formatLeadDuration(-remainingMin)}`;
  if (remainingMin === 0) return isDue ? "现在到期" : "现在开始";
  const lateMin = Math.max(0, Math.round((createdAt - fireAt) / 60_000));
  const offsetMin = Math.max(0, Math.round((base - fireAt) / 60_000));
  return `还有 ${formatLeadDuration(lateMin <= 2 ? offsetMin : remainingMin)}`;
}

const rows = db
  .prepare(
    "SELECT id, reminder_id, task_id, title, created_at FROM notifications WHERE title LIKE '已过%' ORDER BY created_at ASC",
  )
  .all();
const lookupReminder = db.prepare("SELECT fire_at FROM reminders WHERE id = ?");
const lookupTask = db.prepare("SELECT payload FROM tasks WHERE id = ?");
const updateTitle = db.prepare("UPDATE notifications SET title = ? WHERE id = ?");

let changed = 0;
let skipped = 0;
for (const row of rows) {
  const separator = row.title.indexOf("：");
  if (separator < 0) {
    skipped += 1;
    continue;
  }
  const suffix = row.title.slice(separator + 1);
  const reminder = row.reminder_id ? lookupReminder.get(row.reminder_id) : null;
  const task = row.task_id ? lookupTask.get(row.task_id) : null;
  if (!reminder || !task) {
    skipped += 1;
    continue;
  }
  let payload;
  try {
    payload = JSON.parse(task.payload);
  } catch {
    skipped += 1;
    continue;
  }
  const startAt = typeof payload.startAt === "number" ? payload.startAt : null;
  const base = startAt ?? (typeof payload.dueAt === "number" ? payload.dueAt : null);
  if (base === null) {
    skipped += 1;
    continue;
  }
  const fireAt = Number(reminder.fire_at);
  const createdAt = Number(row.created_at);
  const nextTitle = `${leadAt({ base, fireAt, createdAt, isDue: startAt === null })}：${suffix}`;
  if (nextTitle !== row.title) {
    console.log(
      `${dryRun ? "[dry-run] " : ""}${String(row.id).slice(0, 8)}: ${row.title} → ${nextTitle}`,
    );
    if (!dryRun) updateTitle.run(nextTitle, row.id);
    changed += 1;
  }
}

console.log(
  `scanned=${rows.length} changed=${changed} skipped=${skipped}${dryRun ? " (dry-run, 未写库)" : ""}`,
);
db.close();
