// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `/lesson` —— 教训台账（P0，2026-12-07）
 *
 * 设计：`dev_docs/20261207/Liri教训吸取能力设计与现状差距-20261207.md` §8-P0。
 *
 *   `/lesson`                          列出教训台账
 *   `/lesson scan [会话数]`            扫描低分轮生成教训草稿（默认 5；确定性映射，不跑模型）
 *   `/lesson show <id>`                查看教训详情
 *   `/lesson set <id> --correction "…"` 补 / 修改「正确做法」
 *   `/lesson enable <id>`              启用（必须先补 correction）
 *   `/lesson disable <id>`             停用
 *   `/lesson confirm <id>`             记录一次正向确认
 *   `/lesson promote <id> --confirm "…"` 提升为全局教训（P3；全局注入默认关闭）
 *   `/lesson sync`                     与团队记忆目录同步全局教训（P3-2；默认关闭）
 *   `/lesson import <文件或目录> [--update] [--dry-run] [--print] [--trigger …] [--tool …] [--task-type …] [--min-confidence …] [--max-confidence …] [--ids …] [--sort …] [--order …] [--limit …]` 从 JSON / 团队记忆 Markdown 导入（P3-3/5/7/9/11/13；只落草稿）
 *   `/lesson export <文件或目录> [--dry-run] [--trigger …] [--tool …] [--task-type …] [--min-confidence …] [--max-confidence …] [--ids …] [--sort …] [--order …] [--limit …] [--print]` 导出生效教训（P3-4/6/8/10/12）
 *   `/lesson stats`                    统计（注入 / 正向 / 复发 / 全局）
 *   `/lesson delete <id>`              删除（不可逆）
 *
 * **P0 只落库**：不注入上下文、不改提示词 ⇒ 对模型行为零影响；`enable` 也不接线到装配层。
 */

import type { CommandContext, CommandResult } from '@modules/commands';
import type { LiriEvent } from '@modules/session/types/events';
import { resolveTeamMemoryDir } from '@openliri/infra/environment';
import {
  applyLessonRelapses,
  BADCASE_CATEGORIES,
  buildLearningCandidates,
  buildLessonDrafts,
  collectTurnQualityTimes,
  confirmLessonPositive,
  LEARNING_SCAN_DEFAULT_SESSIONS,
  LEARNING_SCAN_EVENTS_PER_SESSION,
  LEARNING_SCAN_EVENT_TYPES,
  LESSON_ACTIVE,
  LESSON_DRAFT,
  LESSON_GLOBAL_TTL_DAYS,
  LESSON_RETIRED,
  LESSON_RETIRE_CONFIDENCE,
  LESSON_RETIRE_RELAPSES,
  LESSON_TEAM_ENABLE_ENV,
  LessonStore,
  exportLessonsToPath,
  importLessonsFromPath,
  isLessonTeamSyncEnabled,
  shortImportFileName,
  type BadcaseCategory,
  type LessonExportFormat,
  type LessonExportOrder,
  type LessonExportSort,
  type LessonImportOrder,
  type LessonImportSort,
  renderLessonSection,
  selectActiveLessons,
  syncLessonsWithTeam,
  type Lesson,
  type LessonFeedbackCandidate,
} from '@modules/tasks';
// 项目作用域键（项目根归一）；创建与后续召回必须同源
import {
  isLessonGlobalEnabled,
  LESSON_ENABLE_ENV,
  LESSON_GLOBAL_ENABLE_ENV,
  promptSnippetWorkspaceId,
} from '@modules/context';

const LESSON_USAGE = [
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
function formatSkippedLine<T extends { reason: string }>(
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
function parseTriggerTokens(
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
function parseTagList(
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
function parseConfidenceValue(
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
interface ParsedLessonExportArgs {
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

function parseLessonExportArgs(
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
interface ParsedLessonImportArgs {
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

function parseLessonImportArgs(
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
function ok(message: string, data?: unknown): CommandResult {
  return { success: true, message, data };
}

function fail(error: string): CommandResult {
  return { success: false, error };
}

/** 去掉命令里成对包裹的引号（`"…"` / `'…'` / `「…」`） */
function unquote(text: string): string {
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
function resolveLesson(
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
function statsLine(items: readonly Lesson[]): string {
  const count = (status: string): number =>
    items.filter((l) => l.status === status).length;
  return `草稿 ${count(LESSON_DRAFT)} / 生效 ${count(
    LESSON_ACTIVE
  )} / 停用 ${count(LESSON_RETIRED)}（共 ${items.length}）`;
}

export function createLessonCommand(deps: LessonCommandDeps) {
  return {
    async execute(
      args: string,
      _context: CommandContext
    ): Promise<CommandResult> {
      const [action = 'list', ...rest] = args.trim().split(/\s+/);
      const payload = rest.join(' ').trim();

      if (action === 'help' || action === '--help' || action === '-h') {
        return ok(LESSON_USAGE);
      }
      if (action === 'list' || action === '') return this.list();
      if (action === 'show') return this.show(payload);
      if (action === 'scan') return this.scan(payload);
      if (action === 'preview') return this.preview();
      if (action === 'set') return this.set(payload);
      if (action === 'enable') return this.enable(payload);
      if (action === 'disable') return this.disable(payload);
      if (action === 'confirm') return this.confirm(payload);
      if (action === 'promote') return this.promote(payload);
      if (action === 'sync') return this.sync();
      if (action === 'import') return this.importFile(payload);
      if (action === 'export') return this.exportLessons(payload);
      if (action === 'stats') return this.stats();
      if (action === 'delete' || action === 'rm') return this.remove(payload);
      return fail(`未知子命令：${action}\n${LESSON_USAGE}`);
    },

    list(): CommandResult {
      const items = deps.store.list();
      const rows = items.map((l) => {
        const category = l.trigger.categories?.join(',') ?? '未分类';
        const pending = l.correction ? '' : '（待补 correction）';
        const scope = l.scope === 'global' ? '（全局）' : '';
        return `  [${l.status}] ${l.id}${scope}  ${category}：${l.mistake}${pending}`;
      });
      return ok(
        [
          `教训台账（${deps.store.getDir()}）：`,
          rows.length > 0
            ? rows.join('\n')
            : '  （暂无教训；用 /lesson scan 从最近会话的低分轮生成草稿）',
          '',
          `统计：${statsLine(items)}`,
          'P0 只落库：enable 不会改变模型行为（注入在后续阶段接入）。',
        ].join('\n'),
        {
          total: items.length,
          draft: items.filter((l) => l.status === LESSON_DRAFT).length,
          active: items.filter((l) => l.status === LESSON_ACTIVE).length,
          retired: items.filter((l) => l.status === LESSON_RETIRED).length,
        }
      );
    },

    show(payload: string): CommandResult {
      const found = resolveLesson(deps.store, payload);
      if (!found.lesson) return fail(found.error ?? '教训不可用');
      const l = found.lesson;
      return ok(
        [
          `教训 ${l.id}`,
          `  状态：${l.status}`,
          `  作用域：${l.scope}${
            l.workspaceId
              ? `（${l.workspaceId}）`
              : l.scope === 'global'
                ? `（跨项目；需 ${LESSON_GLOBAL_ENABLE_ENV}=1 才注入）`
                : ''
          }`,
          `  触发：${describeTrigger(l)}`,
          `  错误做法：${l.mistake}`,
          `  正确做法：${l.correction ?? '（未补；用 /lesson set 补后再 enable）'}`,
          '  证据：',
          ...l.evidence.map(
            (e) =>
              `    - ${e.sessionId}#${e.turnNumber} seq=[${e.eventSeqs.join(
                ','
              )}]${e.attribution ? ` attr=${e.attribution}` : ''}（${
                e.source
              }）`
          ),
          `  置信度：${l.confidence.toFixed(2)} / 命中 ${l.hits} / 正向 ${l.positiveOutcomes} / 复发 ${l.relapses ?? 0}`,
          ...(l.lastRelapseAt
            ? [`  最近复发：${new Date(l.lastRelapseAt).toISOString()}`]
            : []),
          ...(l.promotedAt
            ? [
                `  提升于：${new Date(l.promotedAt).toISOString()}${
                  l.promotionNote ? `（理由：${l.promotionNote}）` : ''
                }`,
              ]
            : []),
          `  创建：${new Date(l.createdAt).toISOString()}`,
          ...(l.expiresAt
            ? [`  有效期至：${new Date(l.expiresAt).toISOString()}`]
            : []),
          ...(l.retiredAt
            ? [`  停用于：${new Date(l.retiredAt).toISOString()}`]
            : []),
        ].join('\n'),
        { id: l.id, status: l.status, scope: l.scope }
      );
    },

    async scan(payload: string): Promise<CommandResult> {
      const parsed = payload ? Number(payload) : LEARNING_SCAN_DEFAULT_SESSIONS;
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return fail(`会话数必须是正整数：${payload}`);
      }
      let sessionIds: string[];
      try {
        sessionIds = await deps.listSessionIds(parsed);
      } catch (e) {
        return fail(
          `读取会话列表失败：${e instanceof Error ? e.message : String(e)}`
        );
      }
      if (sessionIds.length === 0) {
        return ok('没有可扫描的会话（还没有已落盘的会话事件）');
      }

      const cutoff = await deps.readScoreCutoff();
      const workspaceId = deps.workspaceId();
      let created = 0;
      let existing = 0;
      let scanned = 0;
      const feedbackCandidates: LessonFeedbackCandidate[] = [];
      for (const sessionId of sessionIds) {
        let events: LiriEvent[];
        try {
          events = await deps.readEvents(
            sessionId,
            LEARNING_SCAN_EVENTS_PER_SESSION
          );
        } catch {
          // @ignore-catch — 单会话读取失败 ⇒ 跳过（不中断整轮扫描）
          continue;
        }
        scanned++;
        const candidates = buildLearningCandidates({
          sessionId,
          events,
          scoreCutoff: cutoff,
        });
        const qualityTimes = collectTurnQualityTimes(events);
        for (const candidate of candidates) {
          const time = qualityTimes.get(candidate.turnNumber);
          feedbackCandidates.push({
            id: candidate.id,
            category: candidate.category,
            ...(time !== undefined ? { time } : {}),
          });
        }
        const drafts = buildLessonDrafts({
          events,
          candidates,
          scope: 'project',
          workspaceId,
        });
        for (const draft of drafts) {
          if (deps.store.save(draft) === 'created') created++;
          else existing++;
        }
      }

      // P2：复发结算 —— 同类 badcase 再次出现 ⇒ 扣置信度，达阈值自动停用。
      const relapseChanges = applyLessonRelapses(deps.store.list(), {
        workspaceId,
        candidates: feedbackCandidates,
        now: Date.now(),
      });
      for (const change of relapseChanges) deps.store.update(change.lesson);
      const newRelapses = relapseChanges.reduce(
        (sum, change) => sum + change.newRelapses,
        0
      );
      const autoRetired = relapseChanges.filter((c) => c.retired).length;

      const items = deps.store.list();
      return ok(
        [
          `已扫描 ${scanned} 个会话（低分阈值 ${cutoff}）：新增教训草稿 ${created} 条，已存在 ${existing} 条。`,
          `复发结算：新增 ${newRelapses} 次（${relapseChanges.length} 条教训），自动停用 ${autoRetired} 条；门槛：复发 ≥ ${LESSON_RETIRE_RELAPSES} 或置信度 < ${LESSON_RETIRE_CONFIDENCE}。`,
          `统计：${statsLine(items)}`,
          '草稿不含「正确做法」：用 /lesson set <id> --correction "…" 补齐后再 enable。',
        ].join('\n'),
        {
          created,
          existing,
          scannedSessions: scanned,
          newRelapses,
          autoRetired,
        }
      );
    },

    preview(): CommandResult {
      const workspaceId = deps.workspaceId();
      const includeGlobal = isLessonGlobalEnabled();
      const selected = selectActiveLessons(deps.store.list(), {
        workspaceId,
        includeGlobal,
      });
      const rendered = renderLessonSection(selected);
      const skipLine =
        rendered.skipped.length > 0
          ? `；跳过 ${rendered.skipped.length} 条：${rendered.skipped
              .map((s) => `${s.id}:${s.reason}`)
              .join('、')}`
          : '';
      return ok(
        [
          `教训预览（项目 ${workspaceId}；全局教训${
            includeGlobal ? '已纳入' : '未纳入'
          }）：`,
          rendered.text
            ? ''
            : '  无可用教训（需 lesson_active + 已补 correction + 未过期 + 作用域匹配）',
          ...(rendered.text ? [rendered.text, ''] : []),
          `注入 ${rendered.injected.length} 条 / ${rendered.text.length} 字符${skipLine}`,
          `注入还需总开关 ${LESSON_ENABLE_ENV}=1（当前默认关闭）；全局教训另需 ${LESSON_GLOBAL_ENABLE_ENV}=1。`,
        ].join('\n'),
        {
          injected: rendered.injected.length,
          chars: rendered.text.length,
          skipped: rendered.skipped.length,
        }
      );
    },

    set(payload: string): CommandResult {
      const [idOrPrefix = '', ...flagParts] = payload.split(/\s+/);
      const flagIndex = flagParts.findIndex(
        (part) => part === '--correction' || part.startsWith('--correction=')
      );
      if (!idOrPrefix || flagIndex < 0) {
        return fail(
          `用法：/lesson set <id> --correction "正确做法"\n${LESSON_USAGE}`
        );
      }
      const inline = flagParts[flagIndex].startsWith('--correction=')
        ? flagParts[flagIndex].slice('--correction='.length)
        : '';
      const correction = unquote(
        [inline, ...flagParts.slice(flagIndex + 1)].join(' ').trim()
      );
      if (!correction) {
        return fail(
          `「正确做法」不能为空：/lesson set <id> --correction "正确做法"`
        );
      }
      const found = resolveLesson(deps.store, idOrPrefix);
      if (!found.lesson) return fail(found.error ?? '教训不可用');
      const lesson = found.lesson;
      if (lesson.status === LESSON_RETIRED) {
        return fail(
          `教训 ${lesson.id} 已停用，不能再修改（可重新 scan 或删除）`
        );
      }
      const updated = deps.store.setCorrection(lesson, correction);
      if (!updated) return fail(`教训 ${lesson.id} 更新失败（状态未变）`);
      return ok(
        `已更新教训 ${updated.id} 的「正确做法」；${
          updated.status === LESSON_DRAFT
            ? `可执行 /lesson enable ${updated.id} 启用`
            : '当前已启用'
        }`,
        { id: updated.id, status: updated.status }
      );
    },

    enable(payload: string): CommandResult {
      const found = resolveLesson(deps.store, payload);
      if (!found.lesson) return fail(found.error ?? '教训不可用');
      const lesson = found.lesson;
      if (lesson.status === LESSON_ACTIVE) {
        return ok(`教训 ${lesson.id} 已启用（未重复启用）`);
      }
      if (lesson.status === LESSON_RETIRED) {
        return fail(`教训 ${lesson.id} 已停用，不能重新启用`);
      }
      if (!lesson.correction?.trim()) {
        return fail(
          `教训 ${lesson.id} 还缺「正确做法」：先执行 /lesson set ${lesson.id} --correction "正确做法"，再 enable`
        );
      }
      const updated = deps.store.enable(lesson);
      if (!updated) return fail(`教训 ${lesson.id} 启用失败（状态未变）`);
      return ok(
        [
          `已启用教训 ${updated.id}（有效期至 ${new Date(
            updated.expiresAt ?? Date.now()
          ).toISOString()}）`,
          '注入还需总开关 LIRI_LESSON=1（默认关闭）；可先用 /lesson preview 查看。',
        ].join('\n'),
        { id: updated.id, status: updated.status }
      );
    },

    disable(payload: string): CommandResult {
      const found = resolveLesson(deps.store, payload);
      if (!found.lesson) return fail(found.error ?? '教训不可用');
      const lesson = found.lesson;
      if (lesson.status === LESSON_RETIRED) {
        return ok(`教训 ${lesson.id} 已停用（未重复操作）`);
      }
      const updated = deps.store.disable(lesson);
      return ok(`已停用教训 ${updated.id}`, {
        id: updated.id,
        status: updated.status,
      });
    },

    confirm(payload: string): CommandResult {
      const found = resolveLesson(deps.store, payload);
      if (!found.lesson) return fail(found.error ?? '教训不可用');
      const lesson = found.lesson;
      if (lesson.status !== LESSON_ACTIVE) {
        return fail(
          `教训 ${lesson.id} 当前状态 ${lesson.status}，只有生效教训可正向确认`
        );
      }
      const updated = confirmLessonPositive(lesson);
      deps.store.update(updated);
      return ok(
        `已记录教训 ${updated.id} 的正向确认：正向 ${updated.positiveOutcomes}，置信度 ${lesson.confidence.toFixed(
          2
        )} → ${updated.confidence.toFixed(2)}`,
        {
          id: updated.id,
          confidence: updated.confidence,
          positiveOutcomes: updated.positiveOutcomes,
        }
      );
    },

    promote(payload: string): CommandResult {
      const [idOrPrefix = '', ...flagParts] = payload.split(/\s+/);
      const flagIndex = flagParts.findIndex(
        (part) => part === '--confirm' || part.startsWith('--confirm=')
      );
      if (!idOrPrefix || flagIndex < 0) {
        return fail(
          `用法：/lesson promote <id> --confirm "提升理由"（理由必填）\n${LESSON_USAGE}`
        );
      }
      const inline = flagParts[flagIndex].startsWith('--confirm=')
        ? flagParts[flagIndex].slice('--confirm='.length)
        : '';
      const note = unquote(
        [inline, ...flagParts.slice(flagIndex + 1)].join(' ').trim()
      );
      if (!note) {
        return fail(
          `提升理由不能为空：/lesson promote <id> --confirm "为什么值得跨项目共享"`
        );
      }
      const found = resolveLesson(deps.store, idOrPrefix);
      if (!found.lesson) return fail(found.error ?? '教训不可用');
      const lesson = found.lesson;
      if (lesson.scope === 'global') {
        return ok(`教训 ${lesson.id} 已是全局教训（无需重复提升）`);
      }
      if (lesson.status !== LESSON_ACTIVE) {
        return fail(
          `教训 ${lesson.id} 当前状态 ${lesson.status}，只有已生效的项目教训可提升为全局`
        );
      }
      const promoted = deps.store.promote(lesson, note);
      if (!promoted)
        return fail(`教训 ${lesson.id} 提升失败（状态或理由不满足）`);
      return ok(
        [
          `已将教训 ${promoted.id} 提升为全局教训（理由：${promoted.promotionNote}）`,
          `有效期至 ${new Date(
            promoted.expiresAt ?? Date.now()
          ).toISOString()}（全局 ${LESSON_GLOBAL_TTL_DAYS} 天）`,
          `全局注入默认关闭：需同时设置 ${LESSON_ENABLE_ENV}=1 与 ${LESSON_GLOBAL_ENABLE_ENV}=1。`,
        ].join('\n'),
        {
          id: promoted.id,
          scope: promoted.scope,
          expiresAt: promoted.expiresAt,
        }
      );
    },

    sync(): CommandResult {
      if (!isLessonTeamSyncEnabled()) {
        return fail(
          `团队记忆同步未启用：设置 ${LESSON_TEAM_ENABLE_ENV}=1 后重试（默认关闭，避免误共享）`
        );
      }
      const dir = deps.teamDir?.() ?? resolveTeamMemoryDir();
      const result = syncLessonsWithTeam({ dir, store: deps.store });
      const skipLine =
        result.skipped.length > 0
          ? `\n  跳过 ${result.skipped.length} 条：${result.skipped
              .map((entry) => `${entry.source}:${entry.id}:${entry.reason}`)
              .join('、')}`
          : '';
      return ok(
        [
          `团队记忆同步（${dir}）：`,
          `  镜像：写入 ${result.written.length} / 未变 ${result.unchanged.length}（仅全局教训）`,
          `  导入：新增 ${result.imported.length} / 更新 ${result.updated.length} / 撤回 ${result.removed.length}`,
          `  提示：全局教训注入仍需 ${LESSON_ENABLE_ENV}=1 与 ${LESSON_GLOBAL_ENABLE_ENV}=1。${skipLine}`,
        ].join('\n'),
        {
          dir,
          written: result.written.length,
          unchanged: result.unchanged.length,
          imported: result.imported.length,
          updated: result.updated.length,
          removed: result.removed.length,
          skipped: result.skipped.length,
        }
      );
    },

    importFile(payload: string): CommandResult {
      const parsed = parseLessonImportArgs(
        payload.split(/\s+/).filter(Boolean)
      );
      if (!parsed.ok) return fail(parsed.message);
      const {
        target,
        update,
        dryRun,
        print,
        triggers,
        tools,
        taskTypes,
        minConfidence,
        maxConfidence,
        ids,
        sort,
        order,
        limit,
      } = parsed.value;
      const result = importLessonsFromPath({
        path: target,
        store: deps.store,
        workspaceId: deps.workspaceId(),
        ...(update ? { update: true } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(print ? { print: true } : {}),
        ...(triggers.length > 0 ? { triggers } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(taskTypes.length > 0 ? { taskTypes } : {}),
        ...(minConfidence !== undefined ? { minConfidence } : {}),
        ...(maxConfidence !== undefined ? { maxConfidence } : {}),
        ...(ids.length > 0 ? { ids } : {}),
        ...(sort ? { sort } : {}),
        ...(order ? { order } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      const skipLine = formatSkippedLine(
        result.skipped,
        (entry) =>
          `${shortImportFileName(entry.file)}${entry.id ? `(${entry.id})` : ''}`
      );
      const filterHint =
        '\n可用 --trigger / --tool / --task-type / --min-confidence / --max-confidence / --ids 调整筛选；--sort / --order / --limit 控制排序与条数。';
      const metadata = {
        imported: result.imported.length,
        updated: result.updated.length,
        existing: result.existing.length,
        skipped: result.skipped.length,
        ...(dryRun ? { dryRun: true } : {}),
        ...(print ? { print: true } : {}),
      };
      if (result.print) {
        const willWrite = result.imported.length + result.updated.length;
        if (willWrite === 0 && result.existing.length === 0) {
          return ok(
            `[print] 没有可导入的教训（未写台账）${skipLine}${filterHint}`,
            metadata
          );
        }
        return ok(
          [
            `[print] 从 ${target} 解析到 ${willWrite} 条将写入 / ${result.existing.length} 条已存在（未写台账）${skipLine}`,
            result.content ?? '',
          ].join('\n'),
          metadata
        );
      }
      if (result.dryRun) {
        if (
          result.imported.length === 0 &&
          result.updated.length === 0 &&
          result.existing.length === 0
        ) {
          return ok(
            `[dry-run] 没有可导入的教训（未写台账）${skipLine}${filterHint}`,
            metadata
          );
        }
        return ok(
          [
            `[dry-run] 从 ${target} 导入教训（未写台账）：`,
            `  将新增草稿 ${result.imported.length} 条 / 更新 ${result.updated.length} 条 / 已存在 ${result.existing.length} 条${skipLine}`,
            '去掉 --dry-run 即写入。',
          ].join('\n'),
          metadata
        );
      }
      return ok(
        [
          `从 ${target} 导入教训：`,
          `  新增草稿 ${result.imported.length} 条 / 更新 ${result.updated.length} 条 / 已存在 ${result.existing.length} 条${skipLine}`,
          '导入只落项目级草稿：用 /lesson set <id> --correction "…" 补齐后 enable；全局教训请用 /lesson promote。',
        ].join('\n'),
        metadata
      );
    },

    exportLessons(payload: string): CommandResult {
      const parsed = parseLessonExportArgs(
        payload.split(/\s+/).filter(Boolean)
      );
      if (!parsed.ok) return fail(parsed.message);
      const {
        target,
        format,
        globalOnly,
        projectOnly,
        dryRun,
        print,
        triggers,
        tools,
        taskTypes,
        minConfidence,
        maxConfidence,
        ids,
        sort,
        order,
        limit,
      } = parsed.value;
      const result = exportLessonsToPath({
        path: target,
        store: deps.store,
        workspaceId: deps.workspaceId(),
        ...(format ? { format } : {}),
        ...(globalOnly ? { globalOnly: true } : {}),
        ...(projectOnly ? { projectOnly: true } : {}),
        ...(triggers.length > 0 ? { triggers } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(taskTypes.length > 0 ? { taskTypes } : {}),
        ...(minConfidence !== undefined ? { minConfidence } : {}),
        ...(maxConfidence !== undefined ? { maxConfidence } : {}),
        ...(ids.length > 0 ? { ids } : {}),
        ...(sort ? { sort } : {}),
        ...(order ? { order } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(print ? { print: true } : {}),
      });
      if (result.error === 'md_single_requires_one') {
        return fail(
          'Markdown 单文件导出要求恰好 1 条生效教训；请改用目录，或用 --global / --project / --trigger / --min-confidence 收窄'
        );
      }
      if (result.error === 'write_failed') {
        return fail(`导出失败：无法写入 ${result.path}`);
      }
      const skipLine = formatSkippedLine(result.skipped, (entry) => entry.id);
      const filterHint =
        '\n可用 --global / --project / --trigger / --tool / --task-type / --min-confidence / --max-confidence / --ids 调整筛选；--sort / --order / --limit 控制排序与条数。';
      if (result.print) {
        const metadata = {
          format: result.format,
          written: 0,
          planned: result.planned.length,
          print: true,
          skipped: result.skipped.length,
        };
        if (result.planned.length === 0) {
          return ok(
            `没有符合条件的生效教训（print，未写文件）${skipLine}${filterHint}`,
            metadata
          );
        }
        return ok(
          [
            `[print] ${result.planned.length} 条生效教训（${result.format}，未写文件）${skipLine}`,
            result.content ?? '',
          ].join('\n'),
          metadata
        );
      }
      if (result.dryRun) {
        const metadata = {
          path: result.path,
          format: result.format,
          written: 0,
          planned: result.planned.length,
          dryRun: true,
          skipped: result.skipped.length,
        };
        if (result.planned.length === 0) {
          return ok(
            `没有符合条件的生效教训（dry-run，未写入文件）${skipLine}${filterHint}`,
            metadata
          );
        }
        return ok(
          [
            `[dry-run] 将导出 ${result.planned.length} 条生效教训到 ${result.path}（${result.format}），未写入文件${skipLine}`,
            `  ${result.planned.join('、')}`,
            '去掉 --dry-run 即写入。',
          ].join('\n'),
          metadata
        );
      }
      if (result.written.length === 0) {
        return ok(
          `没有符合条件的生效教训（未写入文件）${skipLine}${filterHint}`,
          {
            path: result.path,
            format: result.format,
            written: 0,
            planned: 0,
            skipped: result.skipped.length,
          }
        );
      }
      return ok(
        [
          `已导出 ${result.written.length} 条生效教训到 ${result.path}（${result.format}）${skipLine}`,
          `  ${result.written.join('、')}`,
          '提示：JSON 可用 /lesson import 在另一台机器导入为项目级草稿；全局需重新 /lesson promote。',
        ].join('\n'),
        {
          path: result.path,
          format: result.format,
          written: result.written.length,
          planned: result.planned.length,
          skipped: result.skipped.length,
        }
      );
    },

    stats(): CommandResult {
      const items = deps.store.list();
      const count = (status: Lesson['status']): number =>
        items.filter((l) => l.status === status).length;
      const active = items.filter((l) => l.status === LESSON_ACTIVE);
      const globals = items.filter((l) => l.scope === 'global');
      const sum = (pick: (l: Lesson) => number): number =>
        items.reduce((acc, l) => acc + pick(l), 0);
      const hits = sum((l) => l.hits ?? 0);
      const positives = sum((l) => l.positiveOutcomes ?? 0);
      const relapses = sum((l) => l.relapses ?? 0);
      const avg =
        active.length > 0
          ? active.reduce((acc, l) => acc + l.confidence, 0) / active.length
          : null;
      const top = active
        .filter((l) => (l.relapses ?? 0) > 0)
        .sort(
          (a, b) =>
            (b.relapses ?? 0) - (a.relapses ?? 0) || a.confidence - b.confidence
        )
        .slice(0, 5)
        .map(
          (l) =>
            `  ${l.id}  复发 ${l.relapses ?? 0}  置信度 ${l.confidence.toFixed(
              2
            )}  ${l.trigger.categories?.join(',') ?? '未分类'}`
        );
      return ok(
        [
          `教训统计（${deps.store.getDir()}）：`,
          `  草稿 ${count(LESSON_DRAFT)} / 生效 ${count(
            LESSON_ACTIVE
          )} / 停用 ${count(LESSON_RETIRED)}（共 ${items.length}）`,
          `  全局教训：${globals.length} 条（${
            globals.filter((l) => l.status === LESSON_ACTIVE).length
          } 条生效；注入需 ${LESSON_GLOBAL_ENABLE_ENV}=1）`,
          `  生效平均置信度：${avg === null ? '暂无生效教训' : avg.toFixed(2)}`,
          `  注入 ${hits} 次 / 正向确认 ${positives} 次 / 复发 ${relapses} 次`,
          ...(top.length > 0 ? ['复发中的生效教训：', ...top] : []),
          `自动停用门槛：复发 ≥ ${LESSON_RETIRE_RELAPSES} 或置信度 < ${LESSON_RETIRE_CONFIDENCE}`,
        ].join('\n'),
        {
          total: items.length,
          active: active.length,
          global: globals.length,
          hits,
          positives,
          relapses,
        }
      );
    },

    remove(payload: string): CommandResult {
      // 删除不可逆：要求完整 id（前缀只用于解析歧义提示）
      const id = payload.trim();
      if (!id) return fail(`缺少教训 id\n${LESSON_USAGE}`);
      const matches = deps.store.find(id);
      if (matches.length === 0) {
        return fail(`未找到教训：${id}（用 /lesson list 查看）`);
      }
      if (matches.length > 1) {
        return fail(
          `教训 id 前缀「${id}」不唯一：${matches
            .map((l) => l.id)
            .join(', ')}（删除请用完整 id）`
        );
      }
      const lesson = matches[0];
      if (lesson.id !== id) {
        return fail(`删除需完整 id：${lesson.id}（当前只给了前缀「${id}」）`);
      }
      if (!deps.store.delete(lesson.id)) {
        return fail(`删除教训 ${lesson.id} 失败（文件不存在或写入受限）`);
      }
      return ok(`已删除教训 ${lesson.id}（不可恢复）`, { id: lesson.id });
    },
  };
}

/** 触发条件的人读描述 */
function describeTrigger(lesson: Lesson): string {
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

const lessonCommand = createLessonCommand({
  store: new LessonStore(),
  workspaceId: () => promptSnippetWorkspaceId(),
  listSessionIds: async (limit) => {
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    return await getCoreAPI().getChatManager().listRecentSessionIds(limit);
  },
  readEvents: async (sessionId, limit) => {
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    return await getCoreAPI().getChatManager().readSessionEvents(sessionId, {
      // 与 `/learn scan` 同源：含工具事件，归因才能看到 tool_failure
      types: LEARNING_SCAN_EVENT_TYPES,
      limit,
    });
  },
  readScoreCutoff: async () => {
    const { SUSPICIOUS_SCORE_THRESHOLD } = await import('@modules/evals');
    return SUSPICIOUS_SCORE_THRESHOLD;
  },
  teamDir: () => resolveTeamMemoryDir(),
});

export default lessonCommand;
