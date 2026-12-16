/**
 * datetime-local 输入框与时间戳的互转（本地时区）。
 *
 * TaskDetailPanel 的时间字段与「设置中止点」对话框共用同一套换算，
 * 避免一边向上取整、一边向下取整导致默认时间差一分钟。
 */

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 时间戳 → datetime-local 的本地字符串；null → 空串。 */
export function toDatetimeLocalValue(ts: number | null): string {
  if (ts === null || !Number.isFinite(ts)) return "";
  const date = new Date(ts);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** datetime-local 的字符串 → 本地时间戳；空串 / 非法值 → null。 */
export function fromDatetimeLocalValue(value: string): number | null {
  if (!value) return null;
  const ts = new Date(value).getTime();
  return Number.isFinite(ts) ? ts : null;
}
