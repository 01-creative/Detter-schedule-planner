import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import { BookOpen, Inbox, ListChecks, Search, Target } from "lucide-react";
import { Dialog, Input, cn } from "@detter/ui";
import { useInboxItems, useTasks } from "@/db/hooks";
import { useAllCourses, useAllGoals } from "@/features/quadrant/queries";
import { useUIStore } from "@/stores/ui";
import { SEARCH_GROUP_LIMIT, searchAll, type SearchKind, type SearchResult } from "./searchModel";

/**
 * 全局搜索。
 *
 * 数据直接读本机 Dexie（任务 / 目标 / 课程 / 收件箱），离线也能搜；每次数据变化
 * liveQuery 自动刷新结果。之前顶栏只是个 toast 占位，这次补上真正的入口：
 * - 桌面顶栏搜索框、移动端标题栏图标、以及 `/` 快捷键（不抢 Capture 的 Ctrl/Cmd+K）；
 * - 键盘 ↑↓ 选择、Enter 打开、Esc 关闭；点击/回车都跳到对应页面。
 */

const KIND_ICONS: Record<SearchKind, typeof Search> = {
  task: ListChecks,
  goal: Target,
  course: BookOpen,
  inbox: Inbox,
};

export function GlobalSearchDialog() {
  const open = useUIStore((state) => state.searchOpen);
  const setOpen = useUIStore((state) => state.setSearchOpen);
  const navigate = useNavigate();

  const { data: tasks, loading: tasksLoading } = useTasks();
  const { data: inbox, loading: inboxLoading } = useInboxItems();
  // 目标也搜全部未删除项（含已暂停 / 已完成 / 已归档），避免「搜不到以前的目标」
  const goals = useAllGoals();
  const courses = useAllCourses();

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const results = useMemo(
    () => searchAll({ tasks, goals, courses, inbox }, query),
    [tasks, goals, courses, inbox, query],
  );
  const flat = results.flat;
  const total = flat.length;
  const active = total === 0 ? -1 : Math.min(Math.max(0, activeIndex), total - 1);
  const loading = tasksLoading || inboxLoading;

  /* 打开时清空查询并聚焦输入框（Dialog 自己的焦点逻辑会先聚焦关闭按钮） */
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  /* `/` 快捷键：焦点在输入类元素里、或有其它模态弹层打开时不抢 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "/" || event.isComposing) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      // 任何**可见**弹层（搜索、捕获、设置里的选择器、右键菜单）开着时都不抢 `/`。
      // 注意 AI 助手面板常驻挂载、关闭时是 visibility:hidden，不能只按存在性判断。
      const hasOpenOverlay = [...document.querySelectorAll('[role="dialog"], [role="menu"]')].some(
        (element) => {
          const style = window.getComputedStyle(element);
          if (style.visibility === "hidden" || style.display === "none") return false;
          return element.getAttribute("aria-hidden") !== "true";
        },
      );
      if (hasOpenOverlay) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);

  /* 键盘上下移动时把选中项滚进可视区 */
  useEffect(() => {
    if (!open || active < 0) return;
    const option = document.getElementById(`global-search-option-${active}`);
    option?.scrollIntoView?.({ block: "nearest" });
  }, [open, active]);

  const openResult = (result: SearchResult) => {
    setOpen(false);
    if (result.kind === "task") {
      navigate(`/?task=${encodeURIComponent(result.id)}`);
    } else if (result.kind === "goal") {
      navigate("/okr");
    } else if (result.kind === "course") {
      navigate(`/courses/${encodeURIComponent(result.id)}`);
    } else {
      navigate("/inbox");
    }
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (total === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (Math.min(Math.max(0, current), total - 1) + 1) % total);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => (Math.min(Math.max(0, current), total - 1) - 1 + total) % total);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(total - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = flat[active];
      if (target) openResult(target);
    }
  };

  let flatIndex = -1;
  const activeId = active >= 0 ? `global-search-option-${active}` : undefined;

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="全局搜索"
      description="搜索任务、目标、课程和收件箱。数据在本机，离线也能搜。"
      size="md"
      className="max-w-xl"
      footer={
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-micro text-ink-300">
          <span>↑↓ 选择</span>
          <span aria-hidden="true">·</span>
          <span>Enter 打开</span>
          <span aria-hidden="true">·</span>
          <span>Esc 关闭</span>
          <span aria-hidden="true">·</span>
          <span>
            按 <kbd className="rounded border border-border px-1 font-sans">/</kbd> 随时唤起
          </span>
        </p>
      }
    >
      <div className="space-y-3">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-300"
            aria-hidden="true"
          />
          <Input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="搜索任务、目标、课程、收件箱…"
            aria-label="搜索关键词"
            role="combobox"
            aria-expanded={total > 0}
            aria-controls="global-search-results"
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            autoComplete="off"
            spellCheck={false}
            className="h-11 pl-9 text-body"
          />
        </div>

        {results.query.length === 0 ? (
          <div
            className="rounded-lg border border-dashed border-border px-4 py-5 text-caption text-ink-500"
            data-search-hint=""
          >
            <p className="font-strong text-ink-700">输入关键词开始搜索</p>
            <p className="mt-1">
              可搜：任务标题 / 备注 / 标签 / 地点 / 编号（如 T-12）、目标与里程碑、课程名 / 老师 /
              课号、收件箱原文。
            </p>
            <p className="mt-2 text-micro text-ink-300">
              多个词用空格分隔（全部命中才显示）；不区分大小写。
            </p>
          </div>
        ) : total === 0 ? (
          loading ? (
            <p role="status" className="px-1 py-6 text-center text-caption text-ink-500">
              正在读取本机数据…
            </p>
          ) : (
            <div className="px-1 py-6 text-center" data-search-empty="">
              <p className="text-body text-ink-700">没有找到「{results.query}」</p>
              <p className="mt-1 text-caption text-ink-400">
                试试更短的关键词，或确认这条内容是否已同步到本机。
              </p>
            </div>
          )
        ) : (
          <div
            id="global-search-results"
            role="listbox"
            aria-label="搜索结果"
            data-search-results=""
            className="max-h-[min(54dvh,420px)] space-y-2 overflow-y-auto overscroll-contain pr-0.5"
          >
            {results.groups.map((group) => {
              const GroupIcon = KIND_ICONS[group.kind];
              return (
                <div key={group.kind} role="presentation" data-search-group={group.kind}>
                  <div className="flex items-center gap-1.5 px-1 pb-1 text-micro text-ink-400">
                    <GroupIcon className="size-3" aria-hidden="true" />
                    <span className="font-strong text-ink-500">{group.label}</span>
                    <span className="tabular">
                      {group.results.length < group.total
                        ? `${group.results.length} / ${group.total}`
                        : group.total}
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    {group.results.map((result) => {
                      flatIndex += 1;
                      const index = flatIndex;
                      const selected = index === active;
                      const Icon = KIND_ICONS[result.kind];
                      return (
                        <div
                          key={result.key}
                          id={`global-search-option-${index}`}
                          role="option"
                          aria-selected={selected}
                          data-search-result={result.kind}
                          onMouseEnter={() => setActiveIndex(index)}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => openResult(result)}
                          className={cn(
                            "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2 py-2 text-left transition-colors duration-[var(--dur-1)]",
                            selected ? "bg-accent-soft" : "hover:bg-surface-sunken",
                          )}
                        >
                          <span
                            className={cn(
                              "mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md",
                              selected
                                ? "bg-surface-solid text-accent"
                                : "bg-surface-sunken text-ink-500",
                            )}
                          >
                            <Icon className="size-3.5" aria-hidden="true" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block break-words text-body text-ink-900">
                              {result.title}
                            </span>
                            <span className="mt-0.5 block break-words text-micro text-ink-400">
                              {result.subtitle}
                            </span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {results.total > flat.length && (
              <p className="px-2 pt-1 text-micro text-ink-300">
                共 {results.total} 条命中；每组最多显示 {SEARCH_GROUP_LIMIT}{" "}
                条，输入更精确的关键词可缩小范围。
              </p>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

export default GlobalSearchDialog;
