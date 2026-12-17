import { create } from "zustand";

/**
 * UI 状态（Zustand 只放这些）。
 *
 * 为什么主题也算 UI 状态：它是「这台设备怎么显示」，不属于可同步的领域数据；
 * 换成深色不该产生一条要推到服务端的记录。
 */

export type ThemeMode = "light" | "dark" | "system";

export const THEME_STORAGE_KEY = "detter.theme";

function readStoredTheme(): ThemeMode {
  if (typeof window === "undefined") return "system";
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (value === "light" || value === "dark" || value === "system") return value;
  } catch {
    // 隐私模式下读不到就用系统偏好
  }
  return "system";
}

interface UIState {
  theme: ThemeMode;
  setTheme: (mode: ThemeMode) => void;

  /** 桌面左侧导航是否展开（hover / 键盘聚焦时） */
  navExpanded: boolean;
  setNavExpanded: (expanded: boolean) => void;

  /** 四象限右侧目标栏在桌面端是否收起 */
  goalRailCollapsed: boolean;
  toggleGoalRailCollapsed: () => void;

  /** 平板上目标栏变成抽屉 */
  goalRailDrawerOpen: boolean;
  setGoalRailDrawerOpen: (open: boolean) => void;

  /**
   * 「目标」抽屉（右栏顶部按钮打开）。
   *
   * 为什么不放在 GoalRailShell 的局部 state 里：右键菜单的「关联目标 → 新建目标」
   * 也能把它打开，两边不在同一棵子树里。
   */
  goalPanelOpen: boolean;
  setGoalPanelOpen: (open: boolean) => void;

  /**
   * 右栏的「打开任务详情 / 精确坐标」请求。
   *
   * 详情面板与坐标对话框都挂在 QuadrantBoard 上（它们要读平面数据、要联动预览），
   * 而右栏是兄弟组件；把「当前要看哪一条」放进 UI store 比事件总线好调试。
   */
  detailTaskId: string | null;
  setDetailTaskId: (id: string | null) => void;
  coordTaskId: string | null;
  setCoordTaskId: (id: string | null) => void;

  /** 移动端底部「更多」 */
  mobileMoreOpen: boolean;
  setMobileMoreOpen: (open: boolean) => void;

  /**
   * 右侧 AI 助手抽屉。
   *
   * 放全局 store 而不是 AppShell 局部 state：顶栏按钮、移动端标题栏按钮、
   * 面板自己的关闭按钮与设置入口都要能开合它，三处不在同一棵子树里。
   */
  aiPanelOpen: boolean;
  setAiPanelOpen: (open: boolean) => void;
  toggleAiPanel: () => void;

  /** 全局搜索对话框（顶栏 / 移动端搜索按钮 / `/` 快捷键共用） */
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
}

export const useUIStore = create<UIState>((set) => ({
  theme: readStoredTheme(),
  setTheme: (theme) => set({ theme }),

  navExpanded: false,
  setNavExpanded: (navExpanded) => set({ navExpanded }),

  goalRailCollapsed: false,
  toggleGoalRailCollapsed: () => set((state) => ({ goalRailCollapsed: !state.goalRailCollapsed })),

  goalRailDrawerOpen: false,
  setGoalRailDrawerOpen: (goalRailDrawerOpen) => set({ goalRailDrawerOpen }),

  goalPanelOpen: false,
  setGoalPanelOpen: (goalPanelOpen) => set({ goalPanelOpen }),

  detailTaskId: null,
  setDetailTaskId: (detailTaskId) => set({ detailTaskId }),

  coordTaskId: null,
  setCoordTaskId: (coordTaskId) => set({ coordTaskId }),

  mobileMoreOpen: false,
  setMobileMoreOpen: (mobileMoreOpen) => set({ mobileMoreOpen }),

  aiPanelOpen: false,
  setAiPanelOpen: (aiPanelOpen) => set({ aiPanelOpen }),
  toggleAiPanel: () => set((state) => ({ aiPanelOpen: !state.aiPanelOpen })),

  searchOpen: false,
  setSearchOpen: (searchOpen) => set({ searchOpen }),
}));
