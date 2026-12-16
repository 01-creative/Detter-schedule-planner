import { useEffect, useMemo, useState } from "react";
import { parseQuickCapture, type Goal } from "@detter/shared";
import { Button } from "@detter/ui";
import { formatWhen } from "@/lib/format";
import {
  appendRow,
  canSplitRow,
  mergeRowWithNext,
  normalizeRows,
  removeRow,
  splitRowAt,
  updateRow,
} from "./batch-edit";

/**
 * 多行粘贴预览（可编辑）。
 *
 * 剪贴板里常常是一整段清单，直接塞进输入框会被当成「一条」，然后用户要手动拆。
 * 这里先按 shared 的切分规则（编号 / 空行）拆成 N 条、逐条显示解析结果，
 * 确认后再批量落库 —— 批量写是不可逆的（尤其是粘贴进来 30 条的时候），
 * 所以必须先看一眼再按确定。
 *
 * 为什么预览要能改：自动切分只能猜。「一件事被拆成两条」「两件事没拆开」
 * 都发生过——如果这里不能改，用户只能先全存进去、再去收件箱一条条拆。
 * 所以每条都可以：
 *   - 直接改文字（textarea）
 *   - 拆成多条（按编号 / 空行，兜底按行）
 *   - 与下一条合并（一件事被拆开时）
 *   - 删除、追加
 *
 * 「拆成几条」与收件箱里的「按编号拆分」用的是同一个 `splitCaptureText`：
 * 粘贴时拆成什么样，事后手工拆也是什么样。
 */

export interface BatchPreviewProps {
  /** 切分后的文本块，每个一块 → 一条记录 */
  pieces: string[];
  goals: Goal[];
  busy: boolean;
  /** 传回用户改完之后的最终行 */
  onConfirm: (pieces: string[]) => void;
  onCancel: () => void;
}

export function BatchPreview({ pieces, goals, busy, onConfirm, onCancel }: BatchPreviewProps) {
  const [rows, setRows] = useState<string[]>(() => [...pieces]);

  // 新的粘贴会换一份 pieces：重置编辑状态（不要沿用上一次的修改）
  useEffect(() => {
    setRows([...pieces]);
  }, [pieces]);

  const parsedRows = useMemo(
    () =>
      rows.map((piece) =>
        parseQuickCapture(piece, {
          goals: goals.map((goal) => ({ id: goal.id, title: goal.title })),
        }),
      ),
    [rows, goals],
  );

  const finalRows = useMemo(() => normalizeRows(rows), [rows]);
  const canConfirm = finalRows.length > 0 && !busy;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-caption text-ink-700">
          切成 <span className="numeric font-strong text-ink-900">{rows.length}</span>{" "}
          条（可修改：拆错就合并，没拆开就拆分），确认后一起收进盒子
        </p>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button
            size="sm"
            onClick={() => onConfirm(finalRows)}
            loading={busy}
            disabled={!canConfirm}
          >
            全部保存
          </Button>
        </div>
      </div>

      <ul className="mt-2 max-h-[38vh] space-y-1.5 overflow-y-auto pr-1">
        {rows.map((row, index) => {
          const parsed = parsedRows[index];
          const summary = parsed
            ? [
                parsed.startAt
                  ? formatWhen({
                      startAt: parsed.startAt,
                      endAt: parsed.endAt,
                      allDay: parsed.allDay,
                    })
                  : null,
                parsed.tags.map((tag) => `#${tag}`).join(" "),
              ]
                .filter(Boolean)
                .join(" · ")
            : "";

          return (
            <li
              key={index}
              className="rounded-md bg-surface-sunken/50 px-2.5 py-1.5"
              data-batch-row={index}
            >
              <div className="flex items-start gap-2">
                <span className="numeric mt-1.5 w-5 shrink-0 text-micro text-ink-300">
                  {index + 1}
                </span>
                <textarea
                  value={row}
                  aria-label={`第 ${index + 1} 条内容`}
                  rows={Math.max(1, Math.min(4, row.split("\n").length))}
                  onChange={(event) => setRows(updateRow(rows, index, event.target.value))}
                  className="min-h-[26px] min-w-0 flex-1 resize-y rounded border border-transparent bg-transparent px-1 text-caption text-ink-900 outline-none placeholder:text-ink-300 hover:border-border focus:border-accent focus:bg-surface-solid"
                  placeholder="这一条的内容…"
                />
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setRows(splitRowAt(rows, index))}
                    disabled={!canSplitRow(row)}
                    aria-label={`拆分第 ${index + 1} 条`}
                    className="rounded px-1.5 py-0.5 text-micro text-ink-500 transition-colors hover:bg-surface-sunken hover:text-ink-900 disabled:opacity-30"
                  >
                    拆分
                  </button>
                  <button
                    type="button"
                    onClick={() => setRows(mergeRowWithNext(rows, index))}
                    disabled={index >= rows.length - 1}
                    aria-label={`合并第 ${index + 1} 条与下一条`}
                    className="rounded px-1.5 py-0.5 text-micro text-ink-500 transition-colors hover:bg-surface-sunken hover:text-ink-900 disabled:opacity-30"
                  >
                    合并下一条
                  </button>
                  <button
                    type="button"
                    onClick={() => setRows(removeRow(rows, index))}
                    aria-label={`删除第 ${index + 1} 条`}
                    className="rounded px-1.5 py-0.5 text-micro text-ink-400 transition-colors hover:bg-danger-soft hover:text-danger-ink"
                  >
                    删除
                  </button>
                </div>
              </div>
              {summary && <p className="mt-0.5 pl-7 text-micro text-ink-500">{summary}</p>}
            </li>
          );
        })}
      </ul>

      <div className="mt-1.5">
        <button
          type="button"
          onClick={() => setRows(appendRow(rows))}
          className="rounded px-2 py-1 text-micro text-ink-500 transition-colors hover:bg-surface-sunken hover:text-ink-900"
        >
          ＋ 添加一条
        </button>
      </div>
    </div>
  );
}
