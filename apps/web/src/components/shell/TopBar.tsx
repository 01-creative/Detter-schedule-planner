import { useNavigate, useLocation } from "react-router-dom";
import { ChevronRight, LogOut, Monitor, Moon, Search, Settings, Sparkles, Sun } from "lucide-react";
import { Avatar, Menu, cn } from "@detter/ui";
import type { MenuItem } from "@detter/ui";
import { useAuth } from "@/app/auth";
import { getDeviceName } from "@/lib/device";
import { formatDateLabel } from "@/lib/format";
import { useUIStore } from "@/stores/ui";
import { useCaptureStore } from "@/stores/capture";
import { SearchTrigger } from "@/features/search/SearchTrigger";
import { NotificationCenter } from "./NotificationCenter";
import { currentNavItem, viewTitle } from "./nav-items";
import { SyncBadge } from "./SyncBadge";

/**
 * 顶部工具条。
 * 桌面：56px，毛玻璃，面包屑 + 全局搜索 + 通知中心 + AI + 同步状态 + 头像。
 * 移动：52px，只留「当前视图」+ 同步点 + 头像（底部已有 tab，不需要再堆导航）。
 */
export function TopBar() {
  const location = useLocation();
  const title = viewTitle(location.pathname);

  return (
    <header className="sticky top-0 z-30 hidden h-14 border-b border-border glass md:block">
      <div className="mx-auto flex h-full w-full max-w-[1440px] items-center gap-4 px-4 lg:px-8">
        <nav aria-label="面包屑" className="flex min-w-0 items-center gap-1.5 text-caption">
          <span className="shrink-0 text-ink-300">Detter</span>
          <ChevronRight className="size-3 shrink-0 text-ink-300" aria-hidden="true" />
          <span className="truncate font-strong text-ink-900">{title}</span>
          <span className="ml-2 hidden shrink-0 text-ink-300 lg:inline">
            {formatDateLabel(Date.now())}
          </span>
        </nav>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          <SearchTrigger />
          <AiAssistantButton />
          <NotificationBell />
          <SyncBadge />
          <AvatarMenu />
        </div>
      </div>
    </header>
  );
}

export function MobileHeader() {
  const location = useLocation();
  const item = currentNavItem(location.pathname);
  const title = viewTitle(location.pathname);

  return (
    // 装到主屏后（standalone + viewport-fit=cover）内容会顶到状态栏下面，
    // 这里把安全区加进高度里，iPad / iPhone 的刘海与状态栏都不会压住标题。
    <header className="sticky top-0 z-30 flex h-[calc(52px+env(safe-area-inset-top))] items-center gap-3 border-b border-border glass px-4 pt-[env(safe-area-inset-top)] md:hidden">
      <div className="flex min-w-0 items-center gap-2">
        {item && <item.icon className="size-4 shrink-0 text-accent" aria-hidden="true" />}
        <h1 className="truncate text-h2 text-ink-900">{title}</h1>
      </div>
      <div className="ml-auto flex items-center gap-2">
        <SearchTrigger variant="mobile" />
        <AiAssistantButton compact />
        <NotificationBell compact />
        <SyncBadge compact />
        <AvatarMenu />
      </div>
    </header>
  );
}

/**
 * 右侧 AI 助手入口。
 *
 * 桌面工具条与移动标题栏共用：桌面上放在搜索右侧，移动端放在提醒铃铛左侧。
 * `aria-pressed` 反映抽屉是否打开，视觉上与打开态共用 accent 软底。
 */
function AiAssistantButton({ compact = false }: { compact?: boolean }) {
  const open = useUIStore((state) => state.aiPanelOpen);
  const toggle = useUIStore((state) => state.toggleAiPanel);
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label="AI 助手"
      aria-pressed={open}
      title="AI 助手"
      className={cn(
        "relative flex size-11 items-center justify-center rounded-md transition-colors duration-[var(--dur-1)]",
        open
          ? "bg-accent-soft text-accent"
          : "text-ink-500 hover:bg-surface-sunken hover:text-ink-900",
      )}
    >
      <Sparkles className={compact ? "size-4" : "size-[18px]"} aria-hidden="true" />
    </button>
  );
}

/**
 * 提醒铃铛。
 *
 * 应用内通知是三条提醒渠道里唯一 100% 可靠的一条，但只在「用户能看到」时才成立，
 * 所以把它提到顶栏：任何页面都能看到未读数，点一条就能跳到对应任务。
 * 桌面 Popover / 移动底部 Sheet 的形态由 NotificationCenter 决定；
 * 未登录时不渲染（也没有可轮询的东西）也由它统一处理，这里只保留入口位置。
 */
function NotificationBell({ compact = false }: { compact?: boolean }) {
  return <NotificationCenter compact={compact} />;
}

/** 头像菜单：外观切换 + 设置 + 退出。退出是危险动作，用红色并在最后。 */
function AvatarMenu() {
  const theme = useUIStore((state) => state.theme);
  const setTheme = useUIStore((state) => state.setTheme);
  const { logout } = useAuth();
  const navigate = useNavigate();
  const openCapture = useCaptureStore((state) => state.openCapture);
  const deviceName = getDeviceName();

  const items: MenuItem[] = [
    {
      key: "light",
      label: "浅色模式",
      icon: <Sun className="size-4" aria-hidden="true" />,
      active: theme === "light",
      onSelect: () => setTheme("light"),
    },
    {
      key: "dark",
      label: "深色模式",
      icon: <Moon className="size-4" aria-hidden="true" />,
      active: theme === "dark",
      onSelect: () => setTheme("dark"),
    },
    {
      key: "system",
      label: "跟随系统",
      icon: <Monitor className="size-4" aria-hidden="true" />,
      active: theme === "system",
      onSelect: () => setTheme("system"),
    },
    {
      key: "capture",
      label: "快速记录",
      icon: <Search className="size-4" aria-hidden="true" />,
      onSelect: () => openCapture(),
    },
    {
      key: "settings",
      label: "设置",
      icon: <Settings className="size-4" aria-hidden="true" />,
      onSelect: () => navigate("/settings"),
    },
    {
      key: "logout",
      label: "退出登录",
      icon: <LogOut className="size-4" aria-hidden="true" />,
      danger: true,
      onSelect: () => {
        void logout().then(() => navigate("/login", { replace: true }));
      },
    },
  ];

  return (
    <Menu
      align="end"
      label="账户菜单"
      items={items}
      trigger={
        <button
          type="button"
          aria-label={`账户菜单（${deviceName}）`}
          // 44×44 命中区（头像本身 36）：设计规范 §7 要求移动端可点元素 ≥ 44
          className="flex size-11 items-center justify-center rounded-full transition-transform duration-[var(--dur-1)] hover:scale-[1.03] active:scale-[.96]"
        >
          <Avatar name={deviceName} size="md" />
        </button>
      }
    />
  );
}
