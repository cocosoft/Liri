// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * Dream 跨进程续跑（2026-12-03）
 *
 * 背景：阶段级重试只覆盖**同一进程内**；进程在 Write/Index 之前退出时，此前只能
 * 由 `DreamCheckpoint` 标记 failed，下一轮从头再来（重复 gather + LLM 分析）。
 *
 * 本模块在 Generate 完成后落一份**最小续跑档**（只含 Write/Index 需要的输入：
 * SOUL/USER 当前内容、人格分析结果、知识文件清单与统计），下一次周期直接跳到 Write。
 *
 * 纪律：
 * - **只续跑到 Write/Index**：Gather 只读、Analyze 会产生事件与整合副作用，重跑不安全；
 * - **consume-once**：读取即删除，避免同一份旧输入被反复套用；
 * - **有界**：`DREAM_RESUME_TTL_MS`（24h）外的续跑档直接丢弃；
 * - **fail-open**：读写失败只 warn，不影响梦境周期本身（续跑是优化，不是正确性前提）。
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import { join } from 'path';

import { resolveDataSubDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { withMemoryWriteLock } from '@openliri/infra/memory/utils/MemoryWriteLock';

import type { DreamTriggerSource } from './types.js';

const logger = getLogger('dream:resume');

/** 续跑档有效期：超过后视为过期（避免旧输入套用到新状态） */
export const DREAM_RESUME_TTL_MS = 24 * 60 * 60 * 1000;

/** 续跑档文件名 */
export const DREAM_RESUME_FILE = 'resume_state.json';

/** Write / Index 所需的最小输入与周期统计 */
export interface DreamResumeState {
  /** 失败周期的 id（续跑周期会以新 id 记录，并标记 `resumedFrom`） */
  cycleId: string;
  source: DreamTriggerSource;
  savedAt: number;
  startedAt: number;
  snapshotTime: number;
  /** 已完成阶段（必须包含 `generate` 且不包含 `write` 才可续跑） */
  completedStages: string[];

  sessionsScanned: number;
  sessionsProcessed: number;
  knowledgeFilesProcessed: number;
  memoriesCreated: number;
  memoriesRefined: number;
  knowledgeFilesUpdated: number;
  soulUpdated: boolean;
  userProfileUpdated: boolean;
  soulConflicts: number;
  userConflicts: number;
  processedSessionIds: string[];
  processedKnowledgeFiles: string[];
  insights: string[];

  personalityAnalysis: string;
  soulContent: string;
  userContent: string;
  /** 仅保留 Write/Index 需要的字段（不持久化文件正文） */
  knowledgeFiles: Array<{ fileName: string }>;
}

function resumeDir(override?: string): string {
  return override ?? resolveDataSubDir('dream');
}

function resumePath(override?: string): string {
  return join(resumeDir(override), DREAM_RESUME_FILE);
}

/**
 * 形状校验 + 续跑前置条件（`generate` 已完成、`write` 未完成）。
 *
 * 只校验 Write/Index 真正会读的字段，避免把损坏/半写的续跑档带进执行路径。
 */
export function isResumableState(value: unknown): value is DreamResumeState {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Partial<DreamResumeState>;
  const stages = s.completedStages;
  if (!Array.isArray(stages)) return false;
  if (!stages.includes('generate') || stages.includes('write')) return false;
  return (
    typeof s.cycleId === 'string' &&
    typeof s.savedAt === 'number' &&
    typeof s.snapshotTime === 'number' &&
    typeof s.startedAt === 'number' &&
    typeof s.personalityAnalysis === 'string' &&
    typeof s.soulContent === 'string' &&
    typeof s.userContent === 'string' &&
    Array.isArray(s.knowledgeFiles) &&
    Array.isArray(s.processedSessionIds) &&
    Array.isArray(s.processedKnowledgeFiles) &&
    Array.isArray(s.insights)
  );
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    /* 不存在即视为已清理 */
  }
}

/**
 * 读取并**消费**续跑档（读取后删除）。
 *
 * 过期 / 损坏 / 形状不合法 ⇒ 删除并返回 `undefined`（fail-open，不阻断新周期）。
 */
export async function loadDreamResumeState(options?: {
  dir?: string;
  now?: number;
  ttlMs?: number;
}): Promise<DreamResumeState | undefined> {
  return withMemoryWriteLock(resumeDir(options?.dir), async () => {
    const path = resumePath(options?.dir);
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch {
      return undefined;
    }

    // consume-once：无论是否可用都先移除，避免同一份输入被反复套用
    await removeQuietly(path);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      logger.warn('续跑档解析失败，已丢弃', { error: String(err) });
      return undefined;
    }
    if (!isResumableState(parsed)) {
      logger.warn('续跑档形状不合法，已丢弃');
      return undefined;
    }

    const now = options?.now ?? Date.now();
    const ttlMs = options?.ttlMs ?? DREAM_RESUME_TTL_MS;
    if (now - parsed.savedAt > ttlMs) {
      logger.info('续跑档已过期，已丢弃', {
        savedAt: parsed.savedAt,
        ageMs: now - parsed.savedAt,
      });
      return undefined;
    }
    return parsed;
  });
}

/** 写入续跑档（原子替换：临时文件 + rename；失败只 warn） */
export async function saveDreamResumeState(
  state: DreamResumeState,
  options?: { dir?: string }
): Promise<void> {
  await withMemoryWriteLock(resumeDir(options?.dir), async () => {
    const path = resumePath(options?.dir);
    const tmp = `${path}.tmp`;
    try {
      await mkdir(resumeDir(options?.dir), { recursive: true });
      await writeFile(tmp, JSON.stringify(state), 'utf-8');
      await rename(tmp, path);
    } catch (err) {
      logger.warn('续跑档写入失败（不影响周期）', { error: String(err) });
      await removeQuietly(tmp);
    }
  });
}

/** 清除续跑档（Write 成功 / 永久失败后调用） */
export async function clearDreamResumeState(options?: {
  dir?: string;
}): Promise<void> {
  await withMemoryWriteLock(resumeDir(options?.dir), () =>
    removeQuietly(resumePath(options?.dir))
  );
}
