/**
 * 任务的人类可读编号：T-1、T-2 …
 *
 * 编号由服务端分配（见 shared TaskSchema.seq 与 0008 迁移），客户端只负责显示。
 * seq 为 0 表示「离线新建、还没同步到服务端」——显示 T-? 而不是假装有号，
 * 免得用户对着一个不存在的编号跟 AI 说话。
 */
export function taskNumber(task: { seq?: number | null }): string {
  const seq = Number(task.seq ?? 0);
  return seq > 0 ? `T-${seq}` : "T-?";
}

/** 给列表/表单用：编号 + 标题；没有编号时只给标题（不把 T-? 当正名）。 */
export function taskHeading(task: { title: string; seq?: number | null }): string {
  const seq = Number(task.seq ?? 0);
  return seq > 0 ? `T-${seq} ${task.title}` : task.title;
}
