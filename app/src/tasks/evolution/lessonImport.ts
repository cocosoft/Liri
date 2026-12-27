// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 教训导入（P3-3，2026-12-07）
 *
 * `/lesson import <文件或目录> [--update]`：从**外部文件**导入教训到本地台账。
 * 支持两种格式：
 * - **JSON**：单条对象 / 对象数组 / `{ lessons: [...] }`；
 * - **Markdown**：团队记忆格式（P3-2 `lesson-*.md`，frontmatter + 错误做法/正确做法）。
 *
 * 三条纪律：
 * - **只落草稿**：导入 ≠ 生效；仍需人工补 correction（若缺）并 `/lesson enable`；
 * - **默认不覆盖**：同 id 已存在 ⇒ 跳过；显式 `--update` 才合并 correction / trigger / confidence，
 *   且保留本地状态、证据、有效期与使用统计；
 * - **一律项目级**：全局教训必须经 `/lesson promote` 人工批准，导入侧拒绝 `scope=global`；
 * - **校验 fail-closed**：内容红线 / 密钥 / 超长 / 非法 id / 不可读文件 ⇒ 该条跳过，不猜；
 *   外部 `evidence` **不采信**（无法指回本机事件，不落任何"证据"）。
 */

import { readdirSync, readFileSync, statSync } from 'fs';
import { basename, join } from 'path';
import { createHash } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { validateMemoryContent } from '@openliri/infra/memory';
import { validatePromptSnippet } from './promptSnippet';
import { LESSON_MAX_CHARS } from './lessonApply';
import type { BadcaseCategory } from './badcaseAttribution';
import {
  parseLessonTeamFile,
  parseLessonTrigger,
  type LessonTeamSkipReason,
} from './lessonTeamSync';
import {
  LESSON_DRAFT,
  LESSON_INITIAL_CONFIDENCE,
  LessonStore,
  matchesLessonTriggerValue,
  type Lesson,
  type LessonTrigger,
} from './lessons';

const logger = getLogger('tasks:evolution:lessonImport');
export type {
  LessonImportSkipReason,
  LessonImportSkippedEntry,
  LessonImportResult,
  LessonImportPreviewEntry,
  LessonImportSort,
  LessonImportOrder,
} from './lessonImportSupport';
export { computeImportedLessonId } from './lessonImportSupport';
import {
  applyImportUpdate,
  computeImportedLessonId,
  createDryRunSink,
  createPrintSink,
  createStoreSink,
  explicitConfidence,
  findLocalLesson,
  hasTrigger,
  isSafeLessonId,
  nonEmptyString,
  passesImportFilter,
  toDraft,
  toImportReason,
  validateImportedContent,
  type ImportFilter,
  type ImportLessonSink,
  type LessonImportFileResult,
  type LessonImportOrder,
  type LessonImportPreviewEntry,
  type LessonImportResult,
  type LessonImportSkipReason,
  type LessonImportSkippedEntry,
  type LessonImportSort,
} from './lessonImportSupport';
/** 单个 JSON 条目的规范化与落库（`update` ⇒ 同 id 合并而非跳过） */
function importJsonItem(
  item: unknown,
  sink: ImportLessonSink,
  filter: ImportFilter,
  ids: ReadonlySet<string> | undefined,
  workspaceId: string,
  now: number,
  update: boolean,
  file: string
): {
  id?: string;
  outcome?: 'created' | 'updated' | 'existing';
  reason?: LessonImportSkipReason;
} {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { reason: 'invalid' };
  }
  const raw = item as Record<string, unknown>;
  // 全局教训必须经 /lesson promote 人工提升，导入侧不放开。
  if (raw.scope === 'global') return { reason: 'global_not_allowed' };

  const mistake = nonEmptyString(raw.mistake);
  if (!mistake) return { reason: 'missing_mistake' };
  const correction = nonEmptyString(raw.correction);
  const invalidReason = validateImportedContent(mistake, correction);
  if (invalidReason) return { reason: invalidReason };

  const trigger = parseLessonTrigger(raw.trigger);
  const declaredId = nonEmptyString(raw.id);
  if (declaredId && !isSafeLessonId(declaredId)) {
    return { reason: 'unsafe_id' };
  }
  const id = declaredId ?? computeImportedLessonId(mistake, trigger);
  const confidence = explicitConfidence(raw.confidence);
  // P3-9：`--ids` 只处理指定 id（不匹配的显式记 filtered_out，便于核对批量来源）
  if (ids && !ids.has(id)) {
    return { id, reason: 'filtered_out' };
  }

  const local = sink.find(id);
  // 筛选取值：显式字段优先；更新场景沿用本地值（不因外层文件未写该字段而误判）
  const effectiveTrigger = hasTrigger(trigger)
    ? trigger
    : (local?.trigger ?? trigger);
  const effectiveConfidence =
    confidence ?? local?.confidence ?? LESSON_INITIAL_CONFIDENCE;
  if (!passesImportFilter(effectiveTrigger, effectiveConfidence, filter)) {
    return { id, reason: 'filtered_out' };
  }

  if (local) {
    if (!update) {
      sink.record(local, 'existing', file);
      return { id, outcome: 'existing' };
    }
    return {
      id,
      outcome: applyImportUpdate(
        sink,
        local,
        {
          ...(correction ? { correction } : {}),
          ...(hasTrigger(trigger) ? { trigger } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
        },
        file
      ),
    };
  }

  const draft = toDraft({
    id,
    workspaceId,
    trigger,
    mistake,
    ...(correction ? { correction } : {}),
    confidence: confidence ?? LESSON_INITIAL_CONFIDENCE,
    now,
  });
  const status = sink.create(draft);
  sink.record(draft, status === 'created' ? 'created' : 'existing', file);
  return status === 'created'
    ? { id, outcome: 'created' }
    : { id, outcome: 'existing' };
}

/** JSON 文件：单条 / 数组 / `{ lessons: [...] }` */
function importJsonFile(
  raw: string,
  file: string,
  sink: ImportLessonSink,
  filter: ImportFilter,
  ids: ReadonlySet<string> | undefined,
  workspaceId: string,
  now: number,
  update: boolean
): LessonImportFileResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.warn('教训导入 JSON 解析失败', { file, error: String(err) });
    return {
      imported: [],
      updated: [],
      existing: [],
      skipped: [{ file, reason: 'invalid_json' }],
    };
  }
  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { lessons?: unknown }).lessons)
  ) {
    items = (parsed as { lessons: unknown[] }).lessons;
  } else if (parsed && typeof parsed === 'object') {
    items = [parsed];
  } else {
    return {
      imported: [],
      updated: [],
      existing: [],
      skipped: [{ file, reason: 'invalid' }],
    };
  }

  const imported: string[] = [];
  const updated: string[] = [];
  const existing: string[] = [];
  const skipped: LessonImportSkippedEntry[] = [];
  for (const item of items) {
    const outcome = importJsonItem(
      item,
      sink,
      filter,
      ids,
      workspaceId,
      now,
      update,
      file
    );
    if (outcome.reason) {
      skipped.push({
        file,
        ...(outcome.id ? { id: outcome.id } : {}),
        reason: outcome.reason,
      });
      continue;
    }
    if (!outcome.id) continue;
    if (outcome.outcome === 'created') imported.push(outcome.id);
    else if (outcome.outcome === 'updated') updated.push(outcome.id);
    else existing.push(outcome.id);
  }
  return { imported, updated, existing, skipped };
}

/** Markdown 文件：复用团队记忆格式，导入后一律转项目级草稿（`update` ⇒ 合并） */
function importMarkdownFile(
  raw: string,
  file: string,
  sink: ImportLessonSink,
  filter: ImportFilter,
  ids: ReadonlySet<string> | undefined,
  workspaceId: string,
  now: number,
  update: boolean
): LessonImportFileResult {
  const parsed = parseLessonTeamFile(raw, now);
  if (!parsed.lesson) {
    return {
      imported: [],
      updated: [],
      existing: [],
      skipped: [{ file, reason: toImportReason(parsed.reason) }],
    };
  }
  const correction = parsed.lesson.correction;
  if (!correction) {
    return {
      imported: [],
      updated: [],
      existing: [],
      skipped: [{ file, reason: 'invalid' }],
    };
  }

  // P3-9：`--ids` 只处理指定 id
  if (ids && !ids.has(parsed.lesson.id)) {
    return {
      imported: [],
      updated: [],
      existing: [],
      skipped: [{ file, id: parsed.lesson.id, reason: 'filtered_out' }],
    };
  }

  const local = sink.find(parsed.lesson.id);
  const effectiveTrigger = hasTrigger(parsed.lesson.trigger)
    ? parsed.lesson.trigger
    : (local?.trigger ?? parsed.lesson.trigger);
  if (!passesImportFilter(effectiveTrigger, parsed.lesson.confidence, filter)) {
    return {
      imported: [],
      updated: [],
      existing: [],
      skipped: [{ file, id: parsed.lesson.id, reason: 'filtered_out' }],
    };
  }

  if (local) {
    if (!update) {
      sink.record(local, 'existing', file);
      return { imported: [], updated: [], existing: [local.id], skipped: [] };
    }
    const outcome = applyImportUpdate(
      sink,
      local,
      {
        correction,
        ...(hasTrigger(parsed.lesson.trigger)
          ? { trigger: parsed.lesson.trigger }
          : {}),
        confidence: parsed.lesson.confidence,
      },
      file
    );
    return {
      imported: [],
      updated: outcome === 'updated' ? [local.id] : [],
      existing: outcome === 'existing' ? [local.id] : [],
      skipped: [],
    };
  }

  const draft = toDraft({
    id: parsed.lesson.id,
    workspaceId,
    trigger: parsed.lesson.trigger,
    mistake: parsed.lesson.mistake,
    correction,
    confidence: parsed.lesson.confidence,
    now,
  });
  const status = sink.create(draft);
  sink.record(draft, status === 'created' ? 'created' : 'existing', file);
  return status === 'created'
    ? { imported: [parsed.lesson.id], updated: [], existing: [], skipped: [] }
    : { imported: [], updated: [], existing: [parsed.lesson.id], skipped: [] };
}

/** 目标路径 → 待导入文件（目录只取顶层 `.json` / `.md`，按文件名排序保证确定性） */
function collectImportFiles(target: string): {
  files: string[];
  error?: LessonImportSkipReason;
} {
  try {
    const stat = statSync(target);
    if (stat.isDirectory()) {
      const files = readdirSync(target)
        .filter((name) => {
          const lower = name.toLowerCase();
          return lower.endsWith('.json') || lower.endsWith('.md');
        })
        .sort()
        .map((name) => join(target, name));
      return { files };
    }
    if (!stat.isFile()) return { files: [], error: 'invalid' };
    const lower = target.toLowerCase();
    if (!lower.endsWith('.json') && !lower.endsWith('.md')) {
      return { files: [], error: 'invalid' };
    }
    return { files: [target] };
  } catch (err) {
    logger.warn('教训导入路径不可读', { target, error: String(err) });
    return { files: [], error: 'unreadable' };
  }
}

/**
 * 同批同 id ⇒ 保留最后一条（最后一条承载该 id 的最终内容，排序/截断应基于最终状态）。
 */
function dedupeImportPreviews(
  entries: readonly LessonImportPreviewEntry[]
): LessonImportPreviewEntry[] {
  const lastIndex = new Map<string, number>();
  entries.forEach((entry, index) => lastIndex.set(entry.id, index));
  return entries.filter((entry, index) => lastIndex.get(entry.id) === index);
}

/** 排序（未指定方向时 id 升序、其余降序，与导出口径一致） */
function sortImportPreviews(
  entries: readonly LessonImportPreviewEntry[],
  sort: LessonImportSort,
  order?: LessonImportOrder
): LessonImportPreviewEntry[] {
  const dir = (order ?? (sort === 'id' ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
  const sorted = [...entries];
  if (sort === 'id') {
    sorted.sort((a, b) => a.id.localeCompare(b.id) * dir);
  } else if (sort === 'mistake') {
    sorted.sort((a, b) => a.mistake.localeCompare(b.mistake) * dir);
  } else {
    sorted.sort((a, b) => (a.confidence - b.confidence) * dir);
  }
  return sorted;
}

/** 去重 → 排序 → 截断；被截断的条目记 `limited_out`（P3-13） */
function orderImportPreviews(
  entries: readonly LessonImportPreviewEntry[],
  sort: LessonImportSort | undefined,
  order: LessonImportOrder | undefined,
  limit: number | undefined,
  skipped: LessonImportSkippedEntry[]
): LessonImportPreviewEntry[] {
  const deduped = dedupeImportPreviews(entries);
  const sorted = sort ? sortImportPreviews(deduped, sort, order) : deduped;
  if (limit === undefined || sorted.length <= limit) return sorted;
  for (const entry of sorted.slice(limit)) {
    skipped.push({ file: entry.file, id: entry.id, reason: 'limited_out' });
  }
  return sorted.slice(0, limit);
}

/**
 * 把预览条目应用到写入面（排序 / 截断后的第二阶段）。
 *
 * 动作由**写入面里的真实状态**决定：已存在 ⇒ 未带 `--update` 记 existing、带 `--update` 合并；
 * 不存在 ⇒ 落草稿。这样与单 pass 的语义一致，不依赖预览阶段的 action。
 */
function applyImportPreviewEntry(
  sink: ImportLessonSink,
  entry: LessonImportPreviewEntry,
  update: boolean,
  workspaceId: string,
  now: number,
  out: { imported: string[]; updated: string[]; existing: string[] }
): void {
  const local = sink.find(entry.id);
  if (local) {
    if (!update) {
      out.existing.push(entry.id);
      return;
    }
    const outcome = applyImportUpdate(
      sink,
      local,
      {
        ...(entry.correction ? { correction: entry.correction } : {}),
        ...(hasTrigger(entry.trigger) ? { trigger: entry.trigger } : {}),
        confidence: entry.confidence,
      },
      entry.file
    );
    (outcome === 'updated' ? out.updated : out.existing).push(entry.id);
    return;
  }
  const draft = toDraft({
    id: entry.id,
    workspaceId,
    trigger: entry.trigger,
    mistake: entry.mistake,
    ...(entry.correction ? { correction: entry.correction } : {}),
    confidence: entry.confidence,
    now,
  });
  const status = sink.create(draft);
  (status === 'created' ? out.imported : out.existing).push(entry.id);
}

/**
 * 从文件 / 目录导入教训（只落**项目级草稿**；`update` ⇒ 同 id 合并）。
 *
 * @param options.path 文件或目录
 * @param options.store 本地台账
 * @param options.workspaceId 当前项目作用域键
 * @param options.update 同 id 已存在时合并 correction / trigger / confidence
 * @param options.dryRun 只预览（不写台账；同批内同 id 语义与真实导入一致）
 * @param options.triggers 仅导入 trigger.categories 命中任一给定类别的条目
 * @param options.tools 仅导入 trigger.tools 命中任一给定工具的条目（P3-11）
 * @param options.taskTypes 仅导入 trigger.taskTypes 命中任一给定任务类型的条目（P3-11）
 * @param options.minConfidence 仅导入不低于该置信度的条目
 * @param options.maxConfidence 仅导入不高于该置信度的条目（P3-11）
 * @param options.ids 只处理指定 id（P3-9）
 * @param options.sort 排序键（P3-13；不指定 ⇒ 保持文件顺序）
 * @param options.order 排序方向（P3-13）
 * @param options.limit 最多处理条数（P3-13；在去重与排序之后截断，超出记 `limited_out`）
 * @param options.print 输出规范化条目到控制台（不写台账；P3-9）
 * @param options.now 当前时间（测试注入）
 */
export function importLessonsFromPath(options: {
  path: string;
  store: LessonStore;
  workspaceId: string;
  update?: boolean;
  dryRun?: boolean;
  triggers?: BadcaseCategory[];
  tools?: string[];
  taskTypes?: string[];
  minConfidence?: number;
  maxConfidence?: number;
  ids?: string[];
  sort?: LessonImportSort;
  order?: LessonImportOrder;
  limit?: number;
  print?: boolean;
  now?: number;
}): LessonImportResult {
  const now = options.now ?? Date.now();
  const target = options.path.trim();
  const update = options.update === true;
  const dryRun = options.dryRun === true;
  const print = options.print === true;
  // 排序 / 条数需要先看到全量条目 ⇒ 走两阶段（预览 pass + 应用）；否则保持单 pass。
  const wantOrdered = options.sort !== undefined || options.limit !== undefined;
  const ids =
    options.ids && options.ids.length > 0 ? new Set(options.ids) : undefined;
  const filter: ImportFilter = {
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
  };
  const imported: string[] = [];
  const updated: string[] = [];
  const existing: string[] = [];
  const skipped: LessonImportSkippedEntry[] = [];
  const buildResult = (content = ''): LessonImportResult => ({
    imported,
    updated,
    existing,
    skipped,
    ...(dryRun ? { dryRun: true } : {}),
    ...(print ? { print: true, content } : {}),
  });

  const collected = collectImportFiles(target);
  if (collected.error) {
    skipped.push({ file: target, reason: collected.error });
    return buildResult();
  }

  /** 跑一遍所有文件；`wantOrdered` 时只收集 previews 与校验跳过，不累计三态。 */
  const runPass = (passSink: ImportLessonSink): void => {
    for (const file of collected.files) {
      let raw: string;
      try {
        raw = readFileSync(file, 'utf-8');
      } catch (err) {
        logger.warn('教训导入文件不可读', { file, error: String(err) });
        skipped.push({ file, reason: 'unreadable' });
        continue;
      }
      const result = file.toLowerCase().endsWith('.json')
        ? importJsonFile(
            raw,
            file,
            passSink,
            filter,
            ids,
            options.workspaceId,
            now,
            update
          )
        : importMarkdownFile(
            raw,
            file,
            passSink,
            filter,
            ids,
            options.workspaceId,
            now,
            update
          );
      skipped.push(...result.skipped);
      if (wantOrdered) continue;
      imported.push(...result.imported);
      updated.push(...result.updated);
      existing.push(...result.existing);
    }
  };

  if (print) {
    const printSink = createPrintSink(options.store);
    runPass(printSink.sink);
    if (!wantOrdered) {
      return buildResult(JSON.stringify(printSink.previews, null, 2) + '\n');
    }
    const selected = orderImportPreviews(
      printSink.previews,
      options.sort,
      options.order,
      options.limit,
      skipped
    );
    // print 不写台账，但用 dry-run 写入面复算三态（与真实导入一致，含同批同 id）。
    applyImportPreviewEntries(
      createDryRunSink(options.store),
      selected,
      update,
      options.workspaceId,
      now,
      { imported, updated, existing }
    );
    return buildResult(JSON.stringify(selected, null, 2) + '\n');
  }

  if (wantOrdered) {
    const preview = createPrintSink(options.store);
    runPass(preview.sink);
    const selected = orderImportPreviews(
      preview.previews,
      options.sort,
      options.order,
      options.limit,
      skipped
    );
    const sink: ImportLessonSink = dryRun
      ? createDryRunSink(options.store)
      : createStoreSink(options.store);
    applyImportPreviewEntries(
      sink,
      selected,
      update,
      options.workspaceId,
      now,
      {
        imported,
        updated,
        existing,
      }
    );
    return buildResult();
  }

  const sink: ImportLessonSink = dryRun
    ? createDryRunSink(options.store)
    : createStoreSink(options.store);
  runPass(sink);
  return buildResult();
}

/** 批量应用预览条目（两阶段共用） */
function applyImportPreviewEntries(
  sink: ImportLessonSink,
  entries: readonly LessonImportPreviewEntry[],
  update: boolean,
  workspaceId: string,
  now: number,
  out: { imported: string[]; updated: string[]; existing: string[] }
): void {
  for (const entry of entries) {
    applyImportPreviewEntry(sink, entry, update, workspaceId, now, out);
  }
}

/** 供命令展示：来源文件名（目录批量导入时避免刷屏完整路径） */
export function shortImportFileName(file: string): string {
  return basename(file);
}
