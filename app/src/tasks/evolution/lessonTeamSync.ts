// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 教训 ↔ 团队记忆同步（P3-2，2026-12-07）
 *
 * 设计：`dev_docs/20261207/Liri教训吸取能力设计与现状差距-20261207.md` §8-P3。
 *
 * **复用**：不新建同步通道。把全局教训镜像为 `<team-memory>/lesson-<id>.md`，
 * 由既有 `TeamMemorySyncService`（共享目录 / 网络版）负责跨机传输；本模块只做
 * 本地台账 ↔ 团队目录的文件转换与导入。
 *
 * 纪律：
 * - **默认关闭**：命令侧校验 `LIRI_LESSON_TEAM=1|true` 才允许执行；
 * - **只镜像全局教训**：项目教训永不离开本机；
 * - **不自动删除他人内容**：只撤回「本机曾同步过、且已在本机台账删除」的镜像；
 * - **失败即跳过**：内容红线 / 密钥扫描 / 过期 / 非法 id ⇒ 该条不写不导，不猜；
 * - **导入不改已有**：同 id 已在台账 ⇒ 跳过（不覆盖本地人工修改）。
 *
 * 导入的教训没有本机证据（跨机事件序号不可指回）⇒ `evidence` 留空；
 * 注入仍需 `LIRI_LESSON=1` + `LIRI_LESSON_GLOBAL=1`（与 P3-1 一致）。
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import matter from 'gray-matter';
import { configManager } from '@openliri/infra/config';
import { validateMemoryContent } from '@openliri/infra/memory';
import { getLogger } from '@openliri/infra/monitoring';
import { validatePromptSnippet } from './promptSnippet';
import { LESSON_MAX_CHARS } from './lessonApply';
import {
  LESSON_ACTIVE,
  LESSON_INITIAL_CONFIDENCE,
  LESSON_RETIRED,
  LessonStore,
  type Lesson,
  type LessonTrigger,
} from './lessons';

const logger = getLogger('tasks:evolution:lessonTeamSync');

/** 团队同步总开关（缺省关闭；仅 `1` / `true` 视为打开） */
export const LESSON_TEAM_ENABLE_ENV = 'LIRI_LESSON_TEAM';

/** 教训镜像文件前缀（同时保证文件名 = 记忆 id 安全字符集） */
export const LESSON_TEAM_FILE_PREFIX = 'lesson-';

/** 文件来源标记（只导入带此标记的文件） */
export const LESSON_TEAM_SOURCE = 'lesson';

/** 同步状态文件名（记录「本机曾同步过」的教训 id，用于删除传播） */
export const LESSON_TEAM_STATE_FILE = 'lesson-team-state.json';

/** 已知 id 最多保留条数（防止状态文件无限增长） */
export const LESSON_TEAM_KNOWN_MAX = 500;

/** 是否允许执行团队同步（kill switch；读统一配置门面，不直接读 `process.env`） */
export function isLessonTeamSyncEnabled(): boolean {
  const raw = configManager.env(LESSON_TEAM_ENABLE_ENV)?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** 跳过原因（导出与导入共用一套字面量，便于命令侧统一展示） */
export type LessonTeamSkipReason =
  | 'missing_correction'
  | 'too_long'
  | 'content_redline'
  | 'secret'
  | 'write_failed'
  | 'invalid'
  | 'unsafe_id'
  | 'not_active'
  | 'past_expiry'
  | 'existing';

/** 一条跳过记录 */
export interface LessonTeamSkippedEntry {
  source: 'export' | 'import';
  id: string;
  reason: LessonTeamSkipReason;
}

/** 同步状态（区分「本机拥有」与「从团队导入」，避免双向覆盖） */
export interface LessonTeamSyncState {
  /** 本机曾同步过的教训 id（含导出与导入） */
  knownIds: string[];
  /** 从团队导入的教训 id（只读镜像：不再向团队回写，删除也不撤回共享文件） */
  importedIds: string[];
}

/** 同步结果 */
export interface LessonTeamSyncResult {
  dir: string;
  /** 本轮写入（新增或更新）的镜像教训 id */
  written: string[];
  /** 镜像内容未变、无需重写的教训 id */
  unchanged: string[];
  /** 从团队目录导入的教训 id */
  imported: string[];
  /** 已导入副本按团队文件刷新（停用 / 正文变更）的教训 id */
  updated: string[];
  /** 本机删除 ⇒ 撤回的镜像文件对应教训 id */
  removed: string[];
  skipped: LessonTeamSkippedEntry[];
}

/** 镜像文件名（id 只允许安全字符；调用前已校验） */
export function lessonTeamFileName(id: string): string {
  return `${LESSON_TEAM_FILE_PREFIX}${id}.md`;
}

function isSafeLessonId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function timestampMs(value: unknown): number | undefined {
  const text = nonEmptyString(value);
  if (!text) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

/** 解析前端触发条件（外部输入；只保留已知字段的字符串数组） */
export function parseLessonTrigger(value: unknown): LessonTrigger {
  if (!value || typeof value !== 'object') return {};
  const raw = value as Record<string, unknown>;
  const trigger: LessonTrigger = {};
  const taskTypes = stringList(raw.taskTypes);
  const tools = stringList(raw.tools);
  const keywords = stringList(raw.keywords);
  const categories = stringList(raw.categories);
  if (taskTypes.length > 0) trigger.taskTypes = taskTypes;
  if (tools.length > 0) trigger.tools = tools;
  if (keywords.length > 0) trigger.keywords = keywords;
  if (categories.length > 0) {
    trigger.categories = categories as NonNullable<LessonTrigger['categories']>;
  }
  return trigger;
}

/** 取出 `标签：` 后的正文（`stopLabel` 之后的部分丢弃） */
function fieldAfter(body: string, label: string, stopLabel?: string): string {
  const start = body.indexOf(label);
  if (start < 0) return '';
  const rest = body.slice(start + label.length);
  const stop = stopLabel ? rest.indexOf(stopLabel) : -1;
  return (stop >= 0 ? rest.slice(0, stop) : rest).trim();
}

/**
 * 渲染一条教训的团队记忆文件（markdown + frontmatter）。
 *
 * 内容与导出侧校验同源：`correction` 为空时也会渲染（保留草稿镜像），
 * 但导出侧会跳过空 correction 的条目。
 */
export function renderLessonTeamFile(lesson: Lesson): string {
  const categories = lesson.trigger.categories ?? [];
  const frontmatter: Record<string, unknown> = {
    id: lesson.id,
    name: `教训：${categories.join(',') || '未分类'}`,
    description: lesson.mistake,
    type: 'reference',
    tags: ['lesson', ...categories.map((c) => `lesson:${c}`)],
    priority: lesson.confidence,
    createdAt: new Date(lesson.createdAt).toISOString(),
    // 用跨机稳定的时间字段（反馈时间不落 frontmatter，避免每次同步都判"已变"）。
    updatedAt: new Date(lesson.promotedAt ?? lesson.createdAt).toISOString(),
    source: LESSON_TEAM_SOURCE,
    lessonStatus: lesson.status,
    lessonConfidence: lesson.confidence,
    lessonTrigger: lesson.trigger,
  };
  if (lesson.expiresAt !== undefined) {
    frontmatter.expiresAt = new Date(lesson.expiresAt).toISOString();
  }
  if (lesson.promotedAt !== undefined) {
    frontmatter.promotedAt = new Date(lesson.promotedAt).toISOString();
  }
  if (lesson.promotionNote) frontmatter.promotionNote = lesson.promotionNote;
  const body = `错误做法：${lesson.mistake}\n\n正确做法：${lesson.correction?.trim() ?? ''}`;
  return matter.stringify({ content: body }, frontmatter);
}

/**
 * 解析一条团队记忆文件为教训（纯函数）。
 *
 * @param raw 文件原文
 * @param now 当前时间（判断是否过期）
 * @returns `lesson` 或跳过原因（二选一）
 */
export function parseLessonTeamFile(
  raw: string,
  now: number
): { lesson: Lesson | null; reason?: LessonTeamSkipReason } {
  let data: Record<string, unknown>;
  let body: string;
  try {
    const parsed = matter(raw);
    data = parsed.data as Record<string, unknown>;
    body = parsed.content;
  } catch (err) {
    logger.warn('团队教训文件解析失败，已跳过', { error: String(err) });
    return { lesson: null, reason: 'invalid' };
  }

  if (data.source !== LESSON_TEAM_SOURCE)
    return { lesson: null, reason: 'invalid' };
  const id = nonEmptyString(data.id);
  if (!id) return { lesson: null, reason: 'invalid' };
  if (!isSafeLessonId(id)) return { lesson: null, reason: 'unsafe_id' };

  const status = nonEmptyString(data.lessonStatus);
  if (status !== LESSON_ACTIVE) return { lesson: null, reason: 'not_active' };

  const expiresAt = timestampMs(data.expiresAt);
  if (expiresAt === undefined) return { lesson: null, reason: 'invalid' };
  if (expiresAt <= now) return { lesson: null, reason: 'past_expiry' };

  const correction = fieldAfter(body, '正确做法：');
  if (!correction) return { lesson: null, reason: 'missing_correction' };
  const mistake =
    nonEmptyString(data.description) ??
    fieldAfter(body, '错误做法：', '正确做法：');
  if (!mistake) return { lesson: null, reason: 'invalid' };

  const content = `错误做法：${mistake}\n正确做法：${correction}`;
  // 与注入侧同口径：超单条上限的教训本来就不会注入 ⇒ 不导入。
  if (content.length > LESSON_MAX_CHARS) {
    return { lesson: null, reason: 'too_long' };
  }
  // 与注入侧同口径：覆盖约束 / 越权 / 协议标签一律拒收（拒绝而非清洗）。
  if (!validatePromptSnippet(content).ok) {
    return { lesson: null, reason: 'content_redline' };
  }
  // 团队记忆来源属外部输入：密钥扫描 fail-closed（与 TeamMemorySyncService 上传侧同源）。
  if (!validateMemoryContent(content).valid) {
    return { lesson: null, reason: 'secret' };
  }

  const rawConfidence = data.lessonConfidence;
  const confidence =
    typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
      ? Math.min(1, Math.max(0, rawConfidence))
      : LESSON_INITIAL_CONFIDENCE;
  const createdAt = timestampMs(data.createdAt) ?? now;
  const promotedAt = timestampMs(data.promotedAt);
  const promotionNote = nonEmptyString(data.promotionNote);

  return {
    lesson: {
      id,
      scope: 'global',
      trigger: parseLessonTrigger(data.lessonTrigger),
      mistake,
      correction,
      // 跨机事件序号不可指回本机事件 ⇒ 不放证据（不编造，CS04）。
      evidence: [],
      confidence,
      status: LESSON_ACTIVE,
      hits: 0,
      positiveOutcomes: 0,
      createdAt,
      expiresAt,
      ...(promotedAt !== undefined ? { promotedAt } : {}),
      ...(promotionNote ? { promotionNote } : {}),
    },
  };
}

/** 同步状态：区分「本机拥有」与「从团队导入」（用于删除传播与防回写） */
export function loadLessonTeamSyncState(stateDir: string): LessonTeamSyncState {
  const path = join(stateDir, LESSON_TEAM_STATE_FILE);
  if (!existsSync(path)) return { knownIds: [], importedIds: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as {
      knownIds?: unknown;
      importedIds?: unknown;
    };
    return {
      knownIds: stringList(parsed.knownIds),
      importedIds: stringList(parsed.importedIds),
    };
  } catch (err) {
    // @ignore-catch — 状态文件损坏 ⇒ 按空集处理（最多重新导入一次，不伪造）
    logger.warn('团队教训同步状态解析失败，按空集处理', {
      file: path,
      error: String(err),
    });
    return { knownIds: [], importedIds: [] };
  }
}

function saveLessonTeamSyncState(
  stateDir: string,
  state: LessonTeamSyncState
): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, LESSON_TEAM_STATE_FILE);
  const tmp = `${path}.tmp`;
  const payload = {
    version: 2,
    knownIds: state.knownIds.slice(-LESSON_TEAM_KNOWN_MAX),
    importedIds: state.importedIds.slice(-LESSON_TEAM_KNOWN_MAX),
  };
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
  renameSync(tmp, path);
}

function writeFileAtomicSync(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, 'utf-8');
  renameSync(tmp, path);
}

/** 团队目录下的教训文件（只看 `lesson-*.md`） */
function listLessonTeamFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter(
      (name) => name.startsWith(LESSON_TEAM_FILE_PREFIX) && name.endsWith('.md')
    );
  } catch (err) {
    logger.warn('读取团队记忆目录失败', { dir, error: String(err) });
    return [];
  }
}

function fileId(name: string): string {
  return name.slice(LESSON_TEAM_FILE_PREFIX.length, name.length - '.md'.length);
}

/** 刷新导入副本：团队文件是副本的事实源，但本地使用统计必须保留 */
function mergeImportedCopy(local: Lesson, incoming: Lesson): Lesson {
  return {
    ...incoming,
    hits: local.hits ?? 0,
    positiveOutcomes: local.positiveOutcomes ?? 0,
    ...(local.lastAppliedAt !== undefined
      ? { lastAppliedAt: local.lastAppliedAt }
      : {}),
    ...(local.relapses !== undefined ? { relapses: local.relapses } : {}),
    ...(local.lastRelapseAt !== undefined
      ? { lastRelapseAt: local.lastRelapseAt }
      : {}),
    ...(local.relapseCandidateIds
      ? { relapseCandidateIds: local.relapseCandidateIds }
      : {}),
    ...(local.lastFeedbackAt !== undefined
      ? { lastFeedbackAt: local.lastFeedbackAt }
      : {}),
  };
}

/** 团队文件刷新只关心内容字段（本地使用统计不参与比较，避免每轮误判"已变"） */
function sameLessonContent(a: Lesson, b: Lesson): boolean {
  return (
    a.status === b.status &&
    a.mistake === b.mistake &&
    a.correction === b.correction &&
    a.confidence === b.confidence &&
    a.expiresAt === b.expiresAt &&
    a.promotedAt === b.promotedAt &&
    a.promotionNote === b.promotionNote &&
    JSON.stringify(a.trigger) === JSON.stringify(b.trigger)
  );
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8');
  } catch (err) {
    logger.warn('读取团队教训文件失败，已跳过', {
      file: path,
      error: String(err),
    });
    return null;
  }
}

/**
 * 教训与团队记忆同步（P3-2）。
 *
 * 所有权约定（避免双向互覆盖）：**提升该教训的机器拥有它**。
 * 从团队导入的副本是只读镜像 —— 不回写团队文件，也不再撤回共享文件；
 * 本机拥有的全局教训才会被镜像，本机删除即可撤回共享文件。
 *
 * 执行顺序（顺序本身是语义的）：
 * 1. **撤回 / 分类**：本机拥有且已删除 ⇒ 撤回镜像；导入副本已删除 ⇒ 不再导入也不动共享文件；
 * 2. **导入**：来源标记为 `lesson`、生效且未过期的未知镜像 ⇒ 写入本地台账；
 * 3. **刷新**：已导入副本按团队文件同步（停用 / 正文变更；保留本地使用统计）；
 * 4. **镜像**：本机拥有的全局教训写回团队目录（含停用态，供对端跳过）。
 *
 * @param options.dir 团队记忆目录（`resolveTeamMemoryDir()`）
 * @param options.store 本地教训台账
 * @param options.stateDir 同步状态目录（缺省台账目录）
 * @param options.now 当前时间（测试注入）
 */
export function syncLessonsWithTeam(options: {
  dir: string;
  store: LessonStore;
  stateDir?: string;
  now?: number;
}): LessonTeamSyncResult {
  const now = options.now ?? Date.now();
  const dir = options.dir;
  const store = options.store;
  const stateDir = options.stateDir ?? store.getDir();
  const state = loadLessonTeamSyncState(stateDir);
  const known = new Set(state.knownIds);
  const importedSet = new Set(state.importedIds);
  const localById = new Map(store.list().map((lesson) => [lesson.id, lesson]));
  const localIds = new Set(localById.keys());

  const written: string[] = [];
  const unchanged: string[] = [];
  const imported: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const skipped: LessonTeamSkippedEntry[] = [];

  const pending: string[] = [];
  const refresh: string[] = [];
  for (const name of listLessonTeamFiles(dir)) {
    const id = fileId(name);
    if (!isSafeLessonId(id)) {
      skipped.push({ source: 'import', id, reason: 'unsafe_id' });
      continue;
    }
    if (localIds.has(id)) {
      // 已导入副本：按团队文件刷新（只读镜像语义）。
      if (importedSet.has(id)) refresh.push(name);
      continue;
    }
    if (known.has(id)) {
      if (importedSet.has(id)) {
        // 本机已移除导入副本 ⇒ 不重新导入，也不撤回共享文件（它属于来源机器）。
        continue;
      }
      // 本机拥有的教训被删除 ⇒ 撤回镜像（删除传播）。
      try {
        unlinkSync(join(dir, name));
        removed.push(id);
        known.delete(id);
      } catch (err) {
        logger.warn('撤回团队教训镜像失败', { file: name, error: String(err) });
        skipped.push({ source: 'import', id, reason: 'write_failed' });
      }
      continue;
    }
    pending.push(name);
  }

  // 导入团队新增（本地没有、且从未同步过 ⇒ 不是本机删除）。
  mkdirSync(dir, { recursive: true });
  for (const name of pending) {
    const id = fileId(name);
    const raw = readTextFile(join(dir, name));
    if (raw === null) {
      skipped.push({ source: 'import', id, reason: 'invalid' });
      continue;
    }
    const parsed = parseLessonTeamFile(raw, now);
    if (!parsed.lesson) {
      skipped.push({
        source: 'import',
        id,
        reason: parsed.reason ?? 'invalid',
      });
      continue;
    }
    if (store.importLesson(parsed.lesson) === 'existing') {
      skipped.push({ source: 'import', id, reason: 'existing' });
      continue;
    }
    imported.push(id);
    localIds.add(id);
    localById.set(id, parsed.lesson);
    known.add(id);
    importedSet.add(id);
  }

  // 刷新已导入副本：团队侧停用 ⇒ 本地停用；正文/置信度变化 ⇒ 覆盖（保留本地统计）。
  for (const name of refresh) {
    const id = fileId(name);
    const local = localById.get(id);
    if (!local) continue;
    const raw = readTextFile(join(dir, name));
    if (raw === null) continue;
    const parsed = parseLessonTeamFile(raw, now);
    if (!parsed.lesson) {
      // 过期属自然生命周期，静默；其余原因如实上报（本地现状不动）。
      if (parsed.reason === 'not_active') {
        if (local.status !== LESSON_RETIRED) {
          store.disable(local, now);
          updated.push(id);
        }
        continue;
      }
      if (parsed.reason === 'past_expiry') continue;
      skipped.push({
        source: 'import',
        id,
        reason: parsed.reason ?? 'invalid',
      });
      continue;
    }
    const merged = mergeImportedCopy(local, parsed.lesson);
    if (!sameLessonContent(merged, local)) {
      store.update(merged);
      updated.push(id);
    }
  }

  // 镜像本机拥有的全局教训（项目教训与导入副本都不出本机；停用态也写，供对端跳过）。
  for (const lesson of store.list()) {
    if (lesson.scope !== 'global') continue;
    if (importedSet.has(lesson.id)) continue;
    const correction = lesson.correction?.trim();
    if (!correction) {
      skipped.push({
        source: 'export',
        id: lesson.id,
        reason: 'missing_correction',
      });
      continue;
    }
    const content = `错误做法：${lesson.mistake}\n正确做法：${correction}`;
    if (content.length > LESSON_MAX_CHARS) {
      skipped.push({ source: 'export', id: lesson.id, reason: 'too_long' });
      continue;
    }
    if (!validatePromptSnippet(content).ok) {
      skipped.push({
        source: 'export',
        id: lesson.id,
        reason: 'content_redline',
      });
      continue;
    }
    if (!validateMemoryContent(content).valid) {
      skipped.push({ source: 'export', id: lesson.id, reason: 'secret' });
      continue;
    }
    const path = join(dir, lessonTeamFileName(lesson.id));
    const rendered = renderLessonTeamFile(lesson);
    try {
      if (existsSync(path) && readFileSync(path, 'utf-8') === rendered) {
        unchanged.push(lesson.id);
      } else {
        writeFileAtomicSync(path, rendered);
        written.push(lesson.id);
      }
      known.add(lesson.id);
    } catch (err) {
      logger.warn('写入团队教训镜像失败', {
        id: lesson.id,
        error: String(err),
      });
      skipped.push({ source: 'export', id: lesson.id, reason: 'write_failed' });
    }
  }

  try {
    saveLessonTeamSyncState(stateDir, {
      knownIds: Array.from(known),
      importedIds: Array.from(importedSet),
    });
  } catch (err) {
    // @ignore-catch — 状态落盘失败 ⇒ 下次最多重新导入（不阻断本轮已完成结果）
    logger.warn('团队教训同步状态落盘失败', { stateDir, error: String(err) });
  }

  return { dir, written, unchanged, imported, updated, removed, skipped };
}
