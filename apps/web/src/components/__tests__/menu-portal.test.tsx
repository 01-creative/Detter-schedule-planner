import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Menu, Popover, Sheet } from "@detter/ui";
import type { MenuItem } from "@detter/ui";

/**
 * Menu / Popover 的 portal 浮层行为。
 *
 * 线上问题：右栏工作项卡片在 overflow-y-auto 的列表里，卡片底部的「更多操作」菜单
 * 是卡片内的 absolute 面板，被滚动容器和视口底部裁掉。
 * 这里锁住 portal 的核心约定：面板挂在 body、fixed 定位、自动翻转与 clamp、
 * 点击面板内不误关、外部点击关闭、Esc/Tab 焦点归还、滚动/resize 重定位，
 * 以及非 portal Popover 的默认行为不变。
 */

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

function toRect(box: Box): DOMRect {
  return {
    x: box.left,
    y: box.top,
    left: box.left,
    top: box.top,
    width: box.width,
    height: box.height,
    right: box.left + box.width,
    bottom: box.top + box.height,
    toJSON: () => ({}),
  } as DOMRect;
}

const INITIAL_VIEWPORT = { width: window.innerWidth, height: window.innerHeight };
let triggerBox: Box = { left: 500, top: 100, width: 32, height: 24 };
let panelBox: Box = { left: 0, top: 0, width: 200, height: 160 };

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
}

beforeEach(() => {
  triggerBox = { left: 500, top: 100, width: 32, height: 24 };
  panelBox = { left: 0, top: 0, width: 200, height: 160 };
  setViewport(1024, 768);
  // jsdom 没有布局：按元素角色给 rect —— 带 aria-expanded 的是触发器，role=menu/dialog 的是面板
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.getAttribute("role") === "menu" || this.getAttribute("role") === "dialog") {
      return toRect(panelBox);
    }
    if (this.getAttribute("aria-expanded") !== null) return toRect(triggerBox);
    return toRect({ left: 0, top: 0, width: 0, height: 0 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setViewport(INITIAL_VIEWPORT.width, INITIAL_VIEWPORT.height);
});

function makeItems(onSelect: (key: string) => void = () => {}): MenuItem[] {
  return [
    { key: "done", label: "完成", onSelect: () => onSelect("done") },
    { key: "link", label: "关联目标…", onSelect: () => onSelect("link") },
    { key: "delete", label: "删除", danger: true, onSelect: () => onSelect("delete") },
  ];
}

function MenuHarness({
  align = "end",
  onSelect = () => {},
}: {
  align?: "start" | "end";
  onSelect?: (key: string) => void;
}) {
  return (
    <div data-testid="card">
      <Menu
        align={align}
        label="操作菜单"
        trigger={<button type="button">更多</button>}
        items={makeItems(onSelect)}
      />
      <button type="button">卡片内其它按钮</button>
    </div>
  );
}

async function openMenu() {
  await userEvent.click(screen.getByRole("button", { name: "更多" }));
  return screen.getByRole("menu", { name: "操作菜单" });
}

async function expectMenuClosed() {
  await waitFor(() => expect(screen.queryByRole("menu", { name: "操作菜单" })).toBeNull());
}

describe("Menu portal 浮层：定位与 DOM 归属", () => {
  it("面板 portal 到 body、不在卡片 DOM 内；fixed 定位、层级高于 Sheet/Dialog；aria 保持", async () => {
    render(<MenuHarness />);
    const trigger = screen.getByRole("button", { name: "更多" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");

    const menu = await openMenu();

    // 不在卡片/触发器 wrapper 里，而是挂在 body 下
    expect(screen.getByTestId("card").contains(menu)).toBe(false);
    expect(trigger.parentElement?.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);

    // fixed 定位与视口层级：Sheet/Dialog 是 z-50，Header 是 z-30
    expect(menu.style.position).toBe("fixed");
    expect(Number(menu.style.zIndex)).toBeGreaterThan(50);

    // 默认 align=end：面板右边贴触发器右边（500+32-200=332），下方 8px（100+24+8=132）
    expect(menu.style.left).toBe("332px");
    expect(menu.style.top).toBe("132px");

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    expect(menu.id).not.toBe("");
  });

  it("下方空间不足时自动向上翻转，菜单底边贴住触发器上方", async () => {
    triggerBox = { left: 500, top: 700, width: 32, height: 24 };
    render(<MenuHarness />);
    const menu = await openMenu();

    // 下方只剩 768-724-16=28px，上方 684px → 翻到上方：700-8-160=532
    expect(menu.style.top).toBe("532px");
    expect(menu.style.left).toBe("332px");
  });

  it("横向越界时夹在视口 8px 边距内", async () => {
    triggerBox = { left: 1000, top: 100, width: 20, height: 20 };
    render(<MenuHarness align="start" />);
    const menu = await openMenu();

    // align=start 时面板右边会到 1020+200=1220 → clamp 到 1024-8-200=816
    expect(menu.style.left).toBe("816px");
  });

  it("Popover portal 支持 align=start 与 side=top", async () => {
    triggerBox = { left: 500, top: 500, width: 32, height: 24 };
    render(
      <div data-testid="card">
        <Popover
          portal
          align="start"
          side="top"
          label="说明"
          trigger={<button type="button">打开</button>}
        >
          <div>内容</div>
        </Popover>
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: "打开" }));
    const panel = screen.getByRole("menu", { name: "说明" });

    expect(panel.style.position).toBe("fixed");
    expect(panel.style.left).toBe("500px");
    expect(panel.style.top).toBe("332px"); // 500 - 8 - 160
    expect(screen.getByTestId("card").contains(panel)).toBe(false);
  });

  it("Popover portal 支持 align=center 居中", async () => {
    triggerBox = { left: 500, top: 100, width: 32, height: 24 };
    render(
      <Popover portal align="center" label="说明" trigger={<button type="button">打开</button>}>
        <div>内容</div>
      </Popover>,
    );
    await userEvent.click(screen.getByRole("button", { name: "打开" }));
    const panel = screen.getByRole("menu", { name: "说明" });

    // 触发器中线 516，面板宽 200 → left=416
    expect(panel.style.left).toBe("416px");
  });

  it("面板超出视口时限制 maxHeight/maxWidth，允许内部滚动且不出血", async () => {
    setViewport(150, 300);
    panelBox = { left: 0, top: 0, width: 200, height: 400 };
    render(<MenuHarness />);
    const menu = await openMenu();

    expect(menu.style.maxWidth).toBe("134px"); // 150 - 8*2
    expect(menu.style.left).toBe("8px");
    expect(menu.style.maxHeight).toBe("284px"); // 300 - 8*2
    expect(menu.style.overflowY).toBe("auto");
    expect(menu.style.top).toBe("8px");
  });
});

describe("Menu portal 浮层：滚动/resize 重定位", () => {
  it("列表滚动时贴着触发器移动；窗口变矮时重新计算并翻转", async () => {
    render(<MenuHarness />);
    const menu = await openMenu();
    expect(menu.style.top).toBe("132px");

    // 列表内部滚动：触发器上移 40px（scroll 不冒泡，靠捕获阶段监听）
    triggerBox = { ...triggerBox, top: 60 };
    fireEvent.scroll(screen.getByTestId("card"));
    expect(menu.style.top).toBe("92px"); // 60 + 24 + 8

    // 窗口变矮：下方只剩 60px，上方 284px → 翻到上方，贴住触发器上边
    setViewport(1024, 400);
    triggerBox = { ...triggerBox, top: 300 };
    fireEvent(window, new Event("resize"));
    expect(menu.style.top).toBe("132px"); // 300 - 8 - 160
  });
});

describe("Menu portal 浮层：关闭与焦点", () => {
  it("点击菜单项触发回调并关闭菜单，aria-expanded 归位", async () => {
    const onSelect = vi.fn();
    render(<MenuHarness onSelect={onSelect} />);
    const trigger = screen.getByRole("button", { name: "更多" });
    await openMenu();

    await userEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(onSelect).toHaveBeenCalledWith("delete");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expectMenuClosed();
  });

  it("点击 portal 面板内部不关闭；点击卡片空白与页面其它按钮会关闭", async () => {
    const onSelect = vi.fn();
    render(<MenuHarness onSelect={onSelect} />);
    const trigger = screen.getByRole("button", { name: "更多" });

    const menu = await openMenu();
    // 面板内（非菜单项）点击：不能把 portal 面板误判为「外部」
    await userEvent.click(menu);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(onSelect).not.toHaveBeenCalled();

    // 点击原卡片空白处 → 关闭
    await userEvent.click(screen.getByTestId("card"));
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expectMenuClosed();

    // 点击页面其它按钮 → 关闭
    await openMenu();
    await userEvent.click(screen.getByRole("button", { name: "卡片内其它按钮" }));
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expectMenuClosed();

    // 点击 body 空白 → 关闭
    await openMenu();
    await userEvent.click(document.body);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expectMenuClosed();
  });

  it("打开后焦点落在第一个可用菜单项；Esc 关闭并把焦点还给触发按钮", async () => {
    render(<MenuHarness />);
    const trigger = screen.getByRole("button", { name: "更多" });
    const menu = await openMenu();

    expect(screen.getByRole("menuitem", { name: "完成" })).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expectMenuClosed();
    expect(menu).not.toBeInTheDocument();
  });

  it("Tab 关闭菜单并把焦点还给触发按钮，而不是掉到 body 末尾", async () => {
    render(<MenuHarness />);
    const trigger = screen.getByRole("button", { name: "更多" });
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "完成" })).toHaveFocus();

    await userEvent.keyboard("{Tab}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expectMenuClosed();
  });

  it("方向键循环、Home/End 跳到首尾，并跳过禁用项", async () => {
    render(
      <Menu
        label="操作菜单"
        trigger={<button type="button">更多</button>}
        items={[
          { key: "blocked", label: "暂不可用", disabled: true, onSelect: () => {} },
          { key: "a", label: "甲", onSelect: () => {} },
          { key: "b", label: "乙", onSelect: () => {} },
          { key: "c", label: "丙", onSelect: () => {} },
        ]}
      />,
    );
    await openMenu();

    const a = screen.getByRole("menuitem", { name: "甲" });
    const b = screen.getByRole("menuitem", { name: "乙" });
    const c = screen.getByRole("menuitem", { name: "丙" });
    // 第一个可用项（禁用项被跳过）
    expect(a).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    expect(b).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(c).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(a).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(c).toHaveFocus();

    await userEvent.keyboard("{Home}");
    expect(a).toHaveFocus();
    await userEvent.keyboard("{End}");
    expect(c).toHaveFocus();
  });
});

describe("Sheet 内嵌 Menu：Esc 只关菜单，焦点不丢", () => {
  function SheetWithMenu() {
    const [open, setOpen] = useState(true);
    return (
      <Sheet open={open} onOpenChange={setOpen} title="工作项" side="right">
        <div data-testid="sheet-card">
          <Menu
            label="操作菜单"
            trigger={<button type="button">更多</button>}
            items={makeItems()}
          />
        </div>
      </Sheet>
    );
  }

  it("第一次 Esc 关菜单并把焦点还给触发器，抽屉保持打开；再按 Esc 才关抽屉", async () => {
    render(<SheetWithMenu />);
    const trigger = screen.getByRole("button", { name: "更多" });
    await userEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "操作菜单" });
    expect(menu.parentElement).toBe(document.body);
    expect(screen.getByRole("menuitem", { name: "完成" })).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    await expectMenuClosed();
    expect(screen.getByRole("dialog", { name: "工作项" })).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "工作项" })).not.toBeInTheDocument(),
    );
  });
});

describe("非 portal Popover：默认行为保持不变", () => {
  it("Menu 传入 portal={false} 时退回卡片内 absolute 面板，不自动聚焦菜单项", async () => {
    render(
      <div data-testid="card">
        <Menu
          portal={false}
          label="操作菜单"
          trigger={<button type="button">更多</button>}
          items={makeItems()}
        />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "更多" });
    await userEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "操作菜单" });

    expect(screen.getByTestId("card").contains(menu)).toBe(true);
    expect(menu.style.position).not.toBe("fixed");
    expect(trigger).toHaveFocus();
  });

  it("仍以 absolute 挂在 wrapper 内，不抢焦点；Esc/外部点击/点击项关闭照旧", async () => {
    const onSelect = vi.fn();
    render(
      <div data-testid="card">
        <Popover align="start" label="说明" trigger={<button type="button">打开</button>}>
          {(close) => (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onSelect();
                close();
              }}
            >
              选项
            </button>
          )}
        </Popover>
        <button type="button">外部</button>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "打开" });

    await userEvent.click(trigger);
    const panel = screen.getByRole("menu", { name: "说明" });
    expect(panel.parentElement).toBe(trigger.parentElement);
    expect(screen.getByTestId("card").contains(panel)).toBe(true);
    expect(panel.style.position).not.toBe("fixed");
    expect(panel.className).toContain("absolute");
    expect(panel.className).toContain("z-40");
    // 非 portal 不自动聚焦菜单项（原有行为）
    expect(trigger).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole("menu", { name: "说明" })).toBeNull());

    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("button", { name: "外部" }));
    await waitFor(() => expect(screen.queryByRole("menu", { name: "说明" })).toBeNull());

    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("menuitem", { name: "选项" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menu", { name: "说明" })).toBeNull());
  });
});
