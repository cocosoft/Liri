/**
 * /lesson 参数解析与输出辅助（P2 切片 50 / issue #1805 自 Lesson.ts 抽出）
 */
import type { CommandResult } from '@modules/commands';
import type { LiriEvent } from '@modules/session/types/events';
import { resolveTeamMemoryDir } from '@openliri/infra/environment';
import {
  BADCASE_CATEGORIES,
  LESSON_ACTIVE,
  LESSON_DRAFT,
  LESSON_RETIRED,
  LessonStore,
  type BadcaseCategory,
  type LessonExportFormat,
  type LessonExportOrder,
  type LessonExportSort,
  type LessonImportOrder,
  type LessonImportSort,
  type Lesson,
} from '@modules/tasks';

export const LESSON_USAGE = [
  '用法：',
  '  /lesson                              列出教训台账',
  '  /lesson scan [会话数]                扫描低分轮生成教训草稿（默认 5）',
  '  /lesson preview                      预览当前项目会注入哪些教训（不改系统提示词）',
  '  /lesson show <id>                    查看教训详情',
  '  /lesson set <id> --correction "…"    补 / 修改「正确做法」（正确做法必须人工撰写）',
  '  /lesson enable <id>                  启用（必须先补 correction；P0 仍不注入）',
  '  /lesson disable <id>                 停用',
  '  /lesson confirm <id>                 记录一次正向确认（人工判断，置信度上调）',
  '  /lesson promote <id> --confirm "理由" 提升为全局教训（仅已生效的项目教训；理由必填）',
  '  /lesson sync                         与团队记忆目录同步全局教训（需 LIRI_LESSON_TEAM=1）',
  '  /lesson import <文件或目录> [--update] [--dry-run] [--print] [--trigger <类别,类别>] [--tool <工具,工具>] [--task-type <类型,类型>] [--min-confidence 0..1] [--max-confidence 0..1] [--ids <id,id>] [--sort confidence|id|mistake] [--order asc|desc] [--limit N]',
  '      从 JSON / 团队记忆 Markdown 导入（默认跳过已存在；--dry-run 只预览；--print 输出规范化条目；--sort / --order / --limit 控制排序与条数）',
  '  /lesson export <文件或目录> [--format json|md] [--global|--project]',
  '      [--dry-run] [--trigger <类别,类别>] [--tool <工具,工具>] [--task-type <类型,类型>]',
  '      [--min-confidence 0..1] [--max-confidence 0..1] [--ids <id,id>]',
  '      [--sort confidence|created|id] [--order asc|desc] [--limit N]',
  '      [--print]（不写文件，直接把 JSON / Markdown 输出到控制台）',
  '  /lesson stats                        统计（注入 / 正向 / 复发 / 全局）',
  '  /lesson delete <id>                  删除（不可逆）',
].join('\n');

/** 跳过明细：按原因分组并附标签（导出用 id；导入用「文件(id)」） */
export function formatSkippedLine<T extends { reason: string }>(
  skipped: readonly T[],
  label: (entry: T) => string
): string {
  if (skipped.length === 0) return '';
  const grouped = new Map<string, string[]>();
  for (const entry of skipped) {
    const labels = grouped.get(entry.reason) ?? [];
    labels.push(label(entry));
    grouped.set(entry.reason, labels);
  }
  const detail = [...grouped.entries()]
    .map(
      ([reason, labels]) =>
        `${reason} ×${labels.length}（${labels.join('、')}）`
    )
    .join('；');
  return `\n  跳过 ${skipped.length} 条：${detail}`;
}

/** 解析 `--trigger` 值；返回错误文案或类别数组（导出 / 导入共用） */
export function parseTriggerTokens(
  value: string | undefined
): BadcaseCategory[] | string {
  const tokens = (value ?? '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return `--trigger 需要一个归因类别：${BADCASE_CATEGORIES.join(' / ')}`;
  }
  const allowed: ReadonlySet<string> = new Set(BADCASE_CATEGORIES);
  const categories: BadcaseCategory[] = [];
  for (const token of tokens) {
    if (!allowed.has(token)) {
      return `--trigger 仅支持：${BADCASE_CATEGORIES.join(' / ')}`;
    }
    const category = token as BadcaseCategory;
    if (!categories.includes(category)) categories.push(category);
  }
  return categories;
}

/** 解析逗号分隔的多值参数（导出 / 导入共用） */
export function parseTagList(
  flag: string,
  value: string | undefined
): string[] | string {
  const tokens = (value ?? '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return `${flag} 需要至少一个值`;
  return [...new Set(tokens)];
}

/** 解析 `--min-confidence` / `--max-confidence` 值；返回错误文案或数字 */
export function parseConfidenceValue(
  flag: string,
  value: string | undefined
): number | string {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return `${flag} 需要 0..1 之间的数字`;
  }
  return parsed;
}

/** `/lesson export` 参数解析结果（P3-6/P3-8；把分支从命令方法里抽出来，保持可读与复杂度上限） */
export interface ParsedLessonExportArgs {
  target: string;
  format?: LessonExportFormat;
  globalOnly: boolean;
  projectOnly: boolean;
  dryRun: boolean;
  print: boolean;
  triggers: BadcaseCategory[];
  tools: string[];
  taskTypes: string[];
  minConfidence?: number;
  maxConfidence?: number;
  ids: string[];
  sort?: LessonExportSort;
  order?: LessonExportOrder;
  limit?: number;
}

export function parseLessonExportArgs(
  parts: readonly string[]
):
  | { ok: true; value: ParsedLessonExportArgs }
  | { ok: false; message: string } {
  let format: LessonExportFormat | undefined;
  let globalOnly = false;
  let projectOnly = false;
  let dryRun = false;
  let print = false;
  let minConfidence: number | undefined;
  let maxConfidence: number | undefined;
  let sort: LessonExportSort | undefined;
  let order: LessonExportOrder | undefined;
  let limit: number | undefined;
  const triggers: BadcaseCategory[] = [];
  const tools: string[] = [];
  const taskTypes: string[] = [];
  const ids: string[] = [];
  const pathParts: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '--global') {
      globalOnly = true;
      continue;
    }
    if (part === '--project') {
      projectOnly = true;
      continue;
    }
    if (part === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (part === '--print') {
      print = true;
      continue;
    }
    if (part === '--ids' || part.startsWith('--ids=')) {
      const value =
        part === '--ids' ? parts[i + 1] : part.slice('--ids='.length);
      if (part === '--ids') i++;
      const requested = (value ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (requested.length === 0) {
        return { ok: false, message: '--ids 需要至少一个教训 id' };
      }
      for (const id of requested) {
        if (!ids.includes(id)) ids.push(id);
      }
      continue;
    }
    if (part === '--format' || part.startsWith('--format=')) {
      const value =
        part === '--format' ? parts[i + 1] : part.slice('--format='.length);
      if (part === '--format') i++;
      if (value !== 'json' && value !== 'md') {
        return { ok: false, message: '--format 仅支持 json 或 md' };
      }
      format = value;
      continue;
    }
    if (part === '--trigger' || part.startsWith('--trigger=')) {
      const value =
        part === '--trigger' ? parts[i + 1] : part.slice('--trigger='.length);
      if (part === '--trigger') i++;
      const categories = parseTriggerTokens(value);
      if (typeof categories === 'string') {
        return { ok: false, message: categories };
      }
      for (const category of categories) {
        if (!triggers.includes(category)) triggers.push(category);
      }
      continue;
    }
    if (part === '--min-confidence' || part.startsWith('--min-confidence=')) {
      const value =
        part === '--min-confidence'
          ? parts[i + 1]
          : part.slice('--min-confidence='.length);
      if (part === '--min-confidence') i++;
      const parsed = parseConfidenceValue('--min-confidence', value);
      if (typeof parsed === 'string') {
        return { ok: false, message: parsed };
      }
      minConfidence = parsed;
      continue;
    }
    if (part === '--tool' || part.startsWith('--tool=')) {
      const value =
        part === '--tool' ? parts[i + 1] : part.slice('--tool='.length);
      if (part === '--tool') i++;
      const parsed = parseTagList('--tool', value);
      if (typeof parsed === 'string') return { ok: false, message: parsed };
      for (const tool of parsed) {
        if (!tools.includes(tool)) tools.push(tool);
      }
      continue;
    }
    if (part === '--task-type' || part.startsWith('--task-type=')) {
      const value =
        part === '--task-type'
          ? parts[i + 1]
          : part.slice('--task-type='.length);
      if (part === '--task-type') i++;
      const parsed = parseTagList('--task-type', value);
      if (typeof parsed === 'string') return { ok: false, message: parsed };
      for (const taskType of parsed) {
        if (!taskTypes.includes(taskType)) taskTypes.push(taskType);
      }
      continue;
    }
    if (part === '--max-confidence' || part.startsWith('--max-confidence=')) {
      const value =
        part === '--max-confidence'
          ? parts[i + 1]
          : part.slice('--max-confidence='.length);
      if (part === '--max-confidence') i++;
      const parsed = parseConfidenceValue('--max-confidence', value);
      if (typeof parsed === 'string') {
        return { ok: false, message: parsed };
      }
      maxConfidence = parsed;
      continue;
    }
    if (part === '--sort' || part.startsWith('--sort=')) {
      const value =
        part === '--sort' ? parts[i + 1] : part.slice('--sort='.length);
      if (part === '--sort') i++;
      if (value !== 'confidence' && value !== 'created' && value !== 'id') {
        return {
          ok: false,
          message: '--sort 仅支持 confidence / created / id',
        };
      }
      sort = value;
      continue;
    }
    if (part === '--order' || part.startsWith('--order=')) {
      const value =
        part === '--order' ? parts[i + 1] : part.slice('--order='.length);
      if (part === '--order') i++;
      if (value !== 'asc' && value !== 'desc') {
        return { ok: false, message: '--order 仅支持 asc / desc' };
      }
      order = value;
      continue;
    }
    if (part === '--limit' || part.startsWith('--limit=')) {
      const value =
        part === '--limit' ? parts[i + 1] : part.slice('--limit='.length);
      if (part === '--limit') i++;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return { ok: false, message: '--limit 需要正整数' };
      }
      limit = parsed;
      continue;
    }
    pathParts.push(part);
  }

  if (globalOnly && projectOnly) {
    return { ok: false, message: '--global 与 --project 不能同时使用' };
  }
  const target = unquote(pathParts.join(' '));
  if (print) {
    if (target) {
      return {
        ok: false,
        message: '--print 直接输出到控制台，不接受文件路径',
      };
    }
  } else if (!target) {
    return {
      ok: false,
      message: `用法：/lesson export <文件或目录>\n${LESSON_USAGE}`,
    };
  }
  return {
    ok: true,
    value: {
      target,
      ...(format ? { format } : {}),
      globalOnly,
      projectOnly,
      dryRun,
      print,
      triggers,
      tools,
      taskTypes,
      ids,
      ...(sort ? { sort } : {}),
      ...(order ? { order } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(maxConfidence !== undefined ? { maxConfidence } : {}),
    },
  };
}

/** `/lesson import` 参数解析结果（P3-7/P3-9/P3-11/P3-13） */
export interface ParsedLessonImportArgs {
  target: string;
  update: boolean;
  dryRun: boolean;
  print: boolean;
  triggers: BadcaseCategory[];
  tools: string[];
  taskTypes: string[];
  minConfidence?: number;
  maxConfidence?: number;
  ids: string[];
  sort?: LessonImportSort;
  order?: LessonImportOrder;
  limit?: number;
}

export function parseLessonImportArgs(
  parts: readonly string[]
):
  | { ok: true; value: ParsedLessonImportArgs }
  | { ok: false; message: string } {
  let update = false;
  let dryRun = false;
  let print = false;
  let minConfidence: number | undefined;
  let maxConfidence: number | undefined;
  let sort: LessonImportSort | undefined;
  let order: LessonImportOrder | undefined;
  let limit: number | undefined;
  const triggers: BadcaseCategory[] = [];
  const tools: string[] = [];
  const taskTypes: string[] = [];
  const ids: string[] = [];
  const pathParts: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '--update') {
      update = true;
      continue;
    }
    if (part === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (part === '--print') {
      print = true;
      continue;
    }
    if (part === '--ids' || part.startsWith('--ids=')) {
      const value =
        part === '--ids' ? parts[i + 1] : part.slice('--ids='.length);
      if (part === '--ids') i++;
      const requested = (value ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (requested.length === 0) {
        return { ok: false, message: '--ids 需要至少一个教训 id' };
      }
      for (const id of requested) {
        if (!ids.includes(id)) ids.push(id);
      }
      continue;
    }
    if (part === '--trigger' || part.startsWith('--trigger=')) {
      const value =
        part === '--trigger' ? parts[i + 1] : part.slice('--trigger='.length);
      if (part === '--trigger') i++;
      const categories = parseTriggerTokens(value);
      if (typeof categories === 'string') {
        return { ok: false, message: categories };
      }
      for (const category of categories) {
        if (!triggers.includes(category)) triggers.push(category);
      }
      continue;
    }
    if (part === '--min-confidence' || part.startsWith('--min-confidence=')) {
      const value =
        part === '--min-confidence'
          ? parts[i + 1]
          : part.slice('--min-confidence='.length);
      if (part === '--min-confidence') i++;
      const parsed = parseConfidenceValue('--min-confidence', value);
      if (typeof parsed === 'string') {
        return { ok: false, message: parsed };
      }
      minConfidence = parsed;
      continue;
    }
    if (part === '--tool' || part.startsWith('--tool=')) {
      const value =
        part === '--tool' ? parts[i + 1] : part.slice('--tool='.length);
      if (part === '--tool') i++;
      const parsed = parseTagList('--tool', value);
      if (typeof parsed === 'string') return { ok: false, message: parsed };
      for (const tool of parsed) {
        if (!tools.includes(tool)) tools.push(tool);
      }
      continue;
    }
    if (part === '--task-type' || part.startsWith('--task-type=')) {
      const value =
        part === '--task-type'
          ? parts[i + 1]
          : part.slice('--task-type='.length);
      if (part === '--task-type') i++;
      const parsed = parseTagList('--task-type', value);
      if (typeof parsed === 'string') return { ok: false, message: parsed };
      for (const taskType of parsed) {
        if (!taskTypes.includes(taskType)) taskTypes.push(taskType);
      }
      continue;
    }
    if (part === '--max-confidence' || part.startsWith('--max-confidence=')) {
      const value =
        part === '--max-confidence'
          ? parts[i + 1]
          : part.slice('--max-confidence='.length);
      if (part === '--max-confidence') i++;
      const parsed = parseConfidenceValue('--max-confidence', value);
      if (typeof parsed === 'string') {
        return { ok: false, message: parsed };
      }
      maxConfidence = parsed;
      continue;
    }
    if (part === '--sort' || part.startsWith('--sort=')) {
      const value =
        part === '--sort' ? parts[i + 1] : part.slice('--sort='.length);
      if (part === '--sort') i++;
      if (value !== 'confidence' && value !== 'id' && value !== 'mistake') {
        return {
          ok: false,
          message: '--sort 仅支持 confidence / id / mistake',
        };
      }
      sort = value;
      continue;
    }
    if (part === '--order' || part.startsWith('--order=')) {
      const value =
        part === '--order' ? parts[i + 1] : part.slice('--order='.length);
      if (part === '--order') i++;
      if (value !== 'asc' && value !== 'desc') {
        return { ok: false, message: '--order 仅支持 asc / desc' };
      }
      order = value;
      continue;
    }
    if (part === '--limit' || part.startsWith('--limit=')) {
      const value =
        part === '--limit' ? parts[i + 1] : part.slice('--limit='.length);
      if (part === '--limit') i++;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return { ok: false, message: '--limit 需要正整数' };
      }
      limit = parsed;
      continue;
    }
    pathParts.push(part);
  }

  const target = unquote(pathParts.join(' '));
  if (!target) {
    return {
      ok: false,
      message: `用法：/lesson import <文件或目录> [--update]\n${LESSON_USAGE}`,
    };
  }
  return {
    ok: true,
    value: {
      target,
      update,
      dryRun,
      print,
      triggers,
      tools,
      taskTypes,
      ids,
      ...(sort ? { sort } : {}),
      ...(order ? { order } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(maxConfidence !== undefined ? { maxConfidence } : {}),
    },
  };
}

/** 命令依赖（测试注入；生产用默认实现） */
export interface LessonCommandDeps {
  store: LessonStore;
  /** 项目作用域键（项目级教训写入；与片段注入同源） */
  workspaceId: () => string;
  listSessionIds: (limit: number) => Promise<string[]>;
  readEvents: (sessionId: string, limit: number) => Promise<LiriEvent[]>;
  readScoreCutoff: () => Promise<number>;
  /** 团队记忆目录（P3-2；缺省 `resolveTeamMemoryDir()`，测试注入临时目录） */
  teamDir?: () => string;
}

/**
 * 结果构造：**不写 `type` 字段**（`'error'` / `'text'` 属状态词汇表既有取值，
 * 在本文件写裸字面量会被 `lint:state-ratchet` 判为未报备；同族命令文件同理）。
 */
export function ok(message: string, data?: unknown): CommandResult {
  return { success: true, message, data };
}

export function fail(error: string): CommandResult {
  return { success: false, error };
}

/** 去掉命令里成对包裹的引号（`"…"` / `'…'` / `「…」`） */
export function unquote(text: string): string {
  const t = text.trim();
  if (t.length < 2) return t;
  const first = t[0];
  const last = t[t.length - 1];
  if (
    (first === '"' && last === '"') ||
    (first === "'" && last === "'") ||
    (first === '「' && last === '」')
  ) {
    return t.slice(1, -1).trim();
  }
  return t;
}

/** 解析唯一教训（前缀匹配；歧义/未命中 ⇒ `lesson: null` + 文案） */
export function resolveLesson(
  store: LessonStore,
  idOrPrefix: string
): { lesson: Lesson | null; error?: string } {
  if (!idOrPrefix)
    return { lesson: null, error: `缺少教训 id\n${LESSON_USAGE}` };
  const matches = store.find(idOrPrefix);
  if (matches.length === 0) {
    return {
      lesson: null,
      error: `未找到教训：${idOrPrefix}（用 /lesson list 查看）`,
    };
  }
  if (matches.length > 1) {
    return {
      lesson: null,
      error: `教训 id 前缀「${idOrPrefix}」不唯一：${matches
        .map((l) => l.id)
        .join(', ')}`,
    };
  }
  return { lesson: matches[0] };
}

/** 统计行 */
export function statsLine(items: readonly Lesson[]): string {
  const count = (status: string): number =>
    items.filter((l) => l.status === status).length;
  return `草稿 ${count(LESSON_DRAFT)} / 生效 ${count(
    LESSON_ACTIVE
  )} / 停用 ${count(LESSON_RETIRED)}（共 ${items.length}）`;
}

/** 触发条件的人读描述 */
export function describeTrigger(lesson: Lesson): string {
  const parts: string[] = [];
  if (lesson.trigger.categories?.length)
    parts.push(`categories=${lesson.trigger.categories.join(',')}`);
  if (lesson.trigger.tools?.length)
    parts.push(`tools=${lesson.trigger.tools.join(',')}`);
  if (lesson.trigger.taskTypes?.length)
    parts.push(`taskTypes=${lesson.trigger.taskTypes.join(',')}`);
  if (lesson.trigger.keywords?.length)
    parts.push(`keywords=${lesson.trigger.keywords.join(',')}`);
  return parts.length > 0 ? parts.join('；') : '（无）';
}
