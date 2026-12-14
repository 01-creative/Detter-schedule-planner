import type { Course, Goal, Task } from "@detter/shared";

/**
 * 一个点的颜色从哪里来。
 *
 * 优先级：**任务自己的颜色 → 绑定课程的颜色 → 所属目标的颜色 → 默认灰**。
 *
 * 为什么课程排在目标前面：任务绑定课程时（标签 `course:<id>`），课程是更具体
 * 的那个对象——一门课的主色本来就该决定它作业长什么样；目标往往跨很多课程，
 * 拿它当主色反而丢信息。目标色只在没绑课程时兜底。
 *
 * 为什么默认色是灰而不是某个象限色：灰代表「这个人还没给这件事分类」，
 * 象限信息已经由卡片左侧的 2px 竖条表达，圆点不必再重复一次。
 */
export const DEFAULT_TASK_COLOR = "#94a3b8";

/** 课程绑定的标签前缀：`course:<courseId>`。导入课表、手动绑定都用这一种。 */
export const COURSE_TAG_PREFIX = "course:";

export interface ColoredTask {
  color?: string | null;
  tags?: readonly string[] | null;
}

/** 从标签里取绑定的课程 id；没绑定返回 null。 */
export function courseIdFromTags(tags: readonly string[] | null | undefined): string | null {
  if (!tags) return null;
  for (const tag of tags) {
    if (tag.startsWith(COURSE_TAG_PREFIX)) {
      const id = tag.slice(COURSE_TAG_PREFIX.length).trim();
      if (id) return id;
    }
  }
  return null;
}

/** 标签里除课程绑定之外的普通标签（界面上只把这些当标签展示）。 */
export function plainTags(tags: readonly string[] | null | undefined): string[] {
  if (!tags) return [];
  return tags.filter((tag) => !tag.startsWith(COURSE_TAG_PREFIX));
}

export function resolveTaskColor(
  task: ColoredTask,
  goal?: Pick<Goal, "color"> | null,
  course?: Pick<Course, "color"> | null,
): string {
  const own = task.color?.trim();
  if (own) return own;
  const courseColor = course?.color?.trim();
  if (courseColor) return courseColor;
  const goalColor = goal?.color?.trim();
  if (goalColor) return goalColor;
  return DEFAULT_TASK_COLOR;
}
