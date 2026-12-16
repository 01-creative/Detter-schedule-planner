/**
 * 标签规范化（全站唯一规则）。
 *
 * 为什么要有这一层：标签会在很多入口被写入——任务详情里的 TagField、捕获面板的
 * 「加标签」、收件箱分诊、MCP / AI 的 create_task/update_task、同步推送……
 * 只要有一个入口没把用户输入的 `#` 剥掉，库里就会出现 `#作业` 而其他标签是 `作业`，
 * 搜索、联想、按标签匹配都会失配（用户看到的就是「##作业」且搜不到）。
 *
 * 规则：
 *   - 去掉首尾空白，再去掉**开头**的一个或多个 `#`（标签内部的 # 保留，如 C#）；
 *   - 空标签丢弃；
 *   - 去重保序。
 *
 * 放在 zod schema 的 transform 里（TaskSchema.tags），并同时在各输入入口做同样处理，
 * 这样旧数据/外部接口写进来的脏标签也会在解析时被清掉。
 */
export function normalizeTagList(input: readonly string[] | null | undefined): string[] {
  if (!input) return [];
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().replace(/^#+/, "").trim();
    if (!tag) continue;
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

/** 单个标签：用户输入的 `#作业` / `作业` 都归一成 `作业`；无效返回 null。 */
export function normalizeTag(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const tag = raw.trim().replace(/^#+/, "").trim();
  return tag.length > 0 ? tag : null;
}
