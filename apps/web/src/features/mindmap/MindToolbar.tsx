import { LayoutGrid, Magnet } from "lucide-react";
import { cn } from "@detter/ui";

/**
 * 画布左上角的工具条：格点吸附开关 + 一键整理。
 *
 * 为什么放在画布上而不是页头：这两个动作只对「画布上的位置」有意义，
 * 贴着画布放，鼠标不用在两个区域之间来回跑（与右下角的缩放控件对称）。
 *
 * 开关用真的 `role="switch"`：读屏和 Playwright 都能拿到 aria-checked，
 * 不必靠颜色判断当前状态。
 */

export interface MindToolbarProps {
  snapToGrid: boolean;
  onToggleSnap: (next: boolean) => void;
  onTidy: () => void;
  /** 空图时整理没有意义 */
  tidyDisabled?: boolean;
  className?: string;
}

const ITEM = "inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-caption text-ink-700 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-900";

export function MindToolbar({
  snapToGrid,
  onToggleSnap,
  onTidy,
  tidyDisabled = false,
  className,
}: MindToolbarProps) {
  return (
    <div
      className={cn(
        "absolute top-3 left-3 z-20 flex items-center gap-0.5 rounded-lg border border-border bg-surface-solid/95 p-1 shadow-2 backdrop-blur-[14px]",
        className,
      )}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        role="switch"
        aria-checked={snapToGrid}
        aria-label="对齐格点"
        data-testid="mindmap-snap-toggle"
        title="对齐格点：拖动时把落点吸附到 24px 网格（关闭不改变任何已有位置）"
        onClick={() => onToggleSnap(!snapToGrid)}
        className={cn(ITEM, snapToGrid && "text-accent")}
      >
        <Magnet className="size-3.5 shrink-0" aria-hidden="true" />
        <span>对齐格点</span>
        <span
          aria-hidden="true"
          className={cn(
            "relative ml-0.5 h-4 w-7 shrink-0 rounded-full border transition-colors duration-[var(--dur-1)]",
            snapToGrid ? "border-accent bg-accent/25" : "border-border-strong bg-surface-sunken",
          )}
        >
          <span
            className={cn(
              "absolute top-0.5 size-2.5 rounded-full bg-surface-solid shadow-1 transition-[left] duration-[var(--dur-1)]",
              snapToGrid ? "left-3.5" : "left-0.5",
            )}
          />
        </span>
      </button>

      <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />

      <button
        type="button"
        data-testid="mindmap-tidy"
        title="整理：把每个节点吸附到离它最近的格点（位移不超过一个格子）"
        onClick={onTidy}
        disabled={tidyDisabled}
        className={cn(ITEM, tidyDisabled && "cursor-not-allowed opacity-50 hover:bg-transparent")}
      >
        <LayoutGrid className="size-3.5 shrink-0" aria-hidden="true" />
        <span>整理</span>
      </button>
    </div>
  );
}

export default MindToolbar;
