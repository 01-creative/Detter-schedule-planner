import { useEffect, useState } from "react";
import type { MindNode } from "@detter/shared";
import { Button, Dialog, Input, Textarea, useToast } from "@detter/ui";
import { patchNode } from "./mindmap-actions";

/**
 * 节点备注与计划用时。
 *
 * 备注只在卡片底部显示一行预览；计划用时按小时输入、以分钟（estimateMin）落库，
 * 与 Task.estimateMin 使用同一单位，后续统计/汇总可以直接复用。
 */
export function NodeDetailsDialog({
  node,
  onClose,
}: {
  node: MindNode | null;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [notes, setNotes] = useState("");
  const [hours, setHours] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!node) return;
    setNotes(node.notes ?? "");
    setHours(node.estimateMin ? String(Math.round((node.estimateMin / 60) * 100) / 100) : "");
    setError(null);
    setSaving(false);
  }, [node]);

  const save = async () => {
    if (!node || saving) return;
    let estimateMin: number | null = null;
    if (hours.trim().length > 0) {
      const value = Number(hours);
      if (!Number.isFinite(value) || value < 0 || value > 1666) {
        setError("计划用时请填 0–1666 之间的小时数（可留空）。");
        return;
      }
      estimateMin = Math.round(value * 60);
      if (estimateMin === 0) estimateMin = null;
    }
    setSaving(true);
    try {
      await patchNode(node, { notes: notes.trim(), estimateMin });
      toast({ title: "节点信息已保存", tone: "success" });
      onClose();
    } catch {
      setError("保存失败，请稍后再试。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={Boolean(node)}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      title="节点备注与计划用时"
      description={node ? `节点：${node.text || "未命名"}` : undefined}
      size="md"
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button size="sm" variant="primary" loading={saving} onClick={() => void save()}>
            保存
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <label className="block space-y-1">
          <span className="block text-caption text-ink-700">备注</span>
          <Textarea
            value={notes}
            onChange={(event) => {
              setNotes(event.target.value);
              if (error) setError(null);
            }}
            rows={5}
            maxLength={4000}
            placeholder="这个节点的背景、细节、链接或下一步…"
            aria-label="节点备注"
            disabled={saving}
          />
        </label>
        <label className="block space-y-1">
          <span className="block text-caption text-ink-700">计划用时（小时，可选）</span>
          <Input
            type="number"
            inputMode="decimal"
            min={0}
            max={1666}
            step={0.25}
            value={hours}
            onChange={(event) => {
              setHours(event.target.value);
              if (error) setError(null);
            }}
            placeholder="例如 2 或 1.5"
            aria-label="计划用时（小时）"
            disabled={saving}
          />
          <span className="block text-micro text-ink-300">
            留空表示未估算；保存后会以分钟记录，卡片上显示为小时数。
          </span>
        </label>
        {error && (
          <p
            role="alert"
            className="rounded-md bg-danger-soft px-2.5 py-2 text-caption text-danger-ink"
          >
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
