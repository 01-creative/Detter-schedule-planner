import { lazy } from "react";
import type { ComponentType } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { AppShell } from "@/components/shell/AppShell";
import QuadrantPage from "@/pages/QuadrantPage";
import { RedirectIfAuthenticated, RequireAuth } from "./guards";
import { PreloadedPage } from "./PreloadedPage";
import { LAZY_PAGE_LOADERS, type LazyPagePath } from "./route-loaders";

/**
 * 路由表。
 *
 * 四象限是首页，必须同步加载（首屏不许多一次往返）。
 * 其余页面路由级 lazy：首屏 JS 才有机会压在 250KB(gzip) 以内。
 */
// 懒加载 loader 集中在 route-loaders.ts：侧栏 hover/空闲预取与这里共用同一份，
// 不会出现「预取了 A、点开却 import B」的错位。
const InboxPage = lazy(LAZY_PAGE_LOADERS["/inbox"]);
const CalendarPage = lazy(LAZY_PAGE_LOADERS["/calendar"]);
const CoursesPage = lazy(LAZY_PAGE_LOADERS["/courses"]);
const CourseDetailPage = lazy(LAZY_PAGE_LOADERS["/courses/:courseId"]);
const OkrPage = lazy(LAZY_PAGE_LOADERS["/okr"]);
const ReviewPage = lazy(LAZY_PAGE_LOADERS["/review"]);
const KpiPage = lazy(LAZY_PAGE_LOADERS["/kpi"]);
const FocusPage = lazy(LAZY_PAGE_LOADERS["/focus"]);
const MindMapPage = lazy(LAZY_PAGE_LOADERS["/mindmap"]);
const SettingsPage = lazy(LAZY_PAGE_LOADERS["/settings"]);
const LoginPage = lazy(() => import("@/pages/LoginPage"));
const SetupPage = lazy(() => import("@/pages/SetupPage"));
// 系统分享菜单落到这里：?title=&text=&url= 直接进收件箱
const ShareTarget = lazy(() => import("@/features/capture/ShareTarget"));

/** 已预取的页面同步渲染；未预取时退回 lazy（AppShell 的 Suspense 负责骨架）。 */
function page(routeKey: LazyPagePath, fallback: ComponentType) {
  return <PreloadedPage routeKey={routeKey} fallback={fallback} />;
}

export function AppRouter() {
  return (
    <Routes>
      <Route
        path="/login"
        element={
          <RedirectIfAuthenticated>
            <LoginPage />
          </RedirectIfAuthenticated>
        }
      />
      <Route
        path="/setup"
        element={
          <RedirectIfAuthenticated>
            <SetupPage />
          </RedirectIfAuthenticated>
        }
      />

      <Route element={<RequireAuth />}>
        <Route element={<AppShell />}>
          <Route index element={<QuadrantPage />} />
          <Route path="inbox" element={page("/inbox", InboxPage)} />
          <Route path="calendar" element={page("/calendar", CalendarPage)} />
          <Route path="courses" element={page("/courses", CoursesPage)} />
          <Route path="courses/:courseId" element={page("/courses/:courseId", CourseDetailPage)} />
          <Route path="okr" element={page("/okr", OkrPage)} />
          <Route path="review" element={page("/review", ReviewPage)} />
          <Route path="kpi" element={page("/kpi", KpiPage)} />
          <Route path="focus" element={page("/focus", FocusPage)} />
          <Route path="mindmap" element={page("/mindmap", MindMapPage)} />
          <Route path="settings" element={page("/settings", SettingsPage)} />
          {/* /share 走 AppShell：分享进来时用户能看到「已收下」并继续待在应用里 */}
          <Route path="share" element={<ShareTarget />} />
        </Route>
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
