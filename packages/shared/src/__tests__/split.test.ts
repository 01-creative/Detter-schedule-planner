import { describe, expect, it } from "vitest";
import { matchLineMarker, splitCaptureText } from "../nlp";

/**
 * 多行粘贴的切分规则（用户反馈：「换行就被拆成两条」）。
 *
 * 这些用例锁定四条规则：
 *   1. 有编号 → 每个编号项一条，编号项内部的多行属于同一条；
 *   2. 无编号但有空行 → 每个段落一条；
 *   3. 既无编号也无空行 → 整段一条（不再按行拆）；
 *   4. 单行一条、纯空白零条。
 */

describe("splitCaptureText · 无编号", () => {
  it("单行 → 一条", () => {
    expect(splitCaptureText("买猫粮")).toEqual(["买猫粮"]);
  });

  it("纯空白 → 零条", () => {
    expect(splitCaptureText("   \n\t\n  ")).toEqual([]);
    expect(splitCaptureText("")).toEqual([]);
  });

  it("连续多行、无编号无空行 → 整段一条（核心：不再每行一条）", () => {
    expect(splitCaptureText("第一行\n第二行\n第三行")).toEqual(["第一行\n第二行\n第三行"]);
  });

  it("空行分段 → 每段一条，段内换行保留", () => {
    expect(splitCaptureText("第一段第一行\n第一段第二行\n\n第二段")).toEqual([
      "第一段第一行\n第一段第二行",
      "第二段",
    ]);
  });

  it("首尾空行与行尾空白被清掉，条内空行不留", () => {
    expect(splitCaptureText("\n\n  买牛奶  \n\n\n")).toEqual(["买牛奶"]);
  });

  it("CRLF 与 CR 换行等价处理", () => {
    expect(splitCaptureText("1. 交作业\r\n2. 开会")).toEqual(["交作业", "开会"]);
    expect(splitCaptureText("买牛奶\r交电费")).toEqual(["买牛奶\n交电费"]);
  });
});

describe("splitCaptureText · 阿拉伯编号", () => {
  it("1. / 2. → 两条，编号被剥掉", () => {
    expect(splitCaptureText("1. 交高数作业\n2. 交英语作业")).toEqual(["交高数作业", "交英语作业"]);
  });

  it("1、 / 2、 → 两条", () => {
    expect(splitCaptureText("1、交高数作业\n2、交英语作业")).toEqual(["交高数作业", "交英语作业"]);
  });

  it("1) / 2) → 两条", () => {
    expect(splitCaptureText("1) 交高数作业\n2) 交英语作业")).toEqual(["交高数作业", "交英语作业"]);
  });

  it("（1）（2） → 两条", () => {
    expect(splitCaptureText("（1）交作业\n（2）开会")).toEqual(["交作业", "开会"]);
  });

  it("缩进的编号也算（从文档/微信里复制常带前导空格）", () => {
    expect(splitCaptureText("  1. 交作业\n  2. 开会")).toEqual(["交作业", "开会"]);
  });

  it("小数不是编号：1.5 小时不会被切开", () => {
    expect(splitCaptureText("1.5 小时 复习线代\n再来一局")).toEqual([
      "1.5 小时 复习线代\n再来一局",
    ]);
  });
});

describe("splitCaptureText · 中文编号与项目符号", () => {
  it("一、二、三、 → 三条", () => {
    expect(splitCaptureText("一、交作业\n二、开会\n三、写周报")).toEqual([
      "交作业",
      "开会",
      "写周报",
    ]);
  });

  it("- 项目符号（后面有空格）→ 两条", () => {
    expect(splitCaptureText("- 买牛奶\n- 洗衣服")).toEqual(["买牛奶", "洗衣服"]);
  });

  it("• 项目符号（可以不带空格）→ 两条", () => {
    expect(splitCaptureText("•买牛奶\n•洗衣服")).toEqual(["买牛奶", "洗衣服"]);
  });

  it("* 项目符号 → 两条", () => {
    expect(splitCaptureText("* 买牛奶\n* 洗衣服")).toEqual(["买牛奶", "洗衣服"]);
  });

  it("「第1条」不是编号：整段一条", () => {
    expect(splitCaptureText("第1条 交作业\n第2条 开会")).toEqual(["第1条 交作业\n第2条 开会"]);
  });

  it("「-1 号开会」不是项目符号（连字符后没空格）", () => {
    expect(splitCaptureText("-1 号开会\n明天见")).toEqual(["-1 号开会\n明天见"]);
  });
});

describe("splitCaptureText · 编号项内部的多行", () => {
  it("编号项内部的普通多行属于同一条", () => {
    expect(splitCaptureText("1. 交作业\n   截止周五 17:00\n2. 开会\n   在教三")).toEqual([
      "交作业\n截止周五 17:00",
      "开会\n在教三",
    ]);
  });

  it("编号项之间的空行被忽略，不会切出空条目", () => {
    expect(splitCaptureText("1. 交作业\n\n2. 开会\n\n总结一下")).toEqual([
      "交作业",
      "开会",
      "总结一下",
    ]);
  });

  it("编号之前的引言单独成一条，不丢内容", () => {
    expect(splitCaptureText("本周事项如下：\n1. 交作业\n2. 开会")).toEqual([
      "本周事项如下：",
      "交作业",
      "开会",
    ]);
  });

  it("编号项内部再有编号 → 按更细的编号再切（扁平切分）", () => {
    expect(splitCaptureText("1. 交作业\n- 数学\n- 英语")).toEqual(["交作业", "数学", "英语"]);
  });
});

describe("splitCaptureText · 选项与解析衔接", () => {
  it("stripMarker=false 时保留编号原文", () => {
    expect(splitCaptureText("1. 交作业\n2. 开会", { stripMarker: false })).toEqual([
      "1. 交作业",
      "2. 开会",
    ]);
  });

  it("matchLineMarker 给出标记长度，供 UI 高亮/剥离", () => {
    expect(matchLineMarker("1. 交作业")).toBe(3);
    expect(matchLineMarker("一、交作业")).toBe(2);
    expect(matchLineMarker("买牛奶")).toBeNull();
    expect(matchLineMarker("1.5 小时")).toBeNull();
  });

  it("切出来的每条都能被解析器独立解析（时间/标签各归各的）", () => {
    const pieces = splitCaptureText(
      "1. 明天下午3点 交高数作业 #作业\n2. 周五 复习线代 #学习\n3. 买牛奶",
    );
    expect(pieces).toHaveLength(3);
    expect(pieces[0]).toBe("明天下午3点 交高数作业 #作业");
    expect(pieces[1]).toBe("周五 复习线代 #学习");
    expect(pieces[2]).toBe("买牛奶");
  });
});
