import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity,
  CalendarClock,
  Check,
  Circle,
  Eye,
  ListChecks,
  Plus,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { Course, Goal, PlaneRuleAnchor, Quadrant, Task } from "@detter/shared";
import {
  QUADRANT_META,
  QUADRANT_ORDER,
  clearMotion,
  endOfDay,
  releaseStop,
  shortId,
  startOfDay,
} from "@detter/shared";
import { Badge, Button, DateTimeField, Input, Sheet, Switch, Textarea, cn } from "@detter/ui";
import { formatClock, formatDateLabel, formatRelative } from "@/lib/format";
import { getPlaneVisibility, hasPlaneWindow } from "@/features/goals/work-items";
import { TagField } from "./TagField";
import { taskNumber } from "@/lib/task-label";
import { fromDatetimeLocalValue, toDatetimeLocalValue } from "./datetime-input";
import { buildMotionDetail } from "./motion-view";
import { MotionEditorDialog } from "./MotionEditorDialog";

/**
 * 任务详情面板。
 *
 * 单击卡片打开；桌面从右侧滑出，窄屏从底部升起（同一个 Sheet 组件，换 side）。
 * 所有字段都是「改了就算数」：文本 500ms 防抖落库，选择类立即落库；
 * 关闭面板前会 flush 一次，避免最后 0.4 秒的字丢掉。
 */
export interface TaskDetailPanelProps {
  task: Task | null;
  goals: Goal[];
  /** 课程用于两件事：解析 `course:<id>` 绑定、给圆点/卡片上色 */
  courses: Course[];
  side: "bottom" | "right";
  /** 平面时钟（有运动任务时每秒刷新）；不传则每次渲染取 Date.now() */
  now?: number;
  /** 运动点此刻所在象限（按有效位置算）；不传则用 task.quadrant */
  effectiveQuadrant?: Quadrant | null;
  onClose: () => void;
  onPatch: (task: Task, patch: Partial<Task>) => void;
  onToggleDone: (task: Task) => void;
  onMoveQuadrant: (task: Task, quadrant: Quadrant) => void;
  onRequestDelete: (task: Task) => void;
}

const FIELD =
  "h-9 w-full rounded-md border border-border-strong bg-surface-solid px-2.5 text-body text-ink-900 placeholder:text-ink-300 focus:border-accent focus-visible:outline-2 focus-visible:outline-accent/40";

function parseEstimateHours(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 1666) return "invalid";
  const minutes = Math.round(value * 60);
  return minutes === 0 ? null : minutes;
}

type TimeKey = "startAt" | "endAt" | "dueAt";

type PlaneMode = "always" | "absolute" | "relative";

const SHOW_ANCHORS: Array<{ value: PlaneRuleAnchor; label: string }> = [
  { value: "occurrence", label: "日程当天（重复按每次）" },
  { value: "start", label: "开始时间（首次）" },
  { value: "due", label: "截止时间" },
  { value: "created", label: "创建时间" },
];

const HIDE_ANCHORS: Array<{ value: PlaneRuleAnchor; label: string }> = [
  { value: "occurrence", label: "日程当天（重复按每次）" },
  { value: "start", label: "开始时间" },
  { value: "due", label: "截止时间" },
  { value: "completed", label: "完成时间" },
];

function planeMode(value: number | null | undefined, rule: unknown): PlaneMode {
  if (typeof value === "number") return "absolute";
  if (rule) return "relative";
  return "always";
}

function defaultRuleAnchor(task: Task): PlaneRuleAnchor {
  if (task.rrule && typeof task.startAt === "number") return "occurrence";
  if (typeof task.startAt === "number") return "start";
  if (typeof task.dueAt === "number") return "due";
  return "created";
}

function planeStateText(task: Task, now: number): string {
  const visibility = getPlaneVisibility(task, now);
  if (visibility.hidden) {
    switch (visibility.reason) {
      case "before-show":
        return visibility.showAt !== null
          ? `未到显示时间（${formatDateLabel(visibility.showAt)} ${formatClock(visibility.showAt)} 开始显示）`
          : "未到显示时间";
      case "after-hide":
        return visibility.hideAt !== null
          ? `已过隐藏时间（${formatDateLabel(visibility.hideAt)} ${formatClock(visibility.hideAt)} 隐藏）`
          : "已过隐藏时间";
      case "manual":
        return "已从平面隐藏";
      case "done-ttl":
        return "已完成满 24 小时，已自动隐藏";
      default:
        return "当前不在显示时间";
    }
  }
  if (!visibility.scheduled) return "当前显示在四象限";
  const parts: string[] = [];
  if (visibility.showAt !== null) {
    parts.push(`${formatDateLabel(visibility.showAt)} ${formatClock(visibility.showAt)} 显示`);
  }
  if (visibility.hideAt !== null) {
    parts.push(`${formatDateLabel(visibility.hideAt)} ${formatClock(visibility.hideAt)} 隐藏`);
  }
  return parts.length > 0 ? `当前显示中（${parts.join("，")}）` : "当前显示在四象限";
}

export function TaskDetailPanel({
  task,
  goals,
  courses,
  side,
  now = Date.now(),
  effectiveQuadrant = null,
  onClose,
  onPatch,
  onToggleDone,
  onMoveQuadrant,
  onRequestDelete,
}: TaskDetailPanelProps) {
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [estimateHours, setEstimateHours] = useState("");
  const [checkText, setCheckText] = useState("");
  /**
   * 时间字段的本地乐观值。
   *
   * 任务详情是「改了就算数」：onPatch 交给父级异步落库，再经 live query 回填；
   * 若三个时刻完全受控于 task prop，连点小时→分钟时下拉会短暂弹回旧值，
   * 第二次点选还可能读到旧的小时。这里先把用户刚选的时刻记在本地，
   * 父级回填后再与 prop 对齐（切换任务时清空）。
   */
  const [timeDraft, setTimeDraft] = useState<Partial<Record<TimeKey, number | null>>>({});
  const [motionOpen, setMotionOpen] = useState(false);
  const taskRef = useRef<Task | null>(task);
  taskRef.current = task;

  useEffect(() => {
    if (!task) return;
    setTitle(task.title);
    setNotes(task.notes);
    setEstimateHours(
      task.estimateMin && task.estimateMin > 0
        ? String(Math.round((task.estimateMin / 60) * 100) / 100)
        : "",
    );
    setCheckText("");
    setTimeDraft({});
    setMotionOpen(false);
    // 只在切换任务时重置草稿；任务本身被保存后不要覆盖用户正在输的内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id]);

  const patch = useCallback(
    (next: Partial<Task>) => {
      const current = taskRef.current;
      if (current) onPatch(current, next);
    },
    [onPatch],
  );

  /* 标题 / 备注：500ms 防抖，输入过程中不写库 */
  useEffect(() => {
    if (!task) return;
    const next = title.trim();
    if (!next || next === task.title) return;
    const timer = window.setTimeout(() => patch({ title: next }), 500);
    return () => window.clearTimeout(timer);
  }, [title, task, patch]);

  useEffect(() => {
    if (!task || notes === task.notes) return;
    const timer = window.setTimeout(() => patch({ notes }), 600);
    return () => window.clearTimeout(timer);
  }, [notes, task, patch]);

  const flush = useCallback(() => {
    const current = taskRef.current;
    if (!current) return;
    const next: Partial<Task> = {};
    const nextTitle = title.trim();
    if (nextTitle && nextTitle !== current.title) next.title = nextTitle;
    if (notes !== current.notes) next.notes = notes;
    const parsedEstimate = parseEstimateHours(estimateHours);
    if (parsedEstimate !== "invalid" && parsedEstimate !== current.estimateMin) {
      next.estimateMin = parsedEstimate;
    }
    if (Object.keys(next).length > 0) onPatch(current, next);
  }, [title, notes, estimateHours, onPatch]);

  const handleOpenChange = (open: boolean) => {
    if (open) return;
    flush();
    onClose();
  };

  if (!task) return null;
  const timeValue = (key: TimeKey) =>
    toDatetimeLocalValue(key in timeDraft ? (timeDraft[key] ?? null) : task[key]);
  const patchTime = (key: TimeKey, next: number | null) => {
    setTimeDraft((previous) => ({ ...previous, [key]: next }));
    patch({ [key]: next });
  };
  const done = task.status === "done";
  const activeGoals = goals.filter((goal) => goal.status === "active");
  const currentQuadrant = effectiveQuadrant ?? task.quadrant;
  const motion = buildMotionDetail(task, now);
  const showMotion = motion.moving || task.velocityStopAt !== null;
  const showMode = planeMode(task.planeShowFrom, task.planeShowRule);
  const hideMode = planeMode(task.planeHideAt, task.planeHideRule);
  const canDayShow =
    typeof task.startAt === "number" || typeof task.dueAt === "number" || Boolean(task.rrule);
  const changeShowMode = (mode: PlaneMode) => {
    if (mode === "always") {
      patch({ planeShowFrom: null, planeShowRule: null });
      return;
    }
    if (mode === "absolute") {
      patch({
        planeShowRule: null,
        planeShowFrom: task.planeShowFrom ?? startOfDay(now),
      });
      return;
    }
    patch({
      planeShowFrom: null,
      planeShowRule: task.planeShowRule ?? {
        anchor: defaultRuleAnchor(task),
        offsetDays: 0,
      },
    });
  };
  const changeHideMode = (mode: PlaneMode) => {
    if (mode === "always") {
      patch({ planeHideAt: null, planeHideRule: null });
      return;
    }
    if (mode === "absolute") {
      patch({ planeHideRule: null, planeHideAt: task.planeHideAt ?? endOfDay(now) });
      return;
    }
    patch({
      planeHideAt: null,
      planeHideRule: task.planeHideRule ?? {
        anchor: defaultRuleAnchor(task),
        offsetDays: 0,
      },
    });
  };

  return (
    <Sheet
      open
      onOpenChange={handleOpenChange}
      side={side}
      title={
        task
          ? Number(task.seq ?? 0) > 0
            ? `${taskNumber(task)} · 任务详情`
            : "任务详情"
          : "任务详情"
      }
      description="拖动圆点调整位置；双击圆点切换完成；在「运动矢量」里选方向和速度（桌面也可 Ctrl 拖圆点）。"
      footer={
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant={done ? "secondary" : "primary"}
            onClick={() => onToggleDone(task)}
            leftIcon={<Check className="size-3.5" aria-hidden="true" />}
          >
            {done ? "取消完成" : "标记完成"}
          </Button>
          <Button
            size="sm"
            variant="danger"
            className="ml-auto"
            onClick={() => onRequestDelete(task)}
            leftIcon={<Trash2 className="size-3.5" aria-hidden="true" />}
          >
            删除
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        <div>
          <Input
            value={title}
            aria-label="任务标题"
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => {
              const next = title.trim();
              if (next && next !== task.title) patch({ title: next });
            }}
            className="h-10 text-[15px] font-strong"
            maxLength={500}
          />
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-ink-300">
            <Badge tone={done ? "success" : "neutral"}>{done ? "已完成" : "进行中"}</Badge>
            <span>创建于 {formatRelative(task.createdAt)}</span>
            {task.completedAt !== null && <span>完成于 {formatDateLabel(task.completedAt)}</span>}
          </div>
        </div>

        <section aria-label="时间">
          <SectionTitle icon={<CalendarClock className="size-3.5" aria-hidden="true" />}>
            时间
          </SectionTitle>
          <div className="mt-2 flex items-center justify-between rounded-md bg-surface-sunken/60 px-2.5 py-1.5">
            <span className="text-caption text-ink-700">全天</span>
            <Switch
              checked={task.allDay}
              onCheckedChange={(checked) => patch({ allDay: checked })}
              label="全天任务"
            />
          </div>
          <div className="mt-2 grid grid-cols-1 gap-2">
            <Field label="开始" group>
              <DateTimeField
                value={timeValue("startAt")}
                label="开始时间"
                defaultTime="09:00"
                onChange={(next) => patchTime("startAt", fromDatetimeLocalValue(next))}
              />
            </Field>
            <Field label="结束" group>
              <DateTimeField
                value={timeValue("endAt")}
                label="结束时间"
                defaultTime="10:00"
                onChange={(next) => patchTime("endAt", fromDatetimeLocalValue(next))}
              />
            </Field>
            <Field label="截止" group>
              <DateTimeField
                value={timeValue("dueAt")}
                label="截止时间"
                defaultTime="23:59"
                onChange={(next) => patchTime("dueAt", fromDatetimeLocalValue(next))}
              />
            </Field>
            <Field label="计划用时（小时，可选）">
              <Input
                type="number"
                inputMode="decimal"
                min={0}
                max={1666}
                step={0.25}
                value={estimateHours}
                aria-label="计划用时（小时）"
                placeholder="例如 2 或 1.5"
                onChange={(event) => setEstimateHours(event.target.value)}
                onBlur={() => {
                  const parsed = parseEstimateHours(estimateHours);
                  if (parsed === "invalid") {
                    setEstimateHours(
                      task.estimateMin && task.estimateMin > 0
                        ? String(Math.round((task.estimateMin / 60) * 100) / 100)
                        : "",
                    );
                    return;
                  }
                  if (parsed !== task.estimateMin) patch({ estimateMin: parsed });
                }}
              />
            </Field>
          </div>
        </section>

        <section aria-label="平面显示时间">
          <SectionTitle icon={<Eye className="size-3.5" aria-hidden="true" />}>
            显示时间
          </SectionTitle>
          <p className="mt-1 text-micro text-ink-500">
            未到显示时间或已过隐藏时间，点会从四象限隐藏；右栏仍保留，可随时改回来。
          </p>
          <div className="mt-2 space-y-2.5 rounded-lg border border-border bg-surface-sunken/40 p-2.5">
            <div className="grid grid-cols-[2.5rem_minmax(0,1fr)] items-start gap-2">
              <span className="pt-1.5 text-caption text-ink-700">显示</span>
              <div className="space-y-1.5">
                <select
                  aria-label="显示方式"
                  value={showMode}
                  onChange={(event) => changeShowMode(event.target.value as PlaneMode)}
                  className={cn(FIELD, "h-8")}
                >
                  <option value="always">始终显示</option>
                  <option value="absolute">指定时间</option>
                  <option value="relative">相对日期</option>
                </select>
                {showMode === "absolute" && (
                  <DateTimeField
                    value={toDatetimeLocalValue(task.planeShowFrom)}
                    label="开始显示时间"
                    defaultTime="00:00"
                    onChange={(next) =>
                      patch({ planeShowFrom: fromDatetimeLocalValue(next), planeShowRule: null })
                    }
                  />
                )}
                {showMode === "relative" && task.planeShowRule && (
                  <div className="flex items-center gap-1.5">
                    <select
                      aria-label="显示锚点"
                      value={task.planeShowRule.anchor}
                      onChange={(event) =>
                        patch({
                          planeShowRule: {
                            ...task.planeShowRule!,
                            anchor: event.target.value as PlaneRuleAnchor,
                          },
                        })
                      }
                      className={cn(FIELD, "h-8 min-w-0 flex-1")}
                    >
                      {SHOW_ANCHORS.map((anchor) => (
                        <option key={anchor.value} value={anchor.value}>
                          {anchor.label}
                        </option>
                      ))}
                    </select>
                    <Input
                      type="number"
                      aria-label="显示偏移天数"
                      value={task.planeShowRule.offsetDays}
                      min={-3650}
                      max={3650}
                      step={1}
                      className="h-8 w-20"
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (!Number.isFinite(value) || !task.planeShowRule) return;
                        patch({
                          planeShowRule: {
                            ...task.planeShowRule,
                            offsetDays: Math.max(-3650, Math.min(3650, Math.trunc(value))),
                          },
                        });
                      }}
                    />
                    <span className="shrink-0 text-micro text-ink-500">天</span>
                  </div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-[2.5rem_minmax(0,1fr)] items-start gap-2">
              <span className="pt-1.5 text-caption text-ink-700">隐藏</span>
              <div className="space-y-1.5">
                <select
                  aria-label="隐藏方式"
                  value={hideMode}
                  onChange={(event) => changeHideMode(event.target.value as PlaneMode)}
                  className={cn(FIELD, "h-8")}
                >
                  <option value="always">不隐藏</option>
                  <option value="absolute">指定时间</option>
                  <option value="relative">相对日期</option>
                </select>
                {hideMode === "absolute" && (
                  <DateTimeField
                    value={toDatetimeLocalValue(task.planeHideAt)}
                    label="隐藏开始时间"
                    defaultTime="23:59"
                    onChange={(next) =>
                      patch({ planeHideAt: fromDatetimeLocalValue(next), planeHideRule: null })
                    }
                  />
                )}
                {hideMode === "relative" && task.planeHideRule && (
                  <div className="flex items-center gap-1.5">
                    <select
                      aria-label="隐藏锚点"
                      value={task.planeHideRule.anchor}
                      onChange={(event) =>
                        patch({
                          planeHideRule: {
                            ...task.planeHideRule!,
                            anchor: event.target.value as PlaneRuleAnchor,
                          },
                        })
                      }
                      className={cn(FIELD, "h-8 min-w-0 flex-1")}
                    >
                      {HIDE_ANCHORS.map((anchor) => (
                        <option key={anchor.value} value={anchor.value}>
                          {anchor.label}
                        </option>
                      ))}
                    </select>
                    <Input
                      type="number"
                      aria-label="隐藏偏移天数"
                      value={task.planeHideRule.offsetDays}
                      min={-3650}
                      max={3650}
                      step={1}
                      className="h-8 w-20"
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (!Number.isFinite(value) || !task.planeHideRule) return;
                        patch({
                          planeHideRule: {
                            ...task.planeHideRule,
                            offsetDays: Math.max(-3650, Math.min(3650, Math.trunc(value))),
                          },
                        });
                      }}
                    />
                    <span className="shrink-0 text-micro text-ink-500">天</span>
                  </div>
                )}
              </div>
            </div>

            <p className="text-micro text-ink-500">
              相对日期：负数为提前，正数为延后；隐藏按锚点当天结束计算。
            </p>

            <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={!canDayShow}
                title={
                  canDayShow ? "开始/截止当天 00:00 显示，当天结束后隐藏" : "先设置开始或截止时间"
                }
                onClick={() =>
                  patch({
                    planeShowFrom: null,
                    planeShowRule: { anchor: "occurrence", offsetDays: 0 },
                    planeHideAt: null,
                    planeHideRule: { anchor: "occurrence", offsetDays: 0 },
                  })
                }
              >
                当天显示
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!hasPlaneWindow(task)}
                onClick={() =>
                  patch({
                    planeShowFrom: null,
                    planeShowRule: null,
                    planeHideAt: null,
                    planeHideRule: null,
                  })
                }
              >
                清除
              </Button>
              <span className="text-micro text-ink-500" data-plane-window-state="">
                {planeStateText(task, now)}
              </span>
            </div>
          </div>
        </section>

        <section aria-label="备注">
          <SectionTitle>备注</SectionTitle>
          <Textarea
            value={notes}
            aria-label="任务备注"
            rows={3}
            placeholder="补充上下文、链接、下一步…"
            onChange={(event) => setNotes(event.target.value)}
            onBlur={() => {
              if (notes !== task.notes) patch({ notes });
            }}
            className="mt-2 text-body"
          />
        </section>

        <section aria-label="分类">
          <SectionTitle>象限</SectionTitle>
          <div className="mt-2 grid grid-cols-2 gap-1.5" role="group" aria-label="所在象限">
            {QUADRANT_ORDER.map((quadrant) => {
              const active = currentQuadrant === quadrant;
              return (
                <button
                  key={quadrant}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (!active) onMoveQuadrant(task, quadrant);
                  }}
                  className={cn(
                    "flex h-8 items-center gap-1.5 rounded-md border px-2 text-caption transition-colors duration-[var(--dur-1)]",
                    active
                      ? "border-transparent bg-surface-solid text-ink-900 shadow-1"
                      : "border-border bg-surface-sunken/50 text-ink-500 hover:text-ink-700",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: `var(--q${quadrant}-accent)` }}
                  />
                  <span className="truncate">
                    Q{quadrant} {QUADRANT_META[quadrant].short}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-3">
            <Field label="目标">
              <select
                value={task.goalId ?? ""}
                aria-label="关联目标"
                onChange={(event) => patch({ goalId: event.target.value || null })}
                className={FIELD}
              >
                <option value="">不关联目标</option>
                {activeGoals.map((goal) => (
                  <option key={goal.id} value={goal.id}>
                    {goal.title}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <div className="mt-3">
            <Field label="标签 / 课程">
              {/*
                用 TagField 而不是裸输入框：课程绑定在数据里是 `course:<id>` 标签，
                直接把那串 uuid 甩给用户等于让人背主键。这里打「概统」就能联想。
              */}
              <TagField
                tags={task.tags}
                courses={courses}
                onChange={(next) => patch({ tags: next })}
              />
            </Field>
          </div>
        </section>

        <section aria-label="清单">
          <SectionTitle icon={<ListChecks className="size-3.5" aria-hidden="true" />}>
            清单
          </SectionTitle>
          <ul className="mt-2 space-y-1">
            {task.checklist.map((item) => (
              <li key={item.id} className="group flex items-center gap-2 rounded-md px-1 py-1">
                <button
                  type="button"
                  aria-label={item.done ? `取消完成「${item.text}」` : `完成「${item.text}」`}
                  aria-pressed={item.done}
                  onClick={() =>
                    patch({
                      checklist: task.checklist.map((entry) =>
                        entry.id === item.id ? { ...entry, done: !entry.done } : entry,
                      ),
                    })
                  }
                  className={cn(
                    "inline-flex size-4 shrink-0 items-center justify-center rounded-full border",
                    item.done
                      ? "border-transparent bg-success text-on-accent"
                      : "border-border-strong text-transparent hover:border-accent",
                  )}
                >
                  <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
                </button>
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-caption",
                    item.done ? "text-ink-300 line-through" : "text-ink-700",
                  )}
                >
                  {item.text}
                </span>
                <button
                  type="button"
                  aria-label={`删除清单项「${item.text}」`}
                  onClick={() =>
                    patch({ checklist: task.checklist.filter((entry) => entry.id !== item.id) })
                  }
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded text-ink-300 opacity-0 hover:bg-surface-sunken hover:text-ink-700 group-hover:opacity-100"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <form
            className="mt-1.5 flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              const text = checkText.trim();
              if (!text) return;
              patch({
                checklist: [...task.checklist, { id: shortId(8), text, done: false }],
              });
              setCheckText("");
            }}
          >
            <Plus className="size-3.5 shrink-0 text-ink-300" aria-hidden="true" />
            <input
              value={checkText}
              aria-label="新增清单项"
              placeholder="加一步"
              onChange={(event) => setCheckText(event.target.value)}
              className="h-7 min-w-0 flex-1 bg-transparent text-caption text-ink-900 outline-none placeholder:text-ink-300"
            />
            {checkText.trim() && (
              <Button size="sm" variant="ghost" type="submit">
                添加
              </Button>
            )}
          </form>
          {task.checklist.length === 0 && (
            <p className="mt-1 text-micro text-ink-300">把任务拆成几小步，开始就没那么难。</p>
          )}
        </section>

        <section aria-label="运动矢量" data-motion-section="">
          <div className="flex items-center justify-between gap-2">
            <SectionTitle icon={<Activity className="size-3.5" aria-hidden="true" />}>
              运动矢量
            </SectionTitle>
            <Button
              size="sm"
              variant="secondary"
              data-motion-edit=""
              onClick={() => setMotionOpen(true)}
              leftIcon={<Activity className="size-3.5" aria-hidden="true" />}
            >
              {showMotion ? "调整矢量" : "设置矢量"}
            </Button>
          </div>
          {showMotion ? (
            <div className="mt-2 space-y-2.5 rounded-lg border border-border bg-surface-sunken/40 p-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <span
                  data-motion-status={
                    motion.active ? "moving" : motion.stop?.reached ? "stopped" : "still"
                  }
                >
                  <Badge tone={motion.active ? "accent" : "neutral"} dot>
                    {motion.active ? "运动中" : motion.stop?.reached ? "已停止" : "静止"}
                  </Badge>
                </span>
                <span className="text-caption text-ink-700" data-motion-speed="">
                  {motion.speedLine}
                </span>
              </div>

              <p className="flex flex-wrap items-baseline gap-x-2 text-caption text-ink-700">
                <span className="text-micro text-ink-500">方向</span>
                <span data-motion-direction="">{motion.directionLine}</span>
              </p>

              <div>
                <p className="text-micro text-ink-500">未来关键节点</p>
                {motion.milestones.length > 0 ? (
                  <ul className="mt-1 space-y-1" data-motion-milestones="">
                    {motion.milestones.map((milestone) => (
                      <li
                        key={milestone.key}
                        data-milestone-row={milestone.minutes}
                        className="flex items-baseline justify-between gap-2 text-caption text-ink-700"
                      >
                        <span>{milestone.label}</span>
                        <span className="tabular text-ink-500">{milestone.target}</span>
                      </li>
                    ))}
                  </ul>
                ) : motion.milestonesHint ? (
                  <p className="mt-1 text-caption text-ink-500" data-motion-empty="">
                    {motion.milestonesHint}
                  </p>
                ) : null}
              </div>

              {motion.stop && (
                <p
                  className="flex items-start gap-1.5 rounded-md bg-surface-solid px-2.5 py-1.5 text-caption text-ink-700"
                  data-motion-stop-line=""
                >
                  <Square
                    className="mt-1 size-2.5 shrink-0 fill-current text-accent"
                    aria-hidden="true"
                  />
                  <span>{motion.stop.line}</span>
                </p>
              )}
              {!motion.stop && motion.boundary && (
                <p className="text-micro text-ink-500" data-motion-boundary-line="">
                  {motion.boundary.text}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onPatch(task, clearMotion(task, Date.now()))}
                  leftIcon={<X className="size-3.5" aria-hidden="true" />}
                >
                  清除矢量
                </Button>
                {task.velocityStopAt !== null && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onPatch(task, releaseStop(task, Date.now()))}
                  >
                    取消中止点
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <p className="mt-2 rounded-lg border border-dashed border-border px-3 py-2.5 text-caption text-ink-500">
              让这个点随时间移动：点「设置矢量」选方向和速度。手机上也能用，不需要 Ctrl 拖拽。
            </p>
          )}
          <MotionEditorDialog
            task={task}
            open={motionOpen}
            now={now}
            onClose={() => setMotionOpen(false)}
            onApply={(patch) => {
              onPatch(task, patch);
              setMotionOpen(false);
            }}
          />
        </section>
      </div>
    </Sheet>
  );
}

function SectionTitle({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <h3 className="flex items-center gap-1.5 text-micro font-strong tracking-normal text-ink-500 uppercase">
      {icon ?? <Circle className="size-2 fill-current text-ink-300" aria-hidden="true" />}
      {children}
    </h3>
  );
}

function Field({
  label,
  children,
  group = false,
}: {
  label: string;
  children: ReactNode;
  /** 子节点是多个控件（日期 + 时刻 + 清除）时用 div 包，避免 label 同时关联多个表单控件 */
  group?: boolean;
}) {
  const Wrapper = group ? "div" : "label";
  return (
    <Wrapper className="block">
      <span className="mb-1 block text-micro text-ink-500">{label}</span>
      {children}
    </Wrapper>
  );
}

export default TaskDetailPanel;
