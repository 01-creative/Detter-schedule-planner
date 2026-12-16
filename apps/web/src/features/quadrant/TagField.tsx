import { useMemo, useState } from "react";
import type { Course } from "@detter/shared";
import { cn } from "@detter/ui";
import { COURSE_TAG_PREFIX } from "@/lib/task-color";
import { matchCourses, parseTagInput, withCourseTag, withoutCourseTag } from "./tag-input";

/**
 * 标签输入：既能绑定课程，也能随手加新标签。
 *
 * 为什么不是纯下拉：用户明确要「支持在这自建新标签，不能让只能下拉填充」。
 * 所以输入框永远可用，联想只是一个加速器：
 *   - 打「概统」「统计」「数学」→ 上面出现对应课程，点一下就绑定；
 *   - 打别的东西 → 出现「新建标签」，回车即加；
 *   - 多个标签用 # 分隔，没有 # 就整段一个标签。
 *
 * 课程绑定在数据里仍是一个 `course:<id>` 标签（旧的导入/同步逻辑不变），
 * 但界面上只显示课程名 + 课程色，不把那串 uuid 甩给用户。
 */
export interface TagFieldProps {
  tags: string[];
  courses: readonly Course[];
  onChange: (tags: string[]) => void;
  className?: string;
  placeholder?: string;
  ariaLabel?: string;
}

export function TagField({
  tags,
  courses,
  onChange,
  className,
  placeholder = "打 # 分隔多个；打「概统」「数学」可联想课程",
  ariaLabel = "标签，用 # 分隔",
}: TagFieldProps) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);

  const boundCourse = useMemo(() => {
    const tag = tags.find((item) => item.startsWith(COURSE_TAG_PREFIX));
    if (!tag) return null;
    const id = tag.slice(COURSE_TAG_PREFIX.length);
    return courses.find((course) => course.id === id) ?? null;
  }, [tags, courses]);

  const plain = useMemo(() => tags.filter((tag) => !tag.startsWith(COURSE_TAG_PREFIX)), [tags]);
  /*
   * 输入可能同时包含多个标签（`#作业 #数学`）：
   * - 联想只针对「正在输入的最后一个标签」；
   * - 前导 # 由 parseTagInput 剥掉，联想/新建标签都用归一化后的词，避免出现「##数学」。
   */
  const parts = useMemo(() => parseTagInput(text), [text]);
  const query = parts.length > 0 ? parts[parts.length - 1]! : "";
  const suggestions = useMemo(() => matchCourses(courses, query), [courses, query]);
  const canCreate = query.length > 0 && suggestions.length === 0;

  const commitText = () => {
    const currentParts = parseTagInput(text);
    if (currentParts.length === 0) return;
    let next = [...tags];
    let matchedCourse: Course | null = null;
    for (const part of currentParts) {
      if (part.startsWith(COURSE_TAG_PREFIX)) continue;
      // 整段正好是某门课的名字 → 绑定课程；不再额外生成同名普通标签
      if (!matchedCourse) {
        const hit: Course | undefined = courses.find((course) => course.name === part);
        if (hit) {
          matchedCourse = hit;
          continue;
        }
      }
      if (!next.includes(part)) next.push(part);
    }
    if (matchedCourse) next = withCourseTag(next, matchedCourse);
    onChange(next);
    setText("");
    setOpen(false);
  };

  const bindCourse = (course: Course) => {
    const currentParts = parseTagInput(text);
    const next = [...tags];
    // 最后一个片段是正在匹配的课程；前面已经打完的片段照常落成普通标签
    for (const part of currentParts.slice(0, -1)) {
      if (part.startsWith(COURSE_TAG_PREFIX)) continue;
      if (part !== course.name && !next.includes(part)) next.push(part);
    }
    onChange(withCourseTag(next, course));
    setText("");
    setOpen(false);
  };

  const removeTag = (tag: string) => onChange(tags.filter((item) => item !== tag));

  return (
    <div className={cn("relative", className)}>
      <div className="flex min-h-9 w-full flex-wrap items-center gap-1.5 rounded-md border border-border-strong bg-surface-solid px-2 py-1.5 focus-within:border-accent">
        {boundCourse && (
          <span
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-micro text-ink-900"
            style={{ backgroundColor: `color-mix(in srgb, ${boundCourse.color} 18%, transparent)` }}
          >
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full"
              style={{ backgroundColor: boundCourse.color }}
            />
            {boundCourse.name}
            <button
              type="button"
              aria-label={`取消绑定课程 ${boundCourse.name}`}
              onClick={() => onChange(withoutCourseTag(tags))}
              className="text-ink-400 hover:text-ink-700"
            >
              ×
            </button>
          </span>
        )}

        {plain.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-1 rounded-full bg-surface-sunken px-1.5 py-0.5 text-micro text-ink-600"
          >
            #{tag}
            <button
              type="button"
              aria-label={`移除标签 ${tag}`}
              onClick={() => removeTag(tag)}
              className="text-ink-400 hover:text-ink-700"
            >
              ×
            </button>
          </span>
        ))}

        <input
          value={text}
          aria-label={ariaLabel}
          placeholder={boundCourse || plain.length > 0 ? "" : placeholder}
          className="min-w-24 flex-1 bg-transparent text-body text-ink-900 outline-none placeholder:text-ink-300"
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setText(event.target.value);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitText();
            } else if (event.key === "Escape") {
              setOpen(false);
            }
          }}
          onBlur={() => {
            // 失焦时把已输入的内容落成标签，避免"打了字但没保存"的静默丢失
            window.setTimeout(() => {
              setOpen(false);
              commitText();
            }, 120);
          }}
        />
      </div>

      {open && (suggestions.length > 0 || canCreate) && (
        <ul
          role="listbox"
          aria-label="标签联想"
          className="absolute z-50 mt-1 max-h-56 w-full overflow-auto rounded-md border border-border bg-surface-solid p-1 shadow-lg"
        >
          {suggestions.map(({ course, reason }) => (
            <li key={course.id}>
              <button
                type="button"
                role="option"
                aria-selected={false}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => bindCourse(course)}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-body hover:bg-surface-sunken"
              >
                <span
                  aria-hidden="true"
                  className="size-2 rounded-full"
                  style={{ backgroundColor: course.color }}
                />
                <span className="flex-1 truncate text-ink-900">{course.name}</span>
                <span className="text-micro text-ink-400">
                  {reason === "abbr" || reason === "subject"
                    ? "联想"
                    : course.teacher || course.code}
                </span>
              </button>
            </li>
          ))}
          {canCreate && (
            <li>
              <button
                type="button"
                role="option"
                aria-selected={false}
                onMouseDown={(event) => event.preventDefault()}
                onClick={commitText}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-body hover:bg-surface-sunken"
              >
                <span className="text-micro text-ink-400">新建标签</span>
                <span className="flex-1 truncate text-ink-900">#{query}</span>
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
