import { Suspense, useEffect } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { motion, useReducedMotion } from "motion/react";
import { Plus } from "lucide-react";
import { AppErrorBoundary } from "@/components/common/ErrorBoundary";
import { LoadingState } from "@/components/common/LoadingState";
import { AiChatPanel } from "@/features/ai/AiChatPanel";
import { GlobalSearchDialog } from "@/features/search/GlobalSearchDialog";
import { prefetchAllRoutes } from "@/app/route-loaders";
import { useCaptureStore } from "@/stores/capture";
import { MobileTabBar } from "./MobileTabBar";
import { SideNav } from "./SideNav";
import { MobileHeader, TopBar } from "./TopBar";

/**
 * 应用外壳。
 *
 * 三种宽度各有一套骨架（设计规范 §5）：
 * - ≥1024：76px 图标栏 + 56px 工具条 + 主内容；
 * - 768–1023：同样是图标栏 + 工具条，只是没有右侧目标栏（目标栏在该宽度变成抽屉，由页面自己控制）；
 * - <768：52px 标题栏 + 64px 底部 tab + FAB。
 *
 * 页面切换只做「淡入 + 上移 6px / 160ms」，不做共享元素转场：这个产品一天要开十几次，
 * 花哨的转场会在第 20 次打开时变成负担。
 */
export function AppShell() {
  /*
   * 空闲预取其余页面 chunk。
   *
   * 更新后入口 chunk 换名会连带所有懒加载页面换名；不预取的话，第一次点每个侧栏入口
   * 都要现场下载 4~5 个 chunk。等首屏渲染完、浏览器空闲后一次拉齐，之后切页基本瞬时。
   * 只在桌面（有左侧栏、且用户反馈的场景）空闲预取，避免手机流量被一次性吃掉；
   * 移动端仍有底部 tab 的 touchstart 预取。省流量/离线/弱网（saveData、2g、离线）时跳过。
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (navigator.onLine === false) return;
    if (!window.matchMedia("(min-width: 768px)").matches) return;
    const connection = (
      navigator as Navigator & {
        connection?: { saveData?: boolean; effectiveType?: string };
      }
    ).connection;
    if (
      connection?.saveData === true ||
      connection?.effectiveType === "slow-2g" ||
      connection?.effectiveType === "2g"
    ) {
      return;
    }

    let cancelled = false;
    const run = () => {
      if (!cancelled) prefetchAllRoutes();
    };
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof idleWindow.requestIdleCallback === "function") {
      const handle = idleWindow.requestIdleCallback(run, { timeout: 2500 });
      return () => {
        cancelled = true;
        idleWindow.cancelIdleCallback?.(handle);
      };
    }
    const timer = window.setTimeout(run, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  return (
    <div className="min-h-dvh">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[80] focus:rounded-md focus:bg-surface-solid focus:px-3 focus:py-2 focus:text-body focus:text-ink-900 focus:shadow-3"
      >
        跳到主要内容
      </a>
      <SideNav />
      <div className="md:pl-[76px]">
        <TopBar />
        <MobileHeader />
        <main
          id="main-content"
          className="mx-auto w-full max-w-[1440px] px-4 pt-4 pb-[calc(6rem+env(safe-area-inset-bottom))] md:px-6 md:pt-5 md:pb-10 lg:px-8"
        >
          <AppErrorBoundary>
            <PageOutlet />
          </AppErrorBoundary>
        </main>
      </div>
      <MobileTabBar />
      <MobileFab />
      {/* 常驻挂载：关闭只切可见性，再打开时对话历史与输入草稿还在 */}
      <AiChatPanel />
      <GlobalSearchDialog />
    </div>
  );
}

function PageOutlet() {
  const location = useLocation();
  const reduceMotion = useReducedMotion();

  return (
    <motion.div
      // key 换成路径 → 每次导航重新挂载，入场动画因此不需要 AnimatePresence 编排，
      // 也不会出现「旧页面在退出时已经渲染了新内容」的闪烁。
      key={location.pathname}
      initial={{ opacity: 0, y: reduceMotion ? 0 : 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduceMotion ? 0 : 0.16, ease: [0.22, 1, 0.36, 1] }}
      className="min-h-[50vh]"
    >
      <Suspense fallback={<LoadingState rows={3} className="py-6" />}>
        <Outlet />
      </Suspense>
    </motion.div>
  );
}

/** 移动端悬浮记录按钮：56px，渐变底，按下缩到 .94（设计规范 §5）。 */
function MobileFab() {
  const openCapture = useCaptureStore((state) => state.openCapture);
  return (
    <button
      type="button"
      onClick={() => openCapture()}
      aria-label="快速记录"
      className="fixed right-4 z-40 flex size-14 items-center justify-center rounded-full gradient-accent text-on-accent shadow-accent transition-transform duration-[var(--dur-1)] ease-out active:scale-[.94] md:hidden"
      style={{ bottom: "calc(4.5rem + env(safe-area-inset-bottom))" }}
    >
      <Plus className="size-6" aria-hidden="true" />
    </button>
  );
}
