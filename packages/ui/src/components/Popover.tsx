import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { cn } from "../lib/cn";
import { FLOATING_Z_INDEX, computeFloatingPosition, type FloatingPosition } from "./floating";

export interface PopoverProps {
  /** 触发器：必须是可聚焦元素（button / a），Popover 只负责补 aria 与点击 */
  trigger: ReactElement;
  children: ReactNode | ((close: () => void) => ReactNode);
  align?: "start" | "end" | "center";
  side?: "bottom" | "top";
  className?: string;
  /** 菜单类弹层用 menu，说明性弹层用 dialog */
  role?: "menu" | "dialog";
  label?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * 是否 portal 到 document.body 并用 fixed 定位（默认 false，保持原有 absolute 行为）。
   * portal 模式用于逃逸 overflow 滚动容器与视口 bottom 裁切；Menu 默认开启。
   */
  portal?: boolean;
}

/** 读取不带 DOMRect 方法的普通矩形，方便传给纯函数与测试桩 */
function toFloatingRect(rect: DOMRect): {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
} {
  return {
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  };
}

/** 视口尺寸：clientWidth/clientHeight 不含滚动条；jsdom 里为 0 时退回 inner* */
function readViewport(): { width: number; height: number } {
  const doc = document.documentElement;
  return {
    width: doc.clientWidth || window.innerWidth,
    height: doc.clientHeight || window.innerHeight,
  };
}

/**
 * 轻量弹层。
 *
 * 两种模式：
 * - 默认（portal=false）：相对触发器 absolute 定位，挂在卡片/工具条内部，
 *   给不会被 overflow 容器裁切的说明性弹层用（色板、同步状态、节点工具条）。
 * - portal=true：createPortal 到 document.body、position: fixed，按触发器 rect 计算位置；
 *   下方放不下自动向上翻转，左右/上下夹在视口 8px 边距内，滚动/resize 时重新定位。
 *   面板比视口还宽/高时限制 maxWidth/maxHeight 并允许内部滚动。
 *   菜单（Menu）默认走这条路径，避免被列表 overflow 或视口底部裁掉。
 *
 * 打开时把焦点交给第一个可用菜单项（仅 portal + role=menu）：面板挪到 body 末尾后
 * Tab 顺序不再紧跟触发器，不聚焦的话方向键/Home/End 将无从触发。
 */
export function Popover({
  trigger,
  children,
  align = "end",
  side = "bottom",
  className,
  role = "menu",
  label,
  open: controlledOpen,
  onOpenChange,
  portal = false,
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const wrapperRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const reduceMotion = useReducedMotion();
  const portalReady = portal && typeof document !== "undefined";
  const [position, setPosition] = useState<FloatingPosition | null>(null);

  const findTriggerElement = useCallback((): HTMLElement | null => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return null;
    return wrapper.querySelector<HTMLElement>("[aria-expanded]") ?? wrapper;
  }, []);

  const updatePosition = useCallback(() => {
    if (!portalReady) return;
    const triggerElement = findTriggerElement();
    const panel = panelRef.current;
    if (!triggerElement || !panel) return;
    const triggerRect = triggerElement.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    // 面板入场动画带 scale：用 offset* 量真实布局尺寸，避免按 0.98 倍算偏
    const panelWidth = panel.offsetWidth || panelRect.width;
    const panelHeight = panel.offsetHeight || panelRect.height;
    const next = computeFloatingPosition({
      trigger: toFloatingRect(triggerRect),
      panel: { width: panelWidth, height: panelHeight },
      viewport: readViewport(),
      align,
      side,
    });
    setPosition((previous) =>
      previous &&
      previous.left === next.left &&
      previous.top === next.top &&
      previous.side === next.side &&
      previous.maxWidth === next.maxWidth &&
      previous.maxHeight === next.maxHeight
        ? previous
        : next,
    );
  }, [align, portalReady, side, findTriggerElement]);

  // 打开时及内容变化后重新测量；useLayoutEffect 保证首帧前就定位好，不闪
  useLayoutEffect(() => {
    if (!open || !portalReady) return;
    updatePosition();
  }, [open, portalReady, updatePosition, children]);

  // 列表内部滚动（scroll 不冒泡，用捕获阶段）与窗口 resize 时重新定位，让菜单贴住触发器
  useEffect(() => {
    if (!open || !portalReady) return;
    const handleReposition = () => updatePosition();
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);
    return () => {
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [open, portalReady, updatePosition]);

  // portal 菜单：打开时聚焦第一个可用菜单项，方向键/Home/End 才能立刻用（与右键菜单一致）
  useEffect(() => {
    if (!open || !portalReady || role !== "menu") return;
    const firstItem = panelRef.current?.querySelector<HTMLElement>(
      '[role="menuitem"]:not([disabled])',
    );
    firstItem?.focus({ preventScroll: true });
  }, [open, portalReady, role]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      // portal 面板不在 wrapper 的 DOM 子树里，必须单独判断，否则面板内点击会被误判为外部
      if (wrapperRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };

    const focusTrigger = () => {
      findTriggerElement()?.focus();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // 只关自己，不再向上冒泡触发外层面板（Sheet/Dialog）的 Esc
        event.stopPropagation();
        setOpen(false);
        focusTrigger();
        return;
      }
      // portal 菜单：Tab 关闭菜单并把焦点还给触发器，避免焦点掉到 body 末尾
      if (event.key === "Tab" && portalReady && role === "menu") {
        if (!panelRef.current?.contains(document.activeElement)) return;
        event.preventDefault();
        setOpen(false);
        focusTrigger();
      }
    };

    // portal 面板挂在 body 上：捕获阶段监听 Esc，抢在 Sheet/Dialog 的 document 冒泡监听之前，
    // 保证「菜单开着时按 Esc 只关菜单」；非 portal 保持原来的冒泡监听与行为。
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, portalReady);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, portalReady);
    };
  }, [open, portalReady, role, findTriggerElement]); // eslint-disable-line react-hooks/exhaustive-deps

  const triggerNode = isValidElement(trigger)
    ? cloneElement(trigger as ReactElement<Record<string, unknown>>, {
        "aria-expanded": open,
        "aria-haspopup": role === "menu" ? "menu" : "dialog",
        "aria-controls": open ? panelId : undefined,
        onClick: (event: ReactMouseEvent<HTMLElement>) => {
          const props = (
            trigger as ReactElement<{ onClick?: (e: ReactMouseEvent<HTMLElement>) => void }>
          ).props;
          props.onClick?.(event);
          if (!event.defaultPrevented) setOpen(!open);
        },
      })
    : trigger;

  const floatingStyle: CSSProperties | undefined = portalReady
    ? {
        position: "fixed",
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        zIndex: FLOATING_Z_INDEX,
        ...(position?.maxWidth === undefined
          ? {}
          : { maxWidth: position.maxWidth, overflowX: "hidden" as const }),
        ...(position?.maxHeight === undefined
          ? {}
          : { maxHeight: position.maxHeight, overflowY: "auto" as const }),
      }
    : undefined;

  const panel = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          id={panelId}
          role={role}
          aria-label={label}
          initial={{ opacity: 0, y: reduceMotion ? 0 : side === "bottom" ? -4 : 4, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: reduceMotion ? 0 : -2, scale: 0.99 }}
          transition={{ duration: reduceMotion ? 0 : 0.16, ease: [0.22, 1, 0.36, 1] }}
          style={floatingStyle}
          className={cn(
            "min-w-44 rounded-lg border border-border bg-surface-solid p-1.5 shadow-3",
            portalReady
              ? "fixed"
              : cn(
                  "absolute z-40",
                  side === "bottom" ? "top-[calc(100%+8px)]" : "bottom-[calc(100%+8px)]",
                  align === "end" && "right-0",
                  align === "start" && "left-0",
                  align === "center" && "left-1/2 -translate-x-1/2",
                ),
            className,
          )}
        >
          {typeof children === "function" ? children(() => setOpen(false)) : children}
        </motion.div>
      )}
    </AnimatePresence>
  );

  return (
    <div ref={wrapperRef} className="relative inline-flex">
      {triggerNode}
      {portalReady ? createPortal(panel, document.body) : panel}
    </div>
  );
}
