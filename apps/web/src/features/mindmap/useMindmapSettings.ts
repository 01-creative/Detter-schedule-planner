import { useCallback } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/db";
import { saveEntity } from "@/db/repo";

/**
 * 导图的视图偏好（与 useBoardSetting 同一套读写）。
 *
 * 为什么不用 localStorage：任务书要求「全局设置存 settings 表」，
 * 这样换设备同步后偏好也跟着走；写入仍走 `@/db/repo`，因此偏好变更同样进 outbox。
 *
 * id 用 `setting:<key>`，保证同一个 key 永远只有一行。
 */
export function useMindmapSetting<T>(key: string, fallback: T): [T, (value: T) => void] {
  const stored = useLiveQuery(async () => {
    const rows = await db.settings.where("key").equals(key).toArray();
    const alive = rows.filter((row) => !row.deletedAt).sort((a, b) => b.updatedAt - a.updatedAt);
    return alive[0]?.value as T | undefined;
  }, [key]);

  const setValue = useCallback(
    (value: T) => {
      void saveEntity("setting", { id: `setting:${key}`, key, value });
    },
    [key],
  );

  return [stored === undefined ? fallback : stored, setValue];
}

/** 「对齐格点」开关的 settings key。默认关闭（用户要求：默认关闭、关掉不改任何位置）。 */
export const SNAP_TO_GRID_KEY = "mindmap.snapToGrid";

export function useSnapToGrid(): [boolean, (value: boolean) => void] {
  return useMindmapSetting<boolean>(SNAP_TO_GRID_KEY, false);
}
