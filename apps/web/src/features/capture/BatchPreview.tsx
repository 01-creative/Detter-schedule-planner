import { useMemo } from "react";
import { parseQuickCapture, type Goal } from "@detter/shared";
import { Button } from "@detter/ui";
import { formatWhen } from "@/lib/format";

/**
 * 多行粘贴预览。
 *
 * 剪贴板里常常是一整段清单，直接塞进输入框会被当成「一条」，然后用户要手动拆。
 * 这里先按 shared 的切分规则（编号 / 空行）拆成 N 条、逐条显示解析结果，
 * 确认后再批量落库 —— 批量写是不可逆的（尤其是粘贴进来 30 条的时候），
 * 所以必须先看一眼再按确定。
 *
 * 「拆成几条」与收件箱里的「按编号拆分」用的是同一个 `splitCaptureText`：
 * 粘贴时拆成什么样，事后手工拆也是什么样。
 */

export interface BatchPreviewProps {
  /** 切分后的文本块，每个一块 → 一条记录 */
  pieces: string[];
  goals: Goal[];
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function BatchPreview({ pieces, goals, busy, onConfirm, onCancel }: BatchPreviewProps) {
  const rows = useMemo(
    () =>
      pieces.map((piece) => ({
        piece,
        parsed: parseQuickCapture(piece, {
          goals: goals.map((goal) => ({ id: goal.id, title: goal.title })),
        }),
      })),
    [pieces, goals],
  );

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-caption text-ink-700">
          按编号 / 空行切成{" "}
          <span className="numeric font-strong text-ink-900">{pieces.length}</span>{" "}
          条，确认后一起收进盒子
        </p>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button size="sm" onClick={onConfirm} loading={busy}>
            全部保存
          </Button>
        </div>
      </div>

      <ul className="mt-2 max-h-[38vh] space-y-1 overflow-y-auto pr-1">
        {rows.map((row, index) => {
          const summary = [
            row.parsed.startAt
              ? formatWhen({
                  startAt: row.parsed.startAt,
                  endAt: row.parsed.endAt,
                  allDay: row.parsed.allDay,
                })
              : null,
            row.parsed.tags.map((tag) => `#${tag}`).join(" "),
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <li
              key={`${index}-${row.piece}`}
              className="flex items-baseline gap-2 rounded-md bg-surface-sunken/50 px-2.5 py-1.5"
            >
              <span className="numeric w-5 shrink-0 text-micro text-ink-300">{index + 1}</span>
              <span className="min-w-0 flex-1 whitespace-pre-line text-caption text-ink-900">
                {row.piece}
              </span>
              {summary && <span className="shrink-0 text-micro text-ink-500">{summary}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
