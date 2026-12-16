import { describe, expect, it } from "vitest";
import {
  appendRow,
  canSplitRow,
  mergeRowWithNext,
  normalizeRows,
  removeRow,
  splitRowAt,
  updateRow,
} from "../batch-edit";

/**
 * 批量导入预览的行编辑。
 *
 * 用户反馈的核心场景：
 *   - 系统把一件事拆成两条 → 用合并
 *   - 系统没把多件事拆开 → 用拆分
 *   - 文字识别有误 → 直接改
 * 这些操作都是纯函数，必须不丢内容、不越界。
 */
describe("batch-edit：预览行编辑", () => {
  it("合并下一条：用换行连接两条，条数减一", () => {
    expect(mergeRowWithNext(["明天交作业", "高数第三章"], 0)).toEqual(["明天交作业\n高数第三章"]);
    expect(mergeRowWithNext(["a", "b", "c"], 1)).toEqual(["a", "b\nc"]);
  });

  it("合并最后一条 / 越界时原样返回", () => {
    expect(mergeRowWithNext(["a", "b"], 1)).toEqual(["a", "b"]);
    expect(mergeRowWithNext(["a"], 5)).toEqual(["a"]);
  });

  it("拆分：按编号拆开并去掉编号", () => {
    expect(splitRowAt(["1. 买牛奶\n2. 明天交电费"], 0)).toEqual(["买牛奶", "明天交电费"]);
  });

  it("拆分：没有编号的多行按行拆开（兜底规则）", () => {
    expect(splitRowAt(["买牛奶\n明天交电费"], 0)).toEqual(["买牛奶", "明天交电费"]);
  });

  it("拆分：只有一行时原样返回（点了没反应但不报错）", () => {
    expect(splitRowAt(["就一件事"], 0)).toEqual(["就一件事"]);
    expect(canSplitRow("就一件事")).toBe(false);
    expect(canSplitRow("第一行\n第二行")).toBe(true);
  });

  it("改文字、删除、追加", () => {
    expect(updateRow(["a", "b"], 1, "b2")).toEqual(["a", "b2"]);
    expect(removeRow(["a", "b", "c"], 1)).toEqual(["a", "c"]);
    expect(appendRow(["a"])).toEqual(["a", ""]);
  });

  it("提交前清理：去空行、trim；全空返回空数组", () => {
    expect(normalizeRows(["  买牛奶 ", "", "  ", "交电费"])).toEqual(["买牛奶", "交电费"]);
    expect(normalizeRows(["", "   "])).toEqual([]);
  });
});
