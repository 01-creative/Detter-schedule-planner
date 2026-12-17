import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

/**
 * 应用内提醒的全局订阅。
 *
 * 提醒有三个渠道（浏览器推送 / 微信 / 应用内），前两个都不保证送达；
 * 「应用内」是唯一 100% 可靠的一条——但它只有在用户能看到红点时才成立。
 * 所以这里做一层很轻的轮询：页面可见时每 30 秒问一次未读数，切回前台立刻问。
 *
 * 为什么不放进 Zustand：这是一份「服务端状态」，不是 UI 状态；
 * 也没有必要和 Dexie 同步（通知是一次性的投递记录，不进本地库）。
 */

export interface NotificationFeedItem {
  id: string;
  taskId: string | null;
  title: string;
  body: string;
  url: string;
  createdAt: number;
  readAt: number | null;
}

/** 通知中心一次取最近 20 条：够翻到最近几天，再早的去设置页/按需加 limit。 */
const FEED_LIMIT = 20;
const POLL_INTERVAL_MS = 30_000;

interface FeedState {
  items: NotificationFeedItem[];
  unread: number;
  loaded: boolean;
}

export function useNotificationFeed(enabled: boolean): FeedState & {
  reload: () => Promise<void>;
  /** 单条标记已读：本地先乐观更新（红点立刻减 1），服务端失败再重载纠正。 */
  markRead: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
} {
  const [state, setState] = useState<FeedState>({ items: [], unread: 0, loaded: false });
  const mounted = useRef(true);
  // 事件回调里读最新快照：同一帧快速点两条时，不能拿渲染时的旧 unread 去算。
  const stateRef = useRef(state);
  stateRef.current = state;
  // 同一条正在请求中：避免双击发两次、乐观扣两次。
  const inFlight = useRef(new Set<string>());

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const data = await api.get<{ items: NotificationFeedItem[]; unreadCount: number }>(
        `/reminders/notifications?limit=${FEED_LIMIT}`,
      );
      if (!mounted.current) return;
      setState({ items: data.items ?? [], unread: data.unreadCount ?? 0, loaded: true });
    } catch {
      // 离线/未登录时不打扰：保持上一次的数字，等下一轮
      if (mounted.current) setState((prev) => ({ ...prev, loaded: true }));
    }
  }, [enabled]);

  const markRead = useCallback(
    async (id: string) => {
      const current = stateRef.current.items.find((item) => item.id === id);
      // 已读条目只跳转，不再打服务端
      if (current && current.readAt !== null) return;
      if (inFlight.current.has(id)) return;
      inFlight.current.add(id);

      const readAt = Date.now();
      setState((prev) => {
        const target = prev.items.find((item) => item.id === id);
        const wasUnread = target ? target.readAt === null : false;
        return {
          ...prev,
          items: prev.items.map((item) =>
            item.id === id && item.readAt === null ? { ...item, readAt } : item,
          ),
          unread: wasUnread ? Math.max(0, prev.unread - 1) : prev.unread,
        };
      });

      try {
        await api.post("/reminders/notifications/read", { all: false, ids: [id] });
        // 列表里没有这条（比如刚好被轮询换掉）时，本地没扣未读数，重新拉一次对齐
        if (!current) await load();
      } catch {
        // 失败不阻塞跳转：重新拉一次，把乐观改掉的未读数/readAt 纠正回来
        await load();
      } finally {
        inFlight.current.delete(id);
      }
    },
    [load],
  );

  const markAllRead = useCallback(async () => {
    try {
      await api.post("/reminders/notifications/read", { all: true });
    } catch {
      // 标记失败也不阻塞：下一轮轮询会把数字纠回来
    }
    await load();
  }, [load]);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) return;

    let timer = 0;
    const tick = () => {
      if (document.visibilityState === "visible") void load();
    };

    void load();
    timer = window.setInterval(tick, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", tick);

    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [enabled, load]);

  return { ...state, reload: load, markRead, markAllRead };
}
