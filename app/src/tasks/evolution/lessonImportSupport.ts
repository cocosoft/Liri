/**
 * lessonImport 类型与解析/筛选/更新辅助（P2 切片 12 / issue #1492 自 lessonImport.ts 抽出）
 */
import { createHash } from 'crypto';
import { validateMemoryContent } from '@openliri/infra/memory';
import { validatePromptSnippet } from './promptSnippet';
import { LESSON_MAX_CHARS } from './lessonApply';
import type { BadcaseCategory } from './badcaseAttribution';
import type { LessonTeamSkipReason } from './lessonTeamSync';
import {
  LESSON_DRAFT,
  LESSON_INITIAL_CONFIDENCE,
  matchesLessonTriggerValue,
  type Lesson,
  type LessonStore,
  type LessonTrigger,
} from './lessons';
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
export interface LessonImportFileResult {
  imported: string[];
  updated: string[];
  existing: string[];
  skipped: LessonImportSkippedEntry[];
}

export function isSafeLessonId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 触发条件的稳定键（数组排序 + 固定顺序；用于内容哈希 id 的可复算） */
export function stableTriggerKey(trigger: LessonTrigger): string {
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
export function toImportReason(
  reason: LessonTeamSkipReason | undefined
): LessonImportSkipReason {
  if (!reason || reason === 'write_failed') return 'invalid';
  return reason;
}

/** 内容红线 / 密钥 / 长度（与注入侧同口径；拒绝而非清洗） */
export function validateImportedContent(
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
export function toDraft(params: {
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
export function explicitConfidence(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : undefined;
}

export function hasTrigger(trigger: LessonTrigger): boolean {
  return (
    (trigger.categories?.length ?? 0) > 0 ||
    (trigger.tools?.length ?? 0) > 0 ||
    (trigger.taskTypes?.length ?? 0) > 0 ||
    (trigger.keywords?.length ?? 0) > 0
  );
}

export function findLocalLesson(
  store: LessonStore,
  id: string
): Lesson | undefined {
  return store.find(id).find((lesson) => lesson.id === id);
}

/**
 * 导入写入面（P3-7）：真实导入写台账；dry-run 只写内存覆盖层。
 *
 * 覆盖层同时承担"同一批导入内后出现的同 id"语义 —— 与真实导入逐条写入后的结果一致。
 */
export interface ImportLessonSink {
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

export function createStoreSink(store: LessonStore): ImportLessonSink {
  return {
    find: (id) => findLocalLesson(store, id),
    create: (lesson) => store.importLesson(lesson),
    update: (lesson) => store.update(lesson),
    record: () => {},
  };
}

export function createDryRunSink(store: LessonStore): ImportLessonSink {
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
export function createPrintSink(store: LessonStore): {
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
export interface ImportFilter {
  triggers?: BadcaseCategory[];
  tools?: string[];
  taskTypes?: string[];
  minConfidence?: number;
  maxConfidence?: number;
}

export function passesImportFilter(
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
export function applyImportUpdate(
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
