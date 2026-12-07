// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 教训检索与渲染（P1，2026-12-07）
 *
 * 设计：`dev_docs/20261207/Liri教训吸取能力设计与现状差距-20261207.md` §6 / §8-P1。
 *
 * 三条纪律（与 `prompt_snippet` 红线同口径）：
 * - **只读纯函数**：不写台账、不调模型、不产生事件（可单测、可预览）；
 * - **宁缺毋滥**：只取 `lesson_active` + 项目作用域 + 未过期 + 已补 correction；
 *   超限**整条不注入**（不截断），条数 ≤3、单条 ≤300 字、总量 ≤800 字；
 * - **复用内容红线**：正文过一遍 `validatePromptSnippet`（禁止覆盖约束 / 越权 / 协议标签）。
 *
 * 注入面本身在 `app/src/context/promptSections/lessonSection.ts`，默认关闭。
 */

import { validatePromptSnippet } from './promptSnippet';
import { LESSON_ACTIVE, type Lesson } from './lessons';

/** 一次最多注入的教训条数 */
export const LESSON_MAX_ITEMS = 3;

/** 单条正文上限（字符；设计 §2 G2：≤300 字） */
export const LESSON_MAX_CHARS = 300;

/** 一次注入的正文总量上限（字符；含包裹标记。设计 §6：≤800 字） */
export const LESSON_TOTAL_MAX_CHARS = 800;

/** 教训块的格式版本（用于未来兼容；不是教训内容版本） */
export const LESSON_MARKER_VERSION = 1;

/** 检索上下文（缺失的字段不参与过滤；未知不是"不匹配"） */
export interface LessonMatchContext {
  /** 项目作用域键（与创建侧 `promptSnippetWorkspaceId()` 同源） */
  workspaceId: string;
  /** 当前时间（测试注入） */
  now?: number;
  /** 当前任务类型（可选；提供时才按 `trigger.taskTypes` 过滤） */
  taskTypes?: readonly string[];
  /** 当前可用工具名（可选；提供时才按 `trigger.tools` 过滤） */
  tools?: readonly string[];
}

/** 渲染跳过原因 */
export type LessonSkipReason =
  | 'missing_correction'
  | 'too_long'
  | 'content_redline'
  | 'total_limit';

/** 已注入条目（供预览/审计） */
export interface LessonInjectedEntry {
  id: string;
  chars: number;
}

/** 跳过条目（供预览/审计） */
export interface LessonSkippedEntry {
  id: string;
  reason: LessonSkipReason;
}

/** 渲染结果 */
export interface LessonRenderResult {
  text: string;
  injected: LessonInjectedEntry[];
  skipped: LessonSkippedEntry[];
}

function hasIntersection(
  required: readonly string[],
  available: readonly string[]
): boolean {
  return required.some((item) => available.includes(item));
}

/**
 * 选出本次可注入的教训（纯函数）。
 *
 * 过滤顺序：状态 → 作用域 → 项目键 → correction → 有效期 → 触发条件。
 * 排序：置信度降序 → 创建时间升序 → id 升序（确定性，刷新前后一致）。
 */
export function selectActiveLessons(
  items: readonly Lesson[],
  context: LessonMatchContext
): Lesson[] {
  const now = context.now ?? Date.now();
  return items
    .filter((lesson) => {
      if (lesson.status !== LESSON_ACTIVE) return false;
      // P1 只注入项目级；全局教训需人工二次确认（设计 §7），暂不放开。
      if (lesson.scope !== 'project') return false;
      if (lesson.workspaceId !== context.workspaceId) return false;
      if (!lesson.correction?.trim()) return false;
      if (lesson.expiresAt !== undefined && lesson.expiresAt <= now)
        return false;
      if (
        lesson.trigger.taskTypes?.length &&
        context.taskTypes &&
        !hasIntersection(lesson.trigger.taskTypes, context.taskTypes)
      ) {
        return false;
      }
      if (
        lesson.trigger.tools?.length &&
        context.tools &&
        !hasIntersection(lesson.trigger.tools, context.tools)
      ) {
        return false;
      }
      return true;
    })
    .sort(
      (a, b) =>
        b.confidence - a.confidence ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id)
    )
    .slice(0, LESSON_MAX_ITEMS);
}

/**
 * 渲染教训块（纯函数）：超限整条跳过，不截断。
 *
 * 单条上限按**正文**计（`错误做法 + 正确做法`）；总量按**含标记的完整块**计。
 */
export function renderLessonSection(
  lessons: readonly Lesson[]
): LessonRenderResult {
  const blocks: string[] = [];
  const injected: LessonInjectedEntry[] = [];
  const skipped: LessonSkippedEntry[] = [];
  let total = 0;

  for (const lesson of lessons) {
    const correction = lesson.correction?.trim();
    if (!correction) {
      skipped.push({ id: lesson.id, reason: 'missing_correction' });
      continue;
    }
    const body = `错误做法：${lesson.mistake}\n正确做法：${correction}`;
    if (body.length > LESSON_MAX_CHARS) {
      skipped.push({ id: lesson.id, reason: 'too_long' });
      continue;
    }
    // 内容红线：禁止覆盖约束 / 越权 / 协议标签 / 模板占位等（拒绝而非清洗）。
    if (!validatePromptSnippet(body).ok) {
      skipped.push({ id: lesson.id, reason: 'content_redline' });
      continue;
    }
    const block = `<!-- LESSON:BEGIN id=${lesson.id} v=${LESSON_MARKER_VERSION} -->\n${body}\n<!-- LESSON:END -->`;
    if (total + block.length > LESSON_TOTAL_MAX_CHARS && injected.length > 0) {
      skipped.push({ id: lesson.id, reason: 'total_limit' });
      continue;
    }
    blocks.push(block);
    total += block.length;
    injected.push({ id: lesson.id, chars: block.length });
  }

  return { text: blocks.join('\n\n'), injected, skipped };
}
