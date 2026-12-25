/**
 * growthPersistence.ts — Buddy 成长状态持久化
 *
 * DreamGrowthTracker 的成长统计（梦境/任务/里程碑）曾为纯内存，
 * 后端重启即清零，导致"会话超过轮数却不触发成长"。
 * 现统一落盘到 ~/.pyapp/data/buddy-growth.json，重启后恢复。
 *
 * 2026-12-25（P0-01）：
 * - 落盘改走共享原子写原语 `writeFileAtomic`（唯一临时名 + rename），避免读到半截 JSON；
 * - 读取失败与"文件不存在"区分：非 ENOENT 读取错误上抛，不伪装为空状态；
 * - 损坏文件先备份为 `buddy-growth.corrupt-*.json` 再按空状态启动，保留原始字节；
 * - 保存失败上抛，由调用方决定是否记录/重试（不再静默成功）。
 */

import { readFile, rename, stat } from 'fs/promises';
import { dirname, join } from 'path';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { resolveDataDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('buddy:growthPersistence');

/** 成长状态快照（可序列化） */
export interface GrowthState {
  totalCompleted: number;
  totalSessions: number;
  totalInsights: number;
  lastCompletedDate: string;
  consecutiveDays: number;
  unlockedAchievements: string[];
  taskCompletionCount: number;
  totalTaskExp: number;
  /** 用户对话轮数（每轮用户对话递增，与梦境整理会话数 totalSessions 双计数并存） */
  userSessions: number;
  /**
   * 累计经验（2026-11-25 契约收口 A）：梦境 / 任务 / 互动都累加到此，
   * 等级与进度由 `resolveBuddyLevel(experience)` 派生 —— **唯一真源**
   */
  experience: number;
  /** 伙伴互动次数（/v1/buddy/interact 成功次数，供 /v1/buddy/stats 展示） */
  interactionCount: number;
  /** 已计入成长的梦境任务 ID（幂等键；仅保留最近 100 条） */
  processedDreamTaskIds: string[];
  /** 已计入成长的任务 ID（幂等键；仅保留最近 100 条） */
  processedTaskIds: string[];
}

export function createEmptyGrowthState(): GrowthState {
  return {
    totalCompleted: 0,
    totalSessions: 0,
    totalInsights: 0,
    lastCompletedDate: '',
    consecutiveDays: 0,
    unlockedAchievements: [],
    taskCompletionCount: 0,
    totalTaskExp: 0,
    userSessions: 0,
    experience: 0,
    interactionCount: 0,
    processedDreamTaskIds: [],
    processedTaskIds: [],
  };
}

export function growthStatePath(): string {
  return `${resolveDataDir()}/buddy-growth.json`;
}

let corruptBackupCounter = 0;

interface GrowthStateCacheEntry {
  path: string;
  mtimeMs: number;
  size: number;
  state: GrowthState;
}

/** 按 path + mtime + size 缓存最近一次解析结果；写入自身时同步刷新 */
let growthStateCache: GrowthStateCacheEntry | null = null;

function cloneGrowthState(state: GrowthState): GrowthState {
  return {
    ...state,
    unlockedAchievements: [...state.unlockedAchievements],
    processedDreamTaskIds: [...state.processedDreamTaskIds],
    processedTaskIds: [...state.processedTaskIds],
  };
}

function normalizeNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseGrowthState(parsed: unknown): GrowthState {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('buddy-growth.json root must be an object');
  }
  const state = parsed as Partial<GrowthState>;
  return {
    ...createEmptyGrowthState(),
    ...state,
    lastCompletedDate:
      typeof state.lastCompletedDate === 'string'
        ? state.lastCompletedDate
        : '',
    unlockedAchievements: Array.isArray(state.unlockedAchievements)
      ? state.unlockedAchievements.filter(
          (item): item is string => typeof item === 'string'
        )
      : [],
    processedDreamTaskIds: Array.isArray(state.processedDreamTaskIds)
      ? state.processedDreamTaskIds.filter(
          (item): item is string => typeof item === 'string'
        )
      : [],
    processedTaskIds: Array.isArray(state.processedTaskIds)
      ? state.processedTaskIds.filter(
          (item): item is string => typeof item === 'string'
        )
      : [],
    totalCompleted: normalizeNumber(state.totalCompleted),
    totalSessions: normalizeNumber(state.totalSessions),
    totalInsights: normalizeNumber(state.totalInsights),
    consecutiveDays: normalizeNumber(state.consecutiveDays),
    taskCompletionCount: normalizeNumber(state.taskCompletionCount),
    totalTaskExp: normalizeNumber(state.totalTaskExp),
    userSessions: normalizeNumber(state.userSessions),
    experience: normalizeNumber(state.experience),
    interactionCount: normalizeNumber(state.interactionCount),
  };
}

async function backupCorruptFile(file: string): Promise<string> {
  corruptBackupCounter += 1;
  const backup = join(
    dirname(file),
    `buddy-growth.corrupt-${Date.now()}-${corruptBackupCounter}.json`
  );
  await rename(file, backup);
  return backup;
}

export async function loadGrowthState(): Promise<GrowthState> {
  const file = growthStatePath();
  let fileStat: { mtimeMs: number; size: number };
  try {
    fileStat = await stat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      growthStateCache = null;
      return createEmptyGrowthState();
    }
    logger.error('读取成长状态失败', { error: String(e) });
    throw e;
  }

  if (
    growthStateCache &&
    growthStateCache.path === file &&
    growthStateCache.mtimeMs === fileStat.mtimeMs &&
    growthStateCache.size === fileStat.size
  ) {
    return cloneGrowthState(growthStateCache.state);
  }

  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      growthStateCache = null;
      return createEmptyGrowthState();
    }
    logger.error('读取成长状态失败', { error: String(e) });
    throw e;
  }

  try {
    const parsed = parseGrowthState(JSON.parse(raw));
    growthStateCache = {
      path: file,
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      state: parsed,
    };
    return cloneGrowthState(parsed);
  } catch (e) {
    let backup: string;
    try {
      backup = await backupCorruptFile(file);
    } catch (backupError) {
      logger.error('成长状态损坏且备份失败，拒绝按空状态继续', {
        error: String(e),
        backupError: String(backupError),
      });
      throw e;
    }
    growthStateCache = null;
    logger.error('成长状态文件损坏，已备份原文件并按空状态启动', {
      backup,
      error: String(e),
    });
    return createEmptyGrowthState();
  }
}

export async function saveGrowthState(state: GrowthState): Promise<void> {
  const file = growthStatePath();
  try {
    await writeFileAtomic(file, JSON.stringify(state, null, 2));
  } catch (e) {
    logger.error('保存成长状态失败', { error: String(e) });
    throw e;
  }
  // 写后不直接缓存（避免并发外部写入时 stat 与内容错配），下次读取按 mtime/size 命中或重读
  growthStateCache = null;
}
