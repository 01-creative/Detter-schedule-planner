import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Dialog, Sheet } from "@detter/ui";

/**
 * 弹层重渲染时不能抢走正在输入的焦点。
 *
 * 线上真实故障：任务详情里的标签输入框，在平面时钟（每秒）或同步（每 15 秒）
 * 引起父组件重渲染时被抢走焦点；blur 又把半截输入当成标签提交。
 * 根因是 Sheet/Dialog 的焦点 effect 把每次新建的内联 onOpenChange 放进依赖，
 * 于是每次重渲染都「还原焦点再聚焦第一个按钮」。这里用内联回调重渲染钉住回归。
 */

function SheetHarness({ tick }: { tick: number }) {
  return (
    <Sheet open onOpenChange={() => undefined} title={`标题 ${tick}`}>
      <input aria-label="标签输入" defaultValue="" />
    </Sheet>
  );
}

function DialogHarness({ tick }: { tick: number }) {
  return (
    <Dialog open onOpenChange={() => undefined} title={`对话框 ${tick}`}>
      <input aria-label="对话框输入" defaultValue="" />
    </Dialog>
  );
}

describe("Sheet / Dialog：父组件重渲染不打断输入焦点", () => {
  it("Sheet 打开后聚焦输入框，重渲染（内联 onOpenChange）后焦点仍在原输入框", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<SheetHarness tick={0} />);
    const input = screen.getByLabelText("标签输入");
    await user.click(input);
    expect(input).toHaveFocus();

    rerender(<SheetHarness tick={1} />);
    rerender(<SheetHarness tick={2} />);
    expect(input).toHaveFocus();
    expect(input).toBeVisible();
  });

  it("Dialog 打开后聚焦输入框，重渲染（内联 onOpenChange）后焦点仍在原输入框", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<DialogHarness tick={0} />);
    const input = screen.getByLabelText("对话框输入");
    await user.click(input);
    expect(input).toHaveFocus();

    rerender(<DialogHarness tick={1} />);
    rerender(<DialogHarness tick={2} />);
    expect(input).toHaveFocus();
  });
});
