import type { HTMLAttributes } from "react";
import { X } from "lucide-react";
import { cn } from "../lib/cn";
import { Input } from "./Input";
import { TimeField } from "./TimeField";

/**
 * 日期 + 时刻组合控件：原生 `<input type="date">` 保留桌面日历弹层，
 * 时刻交给 `TimeField`（点选小时/分钟，不依赖滚轮）。
 *
 * 值的格式与原生 `<input type="datetime-local">` 完全一致：
 *   "YYYY-MM-DDTHH:mm"（本地时间）或 ""（未选）。
 * 这样现有 `toDatetimeLocalValue` / `fromDatetimeLocalValue` 与业务逻辑不用动。
 *
 * 空值/默认值约定：
 * - 只改日期或只改时刻时，另一部分缺省补齐（时刻缺省取 `defaultTime`，日期缺省取今天），
 *   避免出现「界面显示了一半、值却是空串」的中间态；
 * - 清除按钮一次清空日期与时刻，输出 ""。
 */

export type DateTimeFieldSize = "sm" | "md";

export interface DateTimeFieldProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "onChange" | "defaultValue" | "children"
> {
  /** "YYYY-MM-DDTHH:mm"（本地时间）或 "" */
  value: string;
  onChange: (value: string) => void;
  /** 可读名称（如「开始时间」）：作为组名，内部为「{label} · 日期 / 小时 / 分钟」 */
  label?: string;
  /** 只选日期时自动补上的时刻，默认 "09:00" */
  defaultTime?: string;
  disabled?: boolean;
  /** 值非空时显示清除按钮，默认 true */
  clearable?: boolean;
  /** md = h-9（默认），sm = h-8（紧凑场景） */
  size?: DateTimeFieldSize;
}

const DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{1,2}):(\d{2})$/;
const TIME_RE = /^(\d{1,2}):(\d{1,2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function normalizeTime(value: string, fallback: string): string {
  const match = TIME_RE.exec(value.trim());
  if (!match) return fallback;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return fallback;
  return `${pad2(hour)}:${pad2(minute)}`;
}

function localDateKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** "YYYY-MM-DDTHH:mm" → 日期/时刻两部分；空串或非法值都按未选处理 */
export function splitDateTimeValue(value: string): { date: string; time: string } {
  const match = DATE_TIME_RE.exec(value.trim());
  if (!match) return { date: "", time: "" };
  const time = normalizeTime(`${match[2]}:${match[3]}`, "");
  if (!time) return { date: "", time: "" };
  return { date: match[1] as string, time };
}

/** 日期 + 时刻拼回 "YYYY-MM-DDTHH:mm"；任一半为空 → "" */
export function joinDateTimeValue(date: string, time: string): string {
  if (!date || !time) return "";
  return `${date}T${time}`;
}

export function DateTimeField({
  value,
  onChange,
  label,
  defaultTime = "09:00",
  disabled = false,
  clearable = true,
  size = "md",
  className,
  ...rest
}: DateTimeFieldProps) {
  const { date, time } = splitDateTimeValue(value);
  const fallbackTime = normalizeTime(defaultTime, "09:00");
  const displayTime = time || fallbackTime;
  const name = label?.trim() ?? "";

  const changeDate = (nextDate: string) => {
    if (!nextDate) {
      onChange("");
      return;
    }
    onChange(joinDateTimeValue(nextDate, displayTime));
  };

  const changeTime = (nextTime: string) => {
    if (!nextTime) {
      onChange("");
      return;
    }
    // 只改时刻、日期还空着时，以今天为日期，避免控件显示了一个「半截值」
    onChange(joinDateTimeValue(date || localDateKey(), nextTime));
  };

  const dateLabel = name ? `${name} · 日期` : "日期";
  const clearLabel = name ? `${name} · 清除` : "清除";

  return (
    <div
      {...rest}
      role={name ? "group" : undefined}
      aria-label={name || undefined}
      className={cn("flex min-w-0 flex-wrap items-center gap-1", className)}
    >
      <Input
        type="date"
        value={date}
        onChange={(event) => changeDate(event.target.value)}
        aria-label={dateLabel}
        disabled={disabled}
        className={cn("min-w-0 grow shrink basis-[124px]", size === "sm" ? "h-8" : "h-9")}
      />
      <TimeField
        value={displayTime}
        onChange={changeTime}
        label={name || undefined}
        groupLabel={name ? `${name} · 时间` : undefined}
        allowEmpty={false}
        clearable={false}
        disabled={disabled}
        size={size}
        className={cn(
          "w-auto min-w-0 grow shrink",
          size === "sm" ? "basis-[128px]" : "basis-[144px]",
        )}
      />
      {clearable && value !== "" && (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={() => onChange("")}
          disabled={disabled}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-ink-300 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
