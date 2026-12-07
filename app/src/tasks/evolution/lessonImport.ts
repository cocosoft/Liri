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

/** 跳过原因（外部输入校验失败，或与本地已有冲突） */
export type LessonImportSkipReason =
  | 'unreadable'
  | 'invalid_json'
  | 'invalid'
  | 'missing_mistake'
  | 'missing_correction'
  | 'too_long'
  | 'content_redline'
  | 'secret'
  | 'unsafe_id'
  | 'global_not_allowed'
  | 'not_active'
  | 'past_expiry'
  | 'existing'
  /** 未通过 --trigger / --min-confidence 等筛选（P3-7/P3-11） */
  | 'filtered_out'
  /** 超出 --limit 上限（P3-13） */
  | 'limited_out';

/** 一条跳过记录（`file` 为来源文件路径） */
export interface LessonImportSkippedEntry {
  file: string;
  id?: string;
  reason: LessonImportSkipReason;
}

/** 导入结果 */
export interface LessonImportResult {
  /** 新建的草稿 id */
  imported: string[];
  /** 已存在且按 `--update` 合并成功的 id（保留本地状态与统计） */
  updated: string[];
  /** 已存在、未覆盖的 id */
  existing: string[];
  skipped: LessonImportSkippedEntry[];
  /** true ⇒ 只预览，未写台账（P3-7） */
  dryRun?: boolean;
  /** true ⇒ 输出规范化条目到控制台，未写台账（P3-9） */
  print?: boolean;
  /** print 时的规范化条目 JSON */
  content?: string;
}

/** 一条将被导入的规范化条目（仅用于 `--print` / 排序预览） */
export interface LessonImportPreviewEntry {
  /** 来源文件（排序/limit 跳过时可指回来源） */
  file: string;
  id: string;
  action: 'created' | 'updated' | 'existing';
  mistake: string;
  correction?: string;
  trigger: LessonTrigger;
  confidence: number;
}

/** 导入排序键（P3-13；created 对新草稿无区分度，故用 mistake 替代） */
export type LessonImportSort = 'confidence' | 'id' | 'mistake';

/** 导入排序方向 */
export type LessonImportOrder = 'asc' | 'desc';

/** 单个文件的导入结果（`imported` / `updated` / `existing` 三态互斥） */
interface LessonImportFileResult {
  imported: string[];
  updated: string[];
  existing: string[];
  skipped: LessonImportSkippedEntry[];
}

function isSafeLessonId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 触发条件的稳定键（数组排序 + 固定顺序；用于内容哈希 id 的可复算） */
function stableTriggerKey(trigger: LessonTrigger): string {
  const part = (list: readonly string[] | undefined): string =>
    [...(list ?? [])].sort().join(',');
  return [
    part(trigger.categories),
    part(trigger.tools),
    part(trigger.taskTypes),
    part(trigger.keywords),
  ].join('|');
}

/**
 * 导入条目缺 id 时的**确定性** id（内容哈希）。
 *
 * 不编造会话证据：id 只由「错误做法 + 触发条件」派生，同内容重复导入幂等。
 */
export function computeImportedLessonId(
  mistake: string,
  trigger: LessonTrigger
): string {
  return createHash('sha256')
    .update(`${mistake.trim()}#${stableTriggerKey(trigger)}`)
    .digest('hex')
    .slice(0, 12);
}

/** 团队记忆解析原因 → 导入原因（`write_failed` 不会由纯解析产生，归为 invalid） */
function toImportReason(
  reason: LessonTeamSkipReason | undefined
): LessonImportSkipReason {
  if (!reason || reason === 'write_failed') return 'invalid';
  return reason;
}

/** 内容红线 / 密钥 / 长度（与注入侧同口径；拒绝而非清洗） */
function validateImportedContent(
  mistake: string,
  correction: string | undefined
): LessonImportSkipReason | null {
  const content =
    `错误做法：${mistake}` + (correction ? `\n正确做法：${correction}` : '');
  if (content.length > LESSON_MAX_CHARS) return 'too_long';
  if (!validatePromptSnippet(content).ok) return 'content_redline';
  if (!validateMemoryContent(content).valid) return 'secret';
  return null;
}

/** 构造一条项目级草稿（导入的唯一落库形态） */
function toDraft(params: {
  id: string;
  workspaceId: string;
  trigger: LessonTrigger;
  mistake: string;
  correction?: string;
  confidence: number;
  now: number;
}): Lesson {
  return {
    id: params.id,
    scope: 'project',
    workspaceId: params.workspaceId,
    trigger: params.trigger,
    mistake: params.mistake,
    ...(params.correction ? { correction: params.correction } : {}),
    evidence: [],
    confidence: params.confidence,
    status: LESSON_DRAFT,
    hits: 0,
    positiveOutcomes: 0,
    createdAt: params.now,
  };
}

/** 显式提供的置信度（缺失 ⇒ `undefined`，合并时不覆盖本地值） */
function explicitConfidence(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : undefined;
}

function hasTrigger(trigger: LessonTrigger): boolean {
  return (
    (trigger.categories?.length ?? 0) > 0 ||
    (trigger.tools?.length ?? 0) > 0 ||
    (trigger.taskTypes?.length ?? 0) > 0 ||
    (trigger.keywords?.length ?? 0) > 0
  );
}

function findLocalLesson(store: LessonStore, id: string): Lesson | undefined {
  return store.find(id).find((lesson) => lesson.id === id);
}

/**
 * 导入写入面（P3-7）：真实导入写台账；dry-run 只写内存覆盖层。
 *
 * 覆盖层同时承担"同一批导入内后出现的同 id"语义 —— 与真实导入逐条写入后的结果一致。
 */
interface ImportLessonSink {
  find(id: string): Lesson | undefined;
  create(lesson: Lesson): 'created' | 'existing';
  update(lesson: Lesson): void;
  /** 记录最终条目（print / 排序预览；其他 sink 为 no-op） */
  record(
    lesson: Lesson,
    action: 'created' | 'updated' | 'existing',
    file: string
  ): void;
}

function createStoreSink(store: LessonStore): ImportLessonSink {
  return {
    find: (id) => findLocalLesson(store, id),
    create: (lesson) => store.importLesson(lesson),
    update: (lesson) => store.update(lesson),
    record: () => {},
  };
}

function createDryRunSink(store: LessonStore): ImportLessonSink {
  const planned = new Map<string, Lesson>();
  return {
    find: (id) => planned.get(id) ?? findLocalLesson(store, id),
    create: (lesson) => {
      if (planned.has(lesson.id) || findLocalLesson(store, lesson.id)) {
        return 'existing';
      }
      planned.set(lesson.id, lesson);
      return 'created';
    },
    update: (lesson) => {
      planned.set(lesson.id, lesson);
    },
    record: () => {},
  };
}

/** `--print` 的写入面：与 dry-run 同样的覆盖层，并记录规范化条目 */
function createPrintSink(store: LessonStore): {
  sink: ImportLessonSink;
  previews: LessonImportPreviewEntry[];
} {
  const planned = new Map<string, Lesson>();
  const previews: LessonImportPreviewEntry[] = [];
  return {
    previews,
    sink: {
      find: (id) => planned.get(id) ?? findLocalLesson(store, id),
      create: (lesson) => {
        if (planned.has(lesson.id) || findLocalLesson(store, lesson.id)) {
          return 'existing';
        }
        planned.set(lesson.id, lesson);
        return 'created';
      },
      update: (lesson) => {
        planned.set(lesson.id, lesson);
      },
      record: (lesson, action, file) => {
        previews.push({
          file,
          id: lesson.id,
          action,
          mistake: lesson.mistake,
          ...(lesson.correction ? { correction: lesson.correction } : {}),
          trigger: lesson.trigger,
          confidence: lesson.confidence,
        });
      },
    },
  };
}

/** 导入筛选条件（P3-7/P3-11；未指定 ⇒ 不筛） */
interface ImportFilter {
  triggers?: BadcaseCategory[];
  tools?: string[];
  taskTypes?: string[];
  minConfidence?: number;
  maxConfidence?: number;
}

function passesImportFilter(
  trigger: LessonTrigger,
  confidence: number,
  filter: ImportFilter
): boolean {
  if (filter.triggers && filter.triggers.length > 0) {
    const categories = trigger.categories ?? [];
    if (!categories.some((category) => filter.triggers?.includes(category))) {
      return false;
    }
  }
  if (!matchesLessonTriggerValue(trigger.tools, filter.tools)) return false;
  if (!matchesLessonTriggerValue(trigger.taskTypes, filter.taskTypes)) {
    return false;
  }
  if (filter.minConfidence !== undefined && confidence < filter.minConfidence) {
    return false;
  }
  if (filter.maxConfidence !== undefined && confidence > filter.maxConfidence) {
    return false;
  }
  return true;
}

/**
 * `--update` 合并：**只覆盖导入侧显式提供的字段**（correction / trigger / confidence）。
 *
 * 状态、证据、有效期与使用统计（hits / positiveOutcomes / 复发 / 反馈时间）全部保留 ——
 * 外部文件不拥有本地生命周期。
 */
function applyImportUpdate(
  sink: ImportLessonSink,
  local: Lesson,
  patch: { correction?: string; trigger?: LessonTrigger; confidence?: number },
  file: string
): 'updated' | 'existing' {
  const next: Lesson = {
    ...local,
    ...(patch.correction ? { correction: patch.correction } : {}),
    ...(patch.trigger && hasTrigger(patch.trigger)
      ? { trigger: patch.trigger }
      : {}),
    ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
  };
  const changed =
    next.correction !== local.correction ||
    next.confidence !== local.confidence ||
    JSON.stringify(next.trigger) !== JSON.stringify(local.trigger);
  if (!changed) {
    sink.record(local, 'existing', file);
    return 'existing';
  }
  sink.update(next);
  sink.record(next, 'updated', file);
  return 'updated';
}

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
