import { splitCaptureText } from "@detter/shared";

/**
 * 批量导入（粘贴多行 → 预览 → 保存）的行编辑规则。
 *
 * 用户反馈：切分是自动的，切错了（一件事被拆成两条 / 多件事没拆开）时，
 * 导入阶段没有地方改。这里把「改行」的操作抽成纯函数：
 *   - 合并两条（一件事被拆开时）
 *   - 拆分一条（多件事粘在一起时）
 *   - 改文字 / 删除 / 新增
 *
 * 为什么拆一条要同时试两种规则：`splitCaptureText` 只按「编号 / 空行」切，
 * 无编号的多行是**故意**当一条的（见 nlp.ts 注释）。但用户手工点「拆分」时，
 * 最常见的就是「我这段没编号但其实是两件事」，所以再兜底按行拆。
 */

/** 把一行拆成多条；拆不出东西时原样返回（长度 1）。 */
export function splitRowAt(pieces: readonly string[], index: number): string[] {
  const target = pieces[index];
  if (target === undefined) return [...pieces];

  // 先按共享规则（编号 / 空行）切；切出多条就用它
  const byRule = splitCaptureText(target);
  let parts = byRule.length > 1 ? byRule : null;

  // 再兜底按行拆：无编号的多行在自动规则里是一条，但手动拆分时这正是用户想要的
  if (!parts) {
    const lines = target
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    parts = lines.length > 1 ? lines : null;
  }

  if (!parts) return [...pieces];
  return [...pieces.slice(0, index), ...parts, ...pieces.slice(index + 1)];
}

/** 把第 index 条与下一条合并成一条（用换行连接，保留两段原文）。 */
export function mergeRowWithNext(pieces: readonly string[], index: number): string[] {
  if (index < 0 || index >= pieces.length - 1) return [...pieces];
  const merged = `${pieces[index]!.trim()}\n${pieces[index + 1]!.trim()}`;
  return [...pieces.slice(0, index), merged, ...pieces.slice(index + 2)];
}

export function updateRow(pieces: readonly string[], index: number, text: string): string[] {
  if (index < 0 || index >= pieces.length) return [...pieces];
  return pieces.map((piece, i) => (i === index ? text : piece));
}

export function removeRow(pieces: readonly string[], index: number): string[] {
  if (index < 0 || index >= pieces.length) return [...pieces];
  return pieces.filter((_, i) => i !== index);
}

export function appendRow(pieces: readonly string[]): string[] {
  return [...pieces, ""];
}

/**
 * 提交前整理：去掉空行、trim；空列表返回空数组。
 * 不按 # 或编号再拆——用户在预览里看到的几条，保存的就是几条。
 */
export function normalizeRows(pieces: readonly string[]): string[] {
  return pieces.map((piece) => piece.trim()).filter((piece) => piece.length > 0);
}

/** 某一行还能不能拆分（用于按钮禁用态，避免点了没反应）。 */
export function canSplitRow(piece: string): boolean {
  const probe = [piece];
  return splitRowAt(probe, 0).length > 1;
}
