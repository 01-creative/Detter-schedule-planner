import { useEffect, useState } from "react";
import { Activity } from "lucide-react";
import type { Task } from "@detter/shared";
import { describeSpeed, hasMotion, motionSpeed, setMotion } from "@detter/shared";
import { Button, Dialog, cn } from "@detter/ui";
import { describeDirection, formatSpeedValue } from "./motion-view";

/**
 * 移动端也能用的运动矢量设置。
 *
 * 桌面端可以在平面里 Ctrl/⌘ + 拖圆点直接画矢量；手机没有 Ctrl、右键和 Shift，
 * 之前详情里的「运动矢量」区块又只在已经运动后才出现，导致移动端完全没有入口。
 * 这里用「方向八选一 + 速度五档」替代拖拽：一个对话框就能设好，也方便键盘用户。
 *
 * 方向沿用平面语义：右 = 更紧急，上 = 更重要；速度用「穿过平面需要多久」表达，
 * 比 0.0xx/h 的数字直观。确认时走 shared 的 setMotion：锚点固定在当前位置，
 * 旧中止点清除。
 */

export const MOTION_SHORT_DIRECTIONS = [
  "右",
  "右上",
  "上",
  "左上",
  "左",
  "左下",
  "下",
  "右下",
] as const;

/** 数学坐标角度：0° 向右，逆时针为正（与 describeDirection 的约定一致）。 */
export const MOTION_DIRECTION_ANGLES = [0, 45, 90, 135, 180, 225, 270, 315] as const;

export function directionVector(
  directionIndex: number,
  speedPerHour: number,
): { velocityX: number; velocityY: number } {
  const angle = (MOTION_DIRECTION_ANGLES[directionIndex] ?? 0) * (Math.PI / 180);
  const speed = Number.isFinite(speedPerHour) && speedPerHour > 0 ? speedPerHour : 0;
  const clean = (value: number) => (Math.abs(value) < 1e-12 ? 0 : value);
  return {
    velocityX: clean(Math.cos(angle) * speed),
    velocityY: clean(-Math.sin(angle) * speed),
  };
}

export interface MotionSpeedPreset {
  key: string;
  label: string;
  hint: string;
  speedPerHour: number;
}

export const MOTION_SPEED_PRESETS: readonly MotionSpeedPreset[] = [
  { key: "week", label: "很慢", hint: "约 7 天", speedPerHour: 1 / (7 * 24) },
  { key: "two-days", label: "慢", hint: "约 2 天", speedPerHour: 1 / 48 },
  { key: "half-day", label: "中", hint: "约 12 小时", speedPerHour: 1 / 12 },
  { key: "two-hours", label: "快", hint: "约 2 小时", speedPerHour: 0.5 },
  { key: "half-hour", label: "很快", hint: "约 30 分钟", speedPerHour: 2 },
];

export const DEFAULT_MOTION_DIRECTION = 1;
export const DEFAULT_MOTION_SPEED_INDEX = 1;

export const MOTION_DIRECTIONS = MOTION_SHORT_DIRECTIONS.map((short, index) => {
  const vector = directionVector(index, 1);
  const description = describeDirection(vector.velocityX, vector.velocityY);
  return {
    index,
    short,
    arrow: description.arrow,
    phrase: description.phrase,
    angleDeg: description.angleDeg ?? 0,
  };
});

/** 当前速度最接近哪一档；静止或非法值回落到默认档。 */
export function nearestSpeedPresetIndex(speedPerHour: number): number {
  if (!Number.isFinite(speedPerHour) || speedPerHour <= 0) return DEFAULT_MOTION_SPEED_INDEX;
  let best = DEFAULT_MOTION_SPEED_INDEX;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < MOTION_SPEED_PRESETS.length; index += 1) {
    const preset = MOTION_SPEED_PRESETS[index]!;
    const distance = Math.abs(Math.log(speedPerHour / preset.speedPerHour));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}

export function initialMotionSelection(task: Task): { direction: number; speedIndex: number } {
  if (!hasMotion(task)) {
    return { direction: DEFAULT_MOTION_DIRECTION, speedIndex: DEFAULT_MOTION_SPEED_INDEX };
  }
  return {
    direction: describeDirection(task.velocityX, task.velocityY).sector ?? DEFAULT_MOTION_DIRECTION,
    speedIndex: nearestSpeedPresetIndex(motionSpeed(task)),
  };
}

export interface MotionEditorDialogProps {
  task: Task;
  open: boolean;
  /** 平面时钟：与详情其它读数一致，确认时作为 velocityAt */
  now: number;
  onClose: () => void;
  onApply: (patch: ReturnType<typeof setMotion>) => void;
}

export function MotionEditorDialog({ task, open, now, onClose, onApply }: MotionEditorDialogProps) {
  const [direction, setDirection] = useState(DEFAULT_MOTION_DIRECTION);
  const [speedIndex, setSpeedIndex] = useState(DEFAULT_MOTION_SPEED_INDEX);

  /* 只在打开 / 换任务时初始化；详情里的平面时钟每秒刷新，不能把用户正在选的方向冲掉 */
  useEffect(() => {
    if (!open) return;
    const initial = initialMotionSelection(task);
    setDirection(initial.direction);
    setSpeedIndex(initial.speedIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, task.id]);

  const preset =
    MOTION_SPEED_PRESETS[speedIndex] ?? MOTION_SPEED_PRESETS[DEFAULT_MOTION_SPEED_INDEX]!;
  const vector = directionVector(direction, preset.speedPerHour);
  const moving = hasMotion(task);
  const directionInfo =
    MOTION_DIRECTIONS[direction] ?? MOTION_DIRECTIONS[DEFAULT_MOTION_DIRECTION]!;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={moving ? "调整运动矢量" : "设置运动矢量"}
      description="让这个点从现在位置出发，按方向和速度匀速移动；手机上也可以在这里设置。"
      size="sm"
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => onApply(setMotion(task, vector, now))}
            leftIcon={<Activity className="size-3.5" aria-hidden="true" />}
          >
            确认设置
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <p className="text-caption text-ink-700">方向</p>
          <div role="group" aria-label="运动方向" className="mt-1.5 grid grid-cols-4 gap-1.5">
            {MOTION_DIRECTIONS.map((item) => {
              const active = item.index === direction;
              return (
                <button
                  key={item.index}
                  type="button"
                  aria-label={`${item.short}（${item.phrase}）`}
                  aria-pressed={active}
                  onClick={() => setDirection(item.index)}
                  className={cn(
                    "flex h-12 flex-col items-center justify-center rounded-md border transition-colors duration-[var(--dur-1)]",
                    active
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border-strong bg-surface-solid text-ink-700 hover:bg-surface-sunken",
                  )}
                >
                  <span aria-hidden="true" className="text-body leading-5">
                    {item.arrow}
                  </span>
                  <span aria-hidden="true" className="text-micro leading-4">
                    {item.short}
                  </span>
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-caption text-ink-500" data-motion-editor-direction="">
            当前方向：{directionInfo.arrow} {directionInfo.phrase}
          </p>
        </div>

        <div>
          <p className="text-caption text-ink-700">速度</p>
          <div role="group" aria-label="运动速度" className="mt-1.5 grid grid-cols-2 gap-1.5">
            {MOTION_SPEED_PRESETS.map((item, index) => {
              const active = index === speedIndex;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-label={`${item.label}：${item.hint}穿过平面`}
                  aria-pressed={active}
                  onClick={() => setSpeedIndex(index)}
                  className={cn(
                    "flex h-11 flex-col items-center justify-center rounded-md border text-caption transition-colors duration-[var(--dur-1)]",
                    active
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border-strong bg-surface-solid text-ink-700 hover:bg-surface-sunken",
                  )}
                >
                  <span className="font-strong leading-4">{item.label}</span>
                  <span className="text-micro leading-4 opacity-80">{item.hint}</span>
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-caption text-ink-500" data-motion-editor-preview="">
            速度 {formatSpeedValue(preset.speedPerHour)}/h · {describeSpeed(preset.speedPerHour)}
          </p>
        </div>

        <p className="text-micro text-ink-300">
          从当前所在位置开始；确认后会替换原有矢量，并清除旧的中止点。设好后仍可在平面预测线上右键设中止点（桌面）。
        </p>
      </div>
    </Dialog>
  );
}

export default MotionEditorDialog;
