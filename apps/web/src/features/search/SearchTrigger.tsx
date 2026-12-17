import { Search } from "lucide-react";
import { useUIStore } from "@/stores/ui";

/**
 * 全局搜索入口。
 *
 * - `header`：顶栏宽度足够时显示带提示的搜索框（lg+），768–1023 退化成图标；
 * - `mobile`：移动端标题栏的 44px 图标按钮。
 *
 * 快捷键 `/` 由 `GlobalSearchDialog` 统一监听；这里只负责打开。
 */
export function SearchTrigger({ variant = "header" }: { variant?: "header" | "mobile" }) {
  const setSearchOpen = useUIStore((state) => state.setSearchOpen);

  if (variant === "mobile") {
    return (
      <button
        type="button"
        data-search-trigger="mobile"
        aria-label="全局搜索"
        aria-keyshortcuts="/"
        title="全局搜索（/）"
        onClick={() => setSearchOpen(true)}
        className="inline-flex size-11 items-center justify-center rounded-md text-ink-500 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-900"
      >
        <Search className="size-4" aria-hidden="true" />
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        data-search-trigger="pill"
        aria-label="全局搜索"
        aria-keyshortcuts="/"
        onClick={() => setSearchOpen(true)}
        className="hidden h-9 w-56 items-center gap-2 rounded-md border border-border bg-surface-solid px-3 text-caption text-ink-300 transition-colors duration-[var(--dur-1)] hover:border-border-strong hover:text-ink-500 lg:flex xl:w-64"
      >
        <Search className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">搜索任务、目标、课程…</span>
        <kbd className="ml-auto rounded border border-border px-1 font-sans text-micro text-ink-400">
          /
        </kbd>
      </button>
      <button
        type="button"
        data-search-trigger="compact"
        aria-label="全局搜索"
        aria-keyshortcuts="/"
        title="全局搜索（/）"
        onClick={() => setSearchOpen(true)}
        className="inline-flex size-9 items-center justify-center rounded-md border border-border bg-surface-solid text-ink-500 transition-colors duration-[var(--dur-1)] hover:border-border-strong hover:text-ink-900 lg:hidden"
      >
        <Search className="size-4" aria-hidden="true" />
      </button>
    </>
  );
}

export default SearchTrigger;
