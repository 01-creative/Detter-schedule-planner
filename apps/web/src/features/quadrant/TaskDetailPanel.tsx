import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity,
  CalendarClock,
  Check,
  Circle,
  ListChecks,
  Plus,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { Course, Goal, Quadrant, Task } from "@detter/shared";
import { QUADRANT_META, QUADRANT_ORDER, clearMotion, releaseStop, shortId } from "@detter/shared";
import { Badge, Button, Input, Sheet, Switch, Textarea, cn } from "@detter/ui";
import { formatDateLabel, formatRelative } from "@/lib/format";
import { TagField } from "./TagField";
import { taskNumber } from "@/lib/task-label";
import { fromDatetimeLocalValue, toDatetimeLocalValue } from "./datetime-input";
import { buildMotionDetail } from "./motion-view";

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
  const [checkText, setCheckText] = useState("");
  const taskRef = useRef<Task | null>(task);
  taskRef.current = task;

  useEffect(() => {
    if (!task) return;
    setTitle(task.title);
    setNotes(task.notes);
    setCheckText("");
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
    if (Object.keys(next).length > 0) onPatch(current, next);
  }, [title, notes, onPatch]);

  const handleOpenChange = (open: boolean) => {
    if (open) return;
    flush();
    onClose();
  };

  if (!task) return null;
  const done = task.status === "done";
  const activeGoals = goals.filter((goal) => goal.status === "active");
  const currentQuadrant = effectiveQuadrant ?? task.quadrant;
  const motion = buildMotionDetail(task, now);
  const showMotion = motion.moving || task.velocityStopAt !== null;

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
      description="拖动圆点调整位置；双击圆点切换完成；Ctrl 拖圆点设置运动矢量。"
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
            <Field label="开始">
              <input
                type="datetime-local"
                value={toDatetimeLocalValue(task.startAt)}
                aria-label="开始时间"
                onChange={(event) => patch({ startAt: fromDatetimeLocalValue(event.target.value) })}
                className={FIELD}
              />
            </Field>
            <Field label="结束">
              <input
                type="datetime-local"
                value={toDatetimeLocalValue(task.endAt)}
                aria-label="结束时间"
                onChange={(event) => patch({ endAt: fromDatetimeLocalValue(event.target.value) })}
                className={FIELD}
              />
            </Field>
            <Field label="截止">
              <input
                type="datetime-local"
                value={toDatetimeLocalValue(task.dueAt)}
                aria-label="截止时间"
                onChange={(event) => patch({ dueAt: fromDatetimeLocalValue(event.target.value) })}
                className={FIELD}
              />
            </Field>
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

        {showMotion && (
          <section aria-label="运动矢量" data-motion-section="">
            <SectionTitle icon={<Activity className="size-3.5" aria-hidden="true" />}>
              运动矢量
            </SectionTitle>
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
          </section>
        )}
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

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-micro text-ink-500">{label}</span>
      {children}
    </label>
  );
}

export default TaskDetailPanel;
