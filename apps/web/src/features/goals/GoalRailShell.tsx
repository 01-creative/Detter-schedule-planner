import { useEffect } from "react";
import { Sheet, cn } from "@detter/ui";
import { useUIStore } from "@/stores/ui";
import { useIsMobile } from "@/features/quadrant/useMediaQuery";
import { hasVisibleOverlay } from "@/lib/overlay";
import { GoalDialog } from "./GoalDialog";
import { GoalRail } from "./GoalRail";
import { WorkItemRail } from "./WorkItemRail";

/**
 * 右侧栏的三种形态：
 * - ≥1024：320px 常驻「工作项」，可折叠（折叠状态存在 UI store）；
 * - 768–1023：右侧抽屉里的「工作项」；
 * - <768：底部 sheet 里的「工作项」。
 *
 * 「目标」不再是常驻栏，而是顶部「目标」按钮打开的抽屉（GoalPanelDrawer）：
 * 目标功能一个不丢，但常驻位置让给了每个点一张卡的工作项列表。
 *
 * 新建目标对话框挂在壳这一层，所以即使右栏被收起、或者从右键菜单里
 * 点了「新建目标」，对话框也照样能出来。
 */
export function GoalRailShell() {
  const collapsed = useUIStore((state) => state.goalRailCollapsed);
  const toggleCollapsed = useUIStore((state) => state.toggleGoalRailCollapsed);
  const drawerOpen = useUIStore((state) => state.goalRailDrawerOpen);
  const setDrawerOpen = useUIStore((state) => state.setGoalRailDrawerOpen);
  const goalPanelOpen = useUIStore((state) => state.goalPanelOpen);
  const setGoalPanelOpen = useUIStore((state) => state.setGoalPanelOpen);
  const isMobile = useIsMobile();

  /* 目标抽屉没有背板（非模态），Esc 要自己处理；对话框开着时让对话框先关。 */
  useEffect(() => {
    if (!goalPanelOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (hasVisibleOverlay("[role='dialog'][aria-modal='true']")) return;
      setGoalPanelOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [goalPanelOpen, setGoalPanelOpen]);

  return (
    <>
      {!collapsed && (
        <aside aria-label="工作项栏" className="hidden w-80 shrink-0 lg:block">
          <WorkItemRail onCollapse={toggleCollapsed} />
        </aside>
      )}

      <Sheet
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title="工作项"
        description="每个点一张卡：改颜色、看坐标、跳详情"
        side={isMobile ? "bottom" : "right"}
        className={isMobile ? undefined : "w-[min(380px,90vw)]"}
      >
        <WorkItemRail embedded />
      </Sheet>

      {/*
       * 目标抽屉刻意**没有背板遮罩**：
       * 拖目标到平面的落点判定走 document.elementFromPoint，
       * 一旦盖上全屏遮罩，松手时命中的永远是遮罩，目标就再也拖不到平面上了。
       */}
      <aside
        aria-label="目标面板"
        data-goal-panel={goalPanelOpen ? "open" : "closed"}
        aria-hidden={!goalPanelOpen}
        inert={!goalPanelOpen}
        className={cn(
          "fixed top-0 right-0 z-[60] flex h-dvh w-[min(360px,92vw)] flex-col",
          "border-l border-border bg-surface-solid p-3 shadow-3",
          "transition-transform duration-[var(--dur-2)] ease-out",
          goalPanelOpen ? "translate-x-0" : "pointer-events-none translate-x-full",
        )}
      >
        <GoalRail onClose={() => setGoalPanelOpen(false)} />
      </aside>

      <GoalDialog />
    </>
  );
}

export default GoalRailShell;
