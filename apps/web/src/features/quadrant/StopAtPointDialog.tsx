import { useState } from "react";
import { AlertTriangle, MapPin } from "lucide-react";
import {
  arrivalMsForPoint,
  stopAtPoint,
  type MotionPatch,
  type PlanePoint,
  type Task,
} from "@detter/shared";
import { Button, Dialog } from "@detter/ui";
import { fromDatetimeLocalValue, toDatetimeLocalValue } from "./datetime-input";
import { formatAxisPosition, formatLocalMoment } from "./motion-view";

/**
 * 「在此设置中止点…」对话框。
 *
 * 从预测路线上右键打开：第一次设置时就把「到达该点的时间」摆在明面上，
 * 默认值是当前速度下预计到达时刻向上取整到分钟，可改。
 * 改早/改晚都由 stopAtPoint 重算速度，保证点仍在所选时刻停在点击的位置。
 */
export interface StopAtPointDialogProps {
  task: Task;
  point: PlanePoint;
  /** 默认时间：arrivalMsForPoint 向上取整到分钟，由调用方在打开时算好 */
  defaultAtMs: number;
  onClose: () => void;
  onConfirm: (task: Task, patch: MotionPatch) => Promise<void>;
}

export function StopAtPointDialog({
  task,
  point,
  defaultAtMs,
  onClose,
  onConfirm,
}: StopAtPointDialogProps) {
  const [nowAtOpen] = useState(() => Date.now());
  const [expectedAt] = useState(() => arrivalMsForPoint(task, point, nowAtOpen));
  const [value, setValue] = useState(() => toDatetimeLocalValue(defaultAtMs));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    const chosenMs = fromDatetimeLocalValue(value);
    if (chosenMs === null) {
      setError("请选择到达该点的时间。");
      return;
    }
    const nowMs = Date.now();
    const patch = stopAtPoint(task, point, chosenMs, nowMs);
    if (!patch) {
      setError("时间不合法：请选择晚于当前时刻的时间。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onConfirm(task, patch);
    } catch {
      setBusy(false);
      setError("保存失败，请重试。");
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title="设置中止点"
      description="点会朝这里移动，并在你选的时刻停在点击的位置。"
      size="sm"
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button size="sm" variant="primary" loading={busy} onClick={() => void confirm()}>
            设为中止点
          </Button>
        </>
      }
    >
      <div className="space-y-3.5" data-stop-dialog="">
        <div className="space-y-1 rounded-md bg-surface-sunken/70 px-3 py-2 text-caption text-ink-700">
          <p className="flex items-center gap-1.5">
            <MapPin className="size-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span>
              点击位置：
              <span className="tabular font-strong" data-stop-coordinate="">
                {formatAxisPosition(point.x, point.y)}
              </span>
            </span>
          </p>
          {expectedAt !== null && (
            <p className="text-ink-500" data-stop-expected="">
              按当前速度预计到达：{formatLocalMoment(expectedAt, nowAtOpen)}
              （默认时间已向上取整到分钟）
            </p>
          )}
        </div>

        <label className="block">
          <span className="mb-1 block text-micro text-ink-500">到达该点的时间</span>
          <input
            type="datetime-local"
            value={value}
            aria-label="到达该点的时间"
            data-stop-time-input=""
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
            className="h-9 w-full rounded-md border border-border-strong bg-surface-solid px-2.5 text-body text-ink-900 focus:border-accent focus-visible:outline-2 focus-visible:outline-accent/40"
          />
        </label>

        <p className="rounded-md bg-accent-soft/60 px-2.5 py-2 text-micro leading-4 text-ink-500">
          改时间会按新时间重算速度，仍停在你点的位置。
        </p>

        {error && (
          <p
            role="alert"
            data-stop-error=""
            className="flex items-center gap-1.5 text-caption text-danger-ink"
          >
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

export default StopAtPointDialog;
