import { useEffect, useRef } from "react";
import type { HTMLAttributes } from "react";
import { X } from "lucide-react";
import { cn } from "../lib/cn";

/**
 * 鼠标友好的时间选择：小时 + 分钟两个原生 `<select>`，不用滚轮选值。
 *
 * 为什么不用 `<input type="time">`：Chrome 桌面弹层里的小时/分钟列跟滚轮绑在一起，
 * 鼠标滚一下就从 09 跳到 17，点准很难（用户反馈）。这里改成两个原生下拉：
 * 点开 → 点一项 → 完成；分钟有 00–59 全部 60 项，23:59 这类任意时刻都能选到。
 *
 * 滚轮防误改（见下方 effect）：聚焦在 select 上滚轮时只让它失焦、不切选项；
 * 没聚焦时完全不拦，页面照常滚动。原生 select 的弹层是浏览器画的，不会被
 * Sheet / Dialog 的 `overflow-y-auto` 裁切。
 */

const HOURS = Array.from({ length: 24 }, (_, index) => String(index).padStart(2, "0"));
const MINUTES = Array.from({ length: 60 }, (_, index) => String(index).padStart(2, "0"));

export type TimeFieldSize = "sm" | "md";

export interface TimeFieldProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "onChange" | "defaultValue" | "children"
> {
  /** "HH:mm"（24 小时制，如 "09:05"）；"" 表示未选 */
  value: string;
  onChange: (value: string) => void;
  /** 可读名称（如「开始时间」）：作为组名，并派生出「{label} · 小时 / 分钟」 */
  label?: string;
  /** 组的 aria-label，默认取 label；DateTimeField 内用它把时间子组和整体区分开 */
  groupLabel?: string;
  /** 是否允许为空：为空时两个下拉都显示 `--`；DateTimeField 内部传 false */
  allowEmpty?: boolean;
  /** 值非空时是否在右侧显示清除按钮 */
  clearable?: boolean;
  disabled?: boolean;
  /** 与现有输入框协调：md = h-9（默认），sm = h-8 */
  size?: TimeFieldSize;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** "HH:mm" → 选项值；空串或非法值按「未选」处理，避免出现选中项和值对不上 */
function splitTime(value: string): { hour: string; minute: string } {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(value.trim());
  if (!match) return { hour: "", minute: "" };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return { hour: "", minute: "" };
  return { hour: pad2(hour), minute: pad2(minute) };
}

export function TimeField({
  value,
  onChange,
  label,
  groupLabel,
  allowEmpty = true,
  clearable = true,
  disabled = false,
  size = "md",
  className,
  ...rest
}: TimeFieldProps) {
  const hourRef = useRef<HTMLSelectElement>(null);
  const minuteRef = useRef<HTMLSelectElement>(null);
  const { hour, minute } = splitTime(value);

  /*
   * 滚轮防误改。
   *
   * 有些浏览器/输入法会在原生 select 聚焦后把滚轮当成切换选项（Chrome 桌面见过），
   * 这里统一：滚轮落在正聚焦的下拉上时阻止默认行为并失焦——让滚轮去滚页面，绝不改值；
   * 没聚焦时什么都不拦。React 的 onWheel 是 passive 的，preventDefault 无效，
   * 所以直接挂原生非 passive 监听。
   */
  useEffect(() => {
    const selects = [hourRef.current, minuteRef.current].filter(
      (node): node is HTMLSelectElement => node !== null,
    );
    const handleWheel = (event: WheelEvent) => {
      const select = event.currentTarget as HTMLSelectElement;
      if (document.activeElement === select) {
        event.preventDefault();
        select.blur();
      }
    };
    for (const select of selects) {
      select.addEventListener("wheel", handleWheel, { passive: false });
    }
    return () => {
      for (const select of selects) select.removeEventListener("wheel", handleWheel);
    };
  }, []);

  const name = label?.trim() ?? "";
  const hourLabel = name ? `${name} · 小时` : "小时";
  const minuteLabel = name ? `${name} · 分钟` : "分钟";
  const clearLabel = name ? `${name} · 清除` : "清除";
  const groupName = groupLabel ?? (name || undefined);

  const changeHour = (nextHour: string) => {
    if (!nextHour) {
      onChange("");
      return;
    }
    // 先选小时时分钟缺省为 00；已有分钟则保留
    onChange(`${nextHour}:${minute || "00"}`);
  };

  const changeMinute = (nextMinute: string) => {
    if (!nextMinute) {
      onChange("");
      return;
    }
    // 先选分钟时小时缺省为 00；已有小时则保留
    onChange(`${hour || "00"}:${nextMinute}`);
  };

  const selectClass =
    "h-full min-w-0 flex-1 cursor-pointer rounded bg-transparent px-0.5 text-center text-body text-ink-900 outline-none focus-visible:outline-none disabled:cursor-not-allowed disabled:text-ink-300";

  return (
    <div
      {...rest}
      role={groupName ? "group" : undefined}
      aria-label={groupName}
      aria-disabled={disabled || undefined}
      className={cn(
        "inline-flex h-9 w-full min-w-0 items-center gap-0.5 rounded-md border border-border-strong bg-surface-solid px-1.5",
        "transition-[border-color,box-shadow] duration-[var(--dur-1)] ease-out",
        "focus-within:border-accent focus-within:ring-4 focus-within:ring-accent/15",
        disabled && "cursor-not-allowed border-border bg-surface-sunken",
        size === "sm" && "h-8",
        className,
      )}
    >
      <select
        ref={hourRef}
        value={hour}
        onChange={(event) => changeHour(event.target.value)}
        disabled={disabled}
        aria-label={hourLabel}
        className={selectClass}
      >
        {allowEmpty && <option value="">--</option>}
        {HOURS.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <span aria-hidden="true" className="shrink-0 select-none text-body text-ink-300">
        :
      </span>
      <select
        ref={minuteRef}
        value={minute}
        onChange={(event) => changeMinute(event.target.value)}
        disabled={disabled}
        aria-label={minuteLabel}
        className={selectClass}
      >
        {allowEmpty && <option value="">--</option>}
        {MINUTES.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      {clearable && value !== "" && (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={() => onChange("")}
          disabled={disabled}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded text-ink-300 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
