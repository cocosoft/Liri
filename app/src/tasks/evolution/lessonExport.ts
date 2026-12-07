// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 教训导出（P3-4，2026-12-07）
 *
 * `/lesson export <文件或目录> [--format json|md] [--global|--project]`
 *
 * 与 P3-3 `/lesson import` 对称：导出的内容可被重新导入（JSON 与团队记忆 Markdown）。
 *
 * 纪律：
 * - **只导出生效且未过期**的教训（草稿/停用不是可分享内容）；
 * - **内容校验与注入侧同口径**：缺 correction / 超长 / 红线 / 密钥 ⇒ 该条跳过，不写半成品；
 * - **JSON 不含证据与状态**：外部证据无法指回本机事件，导出只保留可迁移字段，
 *   导入侧一律落项目级草稿（全局需重新 `/lesson promote`）；
 * - **不写空文件**：没有符合条件的内容时不创建目标文件。
 */

import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { validateMemoryContent } from '@openliri/infra/memory';
import { validatePromptSnippet } from './promptSnippet';
import { LESSON_MAX_CHARS } from './lessonApply';
import { renderLessonTeamFile } from './lessonTeamSync';
import {
  LESSON_ACTIVE,
  LessonStore,
  matchesLessonTriggerValue,
  type Lesson,
  type LessonTrigger,
} from './lessons';
import type { BadcaseCategory } from './badcaseAttribution';

const logger = getLogger('tasks:evolution:lessonExport');

/** 导出格式 */
export type LessonExportFormat = 'json' | 'md';

/** 导出排序键（P3-12） */
export type LessonExportSort = 'confidence' | 'created' | 'id';

/** 导出排序方向（P3-12） */
export type LessonExportOrder = 'asc' | 'desc';

/** 跳过原因（与导入侧同口径的校验失败） */
export type LessonExportSkipReason =
  | 'missing_correction'
  | 'too_long'
  | 'content_redline'
  | 'secret'
  /** `--ids` 指定的 id 在台账中不存在 */
  | 'not_found'
  /** 存在但不满足生效 / 未过期 / 作用域 / 筛选条件 */
  | 'filtered_out';

/** 一条跳过记录 */
export interface LessonExportSkippedEntry {
  id: string;
  reason: LessonExportSkipReason;
}

/** 导出失败原因（命令侧转成可照抄提示） */
export type LessonExportError = 'md_single_requires_one' | 'write_failed';

/** 导出结果 */
export interface LessonExportResult {
  /** 实际写入的目标（文件路径，或 Markdown 目录）；dry-run 时为"将要写入"的目标 */
  path: string;
  format: LessonExportFormat;
  /** 已写入的教训 id（dry-run 恒为空） */
  written: string[];
  /** 通过内容校验、本应导出的教训 id（dry-run / 写失败时也能看到计划） */
  planned: string[];
  skipped: LessonExportSkippedEntry[];
  error?: LessonExportError;
  /** true ⇒ 只计算不落盘 */
  dryRun?: boolean;
  /** true ⇒ 输出到调用方（控制台），未写文件 */
  print?: boolean;
  /** print 时的完整导出内容（JSON 或 Markdown） */
  content?: string;
}

/** 一条可导入的导出项（与 `/lesson import` 的 JSON 结构一致） */
export interface LessonExportItem {
  id: string;
  mistake: string;
  correction: string;
  trigger: LessonTrigger;
  confidence: number;
}

/** 筛选条件 */
export interface LessonExportFilter {
  workspaceId: string;
  /** 仅全局教训 */
  globalOnly?: boolean;
  /** 仅当前项目的项目级教训 */
  projectOnly?: boolean;
  /** 仅保留 `trigger.categories` 命中任一给定类别的教训 */
  triggers?: BadcaseCategory[];
  /** 仅保留 `trigger.tools` 命中任一给定工具的教训（大小写不敏感） */
  tools?: string[];
  /** 仅保留 `trigger.taskTypes` 命中任一给定任务类型的教训（大小写不敏感） */
  taskTypes?: string[];
  /** 最低置信度（含） */
  minConfidence?: number;
  /** 最高置信度（含） */
  maxConfidence?: number;
  now: number;
}

/**
 * 选出可导出的教训（纯函数）。
 *
 * 默认：当前项目的项目级教训 + 全局教训；`globalOnly` / `projectOnly` 二选一收窄；
 * `triggers` / `minConfidence` 可在其上继续收窄。
 */
export function selectExportableLessons(
  lessons: readonly Lesson[],
  filter: LessonExportFilter
): Lesson[] {
  return lessons.filter((lesson) => {
    if (lesson.status !== LESSON_ACTIVE) return false;
    if (lesson.expiresAt !== undefined && lesson.expiresAt <= filter.now) {
      return false;
    }
    if (filter.globalOnly) {
      return (
        lesson.scope === 'global' && matchesTriggerAndConfidence(lesson, filter)
      );
    }
    if (filter.projectOnly) {
      if (
        lesson.scope !== 'project' ||
        lesson.workspaceId !== filter.workspaceId
      ) {
        return false;
      }
      return matchesTriggerAndConfidence(lesson, filter);
    }
    if (lesson.scope === 'project') {
      if (lesson.workspaceId !== filter.workspaceId) return false;
      return matchesTriggerAndConfidence(lesson, filter);
    }
    return matchesTriggerAndConfidence(lesson, filter);
  });
}

/** 触发类别 / 工具 / 任务类型 / 置信度收窄（未指定 ⇒ 不影响） */
function matchesTriggerAndConfidence(
  lesson: Lesson,
  filter: LessonExportFilter
): boolean {
  if (filter.triggers && filter.triggers.length > 0) {
    const categories = lesson.trigger.categories ?? [];
    if (!categories.some((category) => filter.triggers?.includes(category))) {
      return false;
    }
  }
  if (!matchesLessonTriggerValue(lesson.trigger.tools, filter.tools)) {
    return false;
  }
  if (!matchesLessonTriggerValue(lesson.trigger.taskTypes, filter.taskTypes)) {
    return false;
  }
  if (
    filter.minConfidence !== undefined &&
    lesson.confidence < filter.minConfidence
  ) {
    return false;
  }
  if (
    filter.maxConfidence !== undefined &&
    lesson.confidence > filter.maxConfidence
  ) {
    return false;
  }
  return true;
}

/**
 * `--ids` 显式选择（P3-8）：只导出指定 id，并为每个无法导出的 id 留下原因。
 *
 * 复用 `selectExportableLessons` 作为"可导出集合"的唯一判据，不复制状态 / 过期 / 作用域规则。
 */
function selectRequestedLessons(
  all: readonly Lesson[],
  ids: readonly string[],
  filter: LessonExportFilter,
  skipped: LessonExportSkippedEntry[]
): Lesson[] {
  const eligible = new Set(
    selectExportableLessons(all, filter).map((lesson) => lesson.id)
  );
  const byId = new Map(all.map((lesson) => [lesson.id, lesson]));
  const selected: Lesson[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const lesson = byId.get(id);
    if (!lesson) {
      skipped.push({ id, reason: 'not_found' });
      continue;
    }
    if (!eligible.has(id)) {
      skipped.push({ id, reason: 'filtered_out' });
      continue;
    }
    selected.push(lesson);
  }
  return selected;
}

function isFile(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 内容校验（与注入/同步侧同口径；拒绝而非清洗） */
function validateExportContent(lesson: Lesson): LessonExportSkipReason | null {
  const correction = lesson.correction?.trim();
  if (!correction) return 'missing_correction';
  const content = `错误做法：${lesson.mistake}\n正确做法：${correction}`;
  if (content.length > LESSON_MAX_CHARS) return 'too_long';
  if (!validatePromptSnippet(content).ok) return 'content_redline';
  if (!validateMemoryContent(content).valid) return 'secret';
  return null;
}

function toExportItem(lesson: Lesson): LessonExportItem {
  return {
    id: lesson.id,
    mistake: lesson.mistake,
    correction: lesson.correction?.trim() ?? '',
    trigger: lesson.trigger,
    confidence: lesson.confidence,
  };
}

function writeFileAtomicSync(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, 'utf-8');
  renameSync(tmp, path);
}

/** 排序（返回新数组；未指定方向时 confidence/created 默认降序，id 默认升序） */
function sortExportable(
  lessons: readonly Lesson[],
  sort: LessonExportSort,
  order?: LessonExportOrder
): Lesson[] {
  const dir = (order ?? (sort === 'id' ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
  const sorted = [...lessons];
  if (sort === 'id') {
    sorted.sort((a, b) => a.id.localeCompare(b.id) * dir);
  } else if (sort === 'created') {
    sorted.sort((a, b) => (a.createdAt - b.createdAt) * dir);
  } else {
    sorted.sort((a, b) => (a.confidence - b.confidence) * dir);
  }
  return sorted;
}

/**
 * 导出教训到文件或目录。
 *
 * 路径语义：
 * - JSON：`.json` ⇒ 单文件；目录（或其它路径）⇒ `<dir>/lessons-export.json`；
 * - Markdown：`.md` ⇒ 单文件（要求恰好 1 条）；目录 ⇒ 每条一个 `lesson-<id>.md`。
 *
 * `dryRun` ⇒ 只做筛选 / 内容校验并返回 `planned`，不创建目录、不写文件。
 * `print` ⇒ 不落盘，把完整内容放在 `content` 返回（供控制台输出）。
 * `ids` ⇒ 只导出指定 id；不存在 / 不满足条件的 id 记入 `skipped`。
 */
export function exportLessonsToPath(options: {
  path: string;
  store: LessonStore;
  workspaceId: string;
  format?: LessonExportFormat;
  globalOnly?: boolean;
  projectOnly?: boolean;
  /** 仅保留 trigger.categories 命中任一给定类别的教训 */
  triggers?: BadcaseCategory[];
  /** 仅保留 trigger.tools 命中任一给定工具的教训 */
  tools?: string[];
  /** 仅保留 trigger.taskTypes 命中任一给定任务类型的教训 */
  taskTypes?: string[];
  /** 最低置信度（含） */
  minConfidence?: number;
  /** 最高置信度（含） */
  maxConfidence?: number;
  /** 只导出指定 id（P3-8） */
  ids?: string[];
  /** 排序键（P3-12；不指定 ⇒ 保持选择顺序） */
  sort?: LessonExportSort;
  /** 排序方向（P3-12） */
  order?: LessonExportOrder;
  /** 最多导出条数（P3-12；在内容校验与排序之后截断） */
  limit?: number;
  /** 只计算不落盘 */
  dryRun?: boolean;
  /** 输出到控制台（不落盘） */
  print?: boolean;
  now?: number;
}): LessonExportResult {
  const now = options.now ?? Date.now();
  const target = options.path.trim();
  const lower = target.toLowerCase();
  const explicitFormat = options.format;
  const format: LessonExportFormat =
    explicitFormat ?? (lower.endsWith('.md') ? 'md' : 'json');
  const dryRun = options.dryRun === true;
  const print = options.print === true;

  const filter: LessonExportFilter = {
    workspaceId: options.workspaceId,
    ...(options.globalOnly ? { globalOnly: true } : {}),
    ...(options.projectOnly ? { projectOnly: true } : {}),
    ...(options.triggers && options.triggers.length > 0
      ? { triggers: options.triggers }
      : {}),
    ...(options.tools && options.tools.length > 0
      ? { tools: options.tools }
      : {}),
    ...(options.taskTypes && options.taskTypes.length > 0
      ? { taskTypes: options.taskTypes }
      : {}),
    ...(options.minConfidence !== undefined
      ? { minConfidence: options.minConfidence }
      : {}),
    ...(options.maxConfidence !== undefined
      ? { maxConfidence: options.maxConfidence }
      : {}),
    now,
  };
  const skipped: LessonExportSkippedEntry[] = [];
  const all = options.store.list();
  const selected =
    options.ids && options.ids.length > 0
      ? selectRequestedLessons(all, options.ids, filter, skipped)
      : selectExportableLessons(all, filter);

  let exportable: Lesson[] = [];
  for (const lesson of selected) {
    const reason = validateExportContent(lesson);
    if (reason) skipped.push({ id: lesson.id, reason });
    else exportable.push(lesson);
  }
  if (options.sort) {
    exportable = sortExportable(exportable, options.sort, options.order);
  }
  if (options.limit !== undefined) {
    exportable = exportable.slice(0, options.limit);
  }
  const planned = exportable.map((lesson) => lesson.id);

  const writeJsonFile = (filePath: string): void => {
    mkdirSync(dirname(filePath), { recursive: true });
    const items = exportable.map(toExportItem);
    writeFileAtomicSync(filePath, JSON.stringify(items, null, 2) + '\n');
  };

  if (exportable.length === 0) {
    // 不写空文件（用户可能误以为导出成功却没有内容）。
    return {
      path: target,
      format,
      written: [],
      planned: [],
      skipped,
      ...(dryRun ? { dryRun: true } : {}),
      ...(print
        ? { print: true, content: format === 'json' ? '[]\n' : '' }
        : {}),
    };
  }

  if (print) {
    // P3-8：直接输出内容，不落盘；Markdown 多条目用显式分隔标记
    //（不能用 `---`：团队记忆格式的 frontmatter 本身就以 `---` 包裹）。
    const content =
      format === 'json'
        ? JSON.stringify(exportable.map(toExportItem), null, 2) + '\n'
        : exportable
            .map(renderLessonTeamFile)
            .join('\n\n<!-- lesson-export-split -->\n\n');
    return {
      path: target,
      format,
      written: [],
      planned,
      skipped,
      print: true,
      content,
    };
  }

  try {
    if (format === 'json') {
      // `.json` 或已存在的普通文件 ⇒ 视为文件；其余视为目录（默认文件名固定）。
      const asFile = lower.endsWith('.json') || isFile(target);
      const filePath = asFile ? target : join(target, 'lessons-export.json');
      if (dryRun) {
        return {
          path: filePath,
          format,
          written: [],
          planned,
          skipped,
          dryRun: true,
        };
      }
      writeJsonFile(filePath);
      return { path: filePath, format, written: planned, planned, skipped };
    }

    // Markdown
    if (lower.endsWith('.md')) {
      if (exportable.length !== 1) {
        return {
          path: target,
          format,
          written: [],
          planned,
          skipped,
          error: 'md_single_requires_one',
        };
      }
      if (dryRun) {
        return {
          path: target,
          format,
          written: [],
          planned,
          skipped,
          dryRun: true,
        };
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileAtomicSync(target, renderLessonTeamFile(exportable[0]));
      return {
        path: target,
        format,
        written: [exportable[0].id],
        planned,
        skipped,
      };
    }

    if (dryRun) {
      return {
        path: target,
        format,
        written: [],
        planned,
        skipped,
        dryRun: true,
      };
    }
    mkdirSync(target, { recursive: true });
    const written: string[] = [];
    for (const lesson of exportable) {
      writeFileAtomicSync(
        join(target, `lesson-${lesson.id}.md`),
        renderLessonTeamFile(lesson)
      );
      written.push(lesson.id);
    }
    return { path: target, format, written, planned, skipped };
  } catch (err) {
    logger.warn('教训导出写入失败', { target, error: String(err) });
    return {
      path: target,
      format,
      written: [],
      planned,
      skipped,
      error: 'write_failed',
      ...(dryRun ? { dryRun: true } : {}),
    };
  }
}
