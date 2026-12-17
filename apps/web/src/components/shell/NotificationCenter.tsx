import { useState } from "react";
import { Bell, BellOff, CheckCheck, Settings, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { relativeTime } from "@detter/shared";
import { Badge, Button, Popover, Sheet, cn } from "@detter/ui";
import { useAuth } from "@/app/auth";
import { useNotificationFeed, type NotificationFeedItem } from "@/lib/notifications";
import { useIsMobile } from "@/lib/use-media-query";

/**
 * 通知中心：顶栏铃铛的唯一实现，桌面端弹 Popover、移动端弹底部 Sheet。
 *
 * 为什么不用 Menu：菜单项是单行 label，长标题（如「还有 3天：[Web应用开发] 课程大作业」）
 * 只能被截成一条长横线，在 375px 上还会直接顶出屏幕；这里需要标题完整可换行、
 * 正文两行预览、逐条已读，这些都不是菜单的语义。
 *
 * 复用点：
 * - 桌面走 @detter/ui 的 Popover（role=dialog，Esc / 点外部关闭，焦点回到铃铛）；
 * - 移动走 @detter/ui 的 Sheet（side=bottom，portal 到 body，带焦点陷阱与安全区）；
 * - 两种形态共用同一份列表与操作，只是外壳和触控尺寸不同。
 *
 * 未登录时不渲染（也没有可轮询的东西）；离线本地模式仍显示（与服务端状态无关的
 * 是本地数据，通知红点保留上一次的数字，等恢复联网再纠正）。
 */

/** 面板最多展示 20 条：与 useNotificationFeed 的 limit 对齐，组件侧再兜一层。 */
const MAX_VISIBLE = 20;

export function NotificationCenter({ compact = false }: { compact?: boolean }) {
  const { phase, authenticated, offline } = useAuth();
  // 与旧 NotificationBell 完全一致的启用条件：鉴权就绪且（已登录或离线本地模式）
  const feed = useNotificationFeed(phase === "ready" && (authenticated || offline));
  const { items: rawItems, unread, loaded, markRead, markAllRead } = feed;
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);

  const items = rawItems.slice(0, MAX_VISIBLE);

  const handleSelect = (item: NotificationFeedItem) => {
    setOpen(false);
    // 乐观更新在 markRead 里完成：不等服务端响应，红点立刻减 1；失败由 hook 重载纠正。
    void markRead(item.id);
    navigate(notificationTarget(item));
  };

  const handleMarkAllRead = async () => {
    if (markingAll || unread === 0) return;
    setMarkingAll(true);
    try {
      await markAllRead();
    } finally {
      setMarkingAll(false);
    }
  };

  const handleOpenSettings = () => {
    setOpen(false);
    navigate("/settings");
  };

  if (!authenticated && !offline) return null;

  const badge = unread > 9 ? "9+" : String(unread);
  const triggerLabel = unread > 0 ? `提醒（${unread} 条未读）` : "提醒";
  const summary = unread > 0 ? `${unread} 条未读` : "没有未读提醒";

  const trigger = (
    <button
      type="button"
      aria-label={triggerLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      // 桌面端的开合由 Popover 的 cloneElement 接管；移动端没有 Popover，需要自己接。
      onClick={isMobile ? () => setOpen((prev) => !prev) : undefined}
      className="relative flex size-11 items-center justify-center rounded-md text-ink-500 transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken hover:text-ink-900"
    >
      <Bell className={compact ? "size-4" : "size-[18px]"} aria-hidden="true" />
      {unread > 0 && (
        <span className="absolute right-1.5 top-1.5 flex min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-strong leading-4 text-white">
          {badge}
        </span>
      )}
    </button>
  );

  if (isMobile) {
    return (
      <>
        {trigger}
        <Sheet
          open={open}
          onOpenChange={setOpen}
          side="bottom"
          title="通知中心"
          description={`${summary} · 最近 ${MAX_VISIBLE} 条提醒`}
          footer={
            <NotificationActions
              unread={unread}
              busy={markingAll}
              touch
              onMarkAllRead={() => void handleMarkAllRead()}
              onOpenSettings={handleOpenSettings}
            />
          }
        >
          <NotificationList
            items={items}
            loaded={loaded}
            onSelect={handleSelect}
            className="-mx-3 gap-0.5"
          />
        </Sheet>
      </>
    );
  }

  return (
    <Popover
      trigger={trigger}
      open={open}
      onOpenChange={setOpen}
      align="end"
      role="dialog"
      label="通知中心"
      className="w-[min(380px,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)] overflow-hidden p-0"
    >
      {(close) => (
        <div className="flex max-h-[min(72dvh,560px)] flex-col">
          <NotificationHeader unread={unread} summary={summary} onClose={close} />
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
            <NotificationList
              items={items}
              loaded={loaded}
              onSelect={handleSelect}
              className="gap-0.5"
            />
          </div>
          <div className="shrink-0 border-t border-border p-2">
            <NotificationActions
              unread={unread}
              busy={markingAll}
              onMarkAllRead={() => void handleMarkAllRead()}
              onOpenSettings={handleOpenSettings}
            />
          </div>
        </div>
      )}
    </Popover>
  );
}

/**
 * 点击一条通知后的落点。
 * 任务提醒 → `/?task=<id>`；没有任务的通知优先用服务端给的站内路径（如 /settings、
 * /courses），只接受站内绝对路径，避免把外部 URL 当跳转目标；兜底回设置页。
 */
function notificationTarget(item: NotificationFeedItem): string {
  if (item.taskId) return `/?task=${encodeURIComponent(item.taskId)}`;
  if (item.url?.startsWith("/")) return item.url;
  return "/settings";
}

function NotificationHeader({
  unread,
  summary,
  onClose,
}: {
  unread: number;
  summary: string;
  onClose: () => void;
}) {
  return (
    <div className="flex shrink-0 items-start gap-2 border-b border-border px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-h2 text-ink-900">通知中心</h2>
          {unread > 0 ? (
            <Badge tone="danger" dot>
              {summary}
            </Badge>
          ) : (
            <Badge tone="neutral">全部已读</Badge>
          )}
        </div>
        <p className="mt-0.5 text-caption text-ink-500">按时间倒序显示最近 {MAX_VISIBLE} 条提醒</p>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭通知中心"
        className="relative -mr-1 inline-flex size-8 shrink-0 items-center justify-center rounded-md text-ink-500 after:absolute after:-inset-1.5 after:content-[''] hover:bg-surface-sunken hover:text-ink-900"
      >
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

function NotificationList({
  items,
  loaded,
  onSelect,
  className,
}: {
  items: NotificationFeedItem[];
  loaded: boolean;
  onSelect: (item: NotificationFeedItem) => void;
  className?: string;
}) {
  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center gap-1 px-6 py-10 text-center">
        <BellOff className="size-5 text-ink-300" aria-hidden="true" />
        {loaded ? (
          <>
            <p className="text-body text-ink-700">暂时没有新提醒</p>
            <p className="text-caption text-ink-400">任务到点或临近截止时，提醒会出现在这里。</p>
          </>
        ) : (
          <p role="status" className="text-body text-ink-500">
            正在加载提醒…
          </p>
        )}
      </div>
    );
  }

  return (
    <ul aria-label="通知列表" className={cn("flex flex-col", className)}>
      {items.map((item) => {
        const unread = item.readAt === null;
        return (
          <li key={item.id}>
            <button
              type="button"
              onClick={() => onSelect(item)}
              // min-h-11 = 44px：手机上整行可点，手指不用找小圆点
              className="flex min-h-11 w-full items-start gap-2.5 rounded-md px-3 py-2.5 text-left transition-colors duration-[var(--dur-1)] hover:bg-surface-sunken focus-visible:bg-surface-sunken"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "mt-1.5 size-2 shrink-0 rounded-full",
                  unread ? "bg-danger" : "bg-transparent",
                )}
              />
              <span className="min-w-0 flex-1">
                <span className="sr-only">{unread ? "未读：" : "已读："}</span>
                {/* 标题完整可读：只换行（break-words），不截断、不 clamp */}
                <span
                  className={cn(
                    "block whitespace-normal break-words text-body font-strong",
                    unread ? "text-ink-900" : "text-ink-700",
                  )}
                >
                  {item.title}
                </span>
                {item.body && (
                  // 正文最多两行预览；长串 URL/英文也能在容器内折行
                  <span className="line-clamp-2 mt-0.5 break-words text-caption font-normal text-ink-500">
                    {item.body}
                  </span>
                )}
                <span className="mt-1 block text-micro font-normal text-ink-300">
                  {relativeTime(item.createdAt)}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * 面板底部操作：手机用 lg（44px 高）并纵向铺满；桌面用 md（36px 高）纵向排列，
 * 两项都占满面板宽度，长文案不会互相挤到溢出。
 */
function NotificationActions({
  unread,
  busy,
  touch = false,
  onMarkAllRead,
  onOpenSettings,
}: {
  unread: number;
  busy: boolean;
  touch?: boolean;
  onMarkAllRead: () => void;
  onOpenSettings: () => void;
}) {
  const size = touch ? "lg" : "md";
  return (
    <div className={cn("flex flex-col", touch ? "gap-2" : "gap-1.5")}>
      <Button
        size={size}
        variant="secondary"
        className="w-full"
        loading={busy}
        disabled={unread === 0}
        onClick={onMarkAllRead}
        leftIcon={<CheckCheck className="size-3.5" aria-hidden="true" />}
      >
        全部标为已读（{unread}）
      </Button>
      <Button
        size={size}
        variant="ghost"
        className="w-full"
        onClick={onOpenSettings}
        leftIcon={<Settings className="size-3.5" aria-hidden="true" />}
      >
        提醒设置与全部通知
      </Button>
    </div>
  );
}
