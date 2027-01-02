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
 * BackgroundTaskEvent — 统一后台任务事件（§9.3 阶段 2）
 *
 * R08-002 的配套实现：后台任务统一记录 start / skip(原因) / fail(错误) / complete(结果)
 * 四态事件。日志统一命名 `[background:{task}] {phase}`，并追加写入
 * `~/.pyapp/data/background/tasks.jsonl` 供运行状况面板聚合读取。
 */

import fs from 'fs';
import path from 'path';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { getLogger } from './logs/Logger.js';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
const logger = getLogger('observability:background-task');

export type BackgroundTaskPhase = 'start' | 'skip' | 'fail' | 'complete';

export interface BackgroundTaskEvent {
  /** 任务名（如 dream / knowledge-compile / memory-archive） */
  task: string;
  phase: BackgroundTaskPhase;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  /** skip 原因 / fail 错误 / complete 结果摘要 */
  status?: string;
  metadata?: Record<string, unknown>;
}

const TASK_LOG_DIR = 'background';
const TASK_LOG_FILE = 'tasks.jsonl';
/** 2026-12-26（Phase 27）：单文件轮转阈值与归档保留上限 */
const TASK_LOG_ROTATE_BYTES = 8 * 1024 * 1024;
const TASK_LOG_ARCHIVE_MAX_FILES = 5;
const TASK_LOG_ARCHIVE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const TASK_LOG_ARCHIVE_KEEP_DAYS = 30;
const TASK_LOG_MS_PER_DAY = 24 * 60 * 60 * 1000;

function resolveTaskLogRotateBytes(): number {
  const raw = readUtilEnv('LIRI_BACKGROUND_TASK_LOG_MB');
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed * 1024 * 1024
    : TASK_LOG_ROTATE_BYTES;
}

function taskLogDir(): string {
  return resolveDataSubDir(TASK_LOG_DIR);
}

function taskLogPath(): string {
  return path.join(taskLogDir(), TASK_LOG_FILE);
}

export interface TaskLogRotationOptions {
  dir?: string;
  maxBytes?: number;
  maxArchiveFiles?: number;
  maxArchiveTotalBytes?: number;
  now?: number;
}

function listTaskLogArchives(
  dir: string
): Array<{ file: string; mtimeMs: number; size: number }> {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('tasks-') && name.endsWith('.jsonl'))
      .map((name) => {
        const file = path.join(dir, name);
        try {
          const st = fs.statSync(file);
          return { file, mtimeMs: st.mtimeMs, size: st.size };
        } catch {
          // @ignore-catch — 并发删除/不可读归档跳过
          return null;
        }
      })
      .filter(
        (item): item is { file: string; mtimeMs: number; size: number } =>
          item !== null
      )
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
  } catch {
    // @ignore-catch — 目录不存在/不可读按无归档处理
    return [];
  }
}

function cleanupTaskLogArchives(
  dir: string,
  maxFiles: number,
  maxTotalBytes: number,
  now: number
): void {
  let keptFiles = 0;
  let keptBytes = 0;
  for (const archive of listTaskLogArchives(dir)) {
    const tooOld =
      now - archive.mtimeMs > TASK_LOG_ARCHIVE_KEEP_DAYS * TASK_LOG_MS_PER_DAY;
    const beyondCount = keptFiles >= maxFiles;
    const beyondBytes =
      keptBytes + archive.size > maxTotalBytes && keptFiles > 0;
    if (tooOld || beyondCount || beyondBytes) {
      try {
        fs.unlinkSync(archive.file);
      } catch (err) {
        // @ignore-catch — 单个归档删除失败不阻断轮转
        logger.warn('删除后台任务旧归档失败', {
          file: archive.file,
          error: String(err),
        });
      }
      continue;
    }
    keptFiles += 1;
    keptBytes += archive.size;
  }
}

/**
 * 2026-12-26（Phase 27）：当前 `tasks.jsonl` 达到阈值时重命名为归档文件，
 * 并按数量/总字节/TTL 清理旧归档；轮转失败返回 null，不阻断当前事件写入。
 */
export function rotateBackgroundTaskLogIfNeeded(
  options: TaskLogRotationOptions = {}
): string | null {
  const dir = options.dir ?? taskLogDir();
  const current = path.join(dir, TASK_LOG_FILE);
  let st: fs.Stats;
  try {
    st = fs.statSync(current);
  } catch {
    // @ignore-catch — 当前日志文件不存在属正常路径
    return null;
  }
  const maxBytes = options.maxBytes ?? resolveTaskLogRotateBytes();
  if (!st.isFile() || st.size < maxBytes) return null;
  const now = options.now ?? Date.now();
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  let archiveName = `tasks-${stamp}.jsonl`;
  let counter = 1;
  while (fs.existsSync(path.join(dir, archiveName))) {
    archiveName = `tasks-${stamp}-${counter}.jsonl`;
    counter += 1;
  }
  const archivePath = path.join(dir, archiveName);
  try {
    fs.renameSync(current, archivePath);
  } catch (err) {
    // @ignore-catch — 轮转失败保持当前文件可继续追加
    logger.warn('后台任务日志轮转失败，继续追加当前文件', {
      current,
      error: String(err),
    });
    return null;
  }
  cleanupTaskLogArchives(
    dir,
    options.maxArchiveFiles ?? TASK_LOG_ARCHIVE_MAX_FILES,
    options.maxArchiveTotalBytes ?? TASK_LOG_ARCHIVE_MAX_TOTAL_BYTES,
    now
  );
  logger.info('后台任务日志已轮转归档', {
    archivePath,
    size: st.size,
  });
  return archivePath;
}

/**
 * 统一记录后台任务事件（四态日志 + 追加 JSONL）。
 * 按 R08-002：skip / fail 至少 warn 级。
 */
export function recordBackgroundTask(event: BackgroundTaskEvent): void {
  const base = {
    task: event.task,
    phase: event.phase,
    durationMs: event.durationMs,
    status: event.status,
    ...event.metadata,
  };

  if (event.phase === 'skip' || event.phase === 'fail') {
    logger.warn(`[background:${event.task}] ${event.phase}`, base);
  } else {
    logger.info(`[background:${event.task}] ${event.phase}`, base);
  }

  try {
    const dir = taskLogDir();
    fs.mkdirSync(dir, { recursive: true });
    rotateBackgroundTaskLogIfNeeded({ dir });
    fs.appendFileSync(
      path.join(dir, TASK_LOG_FILE),
      `${JSON.stringify(event)}\n`
    );
  } catch (e) {
    // @ignore-catch — 事件日志写入失败不阻断任务本身
    logger.warn('写入后台任务事件日志失败', { error: String(e) });
  }
}

function parseTaskLogFile(file: string): BackgroundTaskEvent[] {
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const lines = raw.split('\n').filter((l) => l.trim().length > 0);
    return lines
      .map((l) => {
        try {
          const parsed: unknown = JSON.parse(l);
          // 仅接受普通对象（null/数组/原始值视为无效行，避免访问属性崩溃）
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            logger.info('后台任务事件行解析结果非对象，跳过', {
              linePreview: l.slice(0, 200),
              parsedType: parsed === null ? 'null' : typeof parsed,
            });
            return null;
          }
          return parsed as BackgroundTaskEvent;
        } catch (err) {
          logger.info('后台任务事件行解析失败', {
            linePreview: l.slice(0, 200),
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        }
      })
      .filter((e): e is BackgroundTaskEvent => e !== null);
  } catch {
    return [];
  }
}

/**
 * 读取最近的后台任务事件（按时间倒序，limit 条）。
 * 2026-12-26（Phase 27）：当前文件不足时自动回溯新→旧归档文件，保持最新优先顺序。
 */
export function getBackgroundTaskLog(
  limit = 20,
  dir: string = taskLogDir()
): BackgroundTaskEvent[] {
  if (limit <= 0) return [];
  const files = [
    path.join(dir, TASK_LOG_FILE),
    ...listTaskLogArchives(dir).map((item) => item.file),
  ];
  const newestFirst: BackgroundTaskEvent[] = [];
  let remaining = limit;
  for (const file of files) {
    if (remaining <= 0) break;
    const events = parseTaskLogFile(file);
    for (let i = events.length - 1; i >= 0 && remaining > 0; i -= 1) {
      newestFirst.push(events[i]);
      remaining -= 1;
    }
  }
  return newestFirst;
}

/**
 * 关键任务失败/持续跳过提醒（§9.3 阶段 2）
 *
 * 统计每个后台任务最近连续 fail / skip 次数（忽略中间穿插的 start/complete 重置计数），
 * 连续次数 ≥ threshold 时返回告警条目，供运行状况面板顶部展示。
 * 阈值默认 3：单次失败/跳过是常态（时间不足、扫描节流），连续 3 次才需用户关注。
 */
export function detectTaskAlerts(threshold = 3): TaskAlert[] {
  const events = getBackgroundTaskLog(200);
  const counts = new Map<
    string,
    { streak: number; last: BackgroundTaskEvent }
  >();

  for (const event of events) {
    // fail / skip 递增连续计数；start / complete 视为中断重置
    if (event.phase === 'fail' || event.phase === 'skip') {
      const entry = counts.get(event.task) ?? { streak: 0, last: event };
      entry.streak += 1;
      entry.last = event;
      counts.set(event.task, entry);
    } else {
      counts.delete(event.task);
    }
  }

  const alerts: TaskAlert[] = [];
  for (const [task, { streak, last }] of counts) {
    if (streak < threshold) continue;
    // last 只可能是 fail / skip（进入 counts 的分支已排除 start/complete）
    const phase = last.phase as 'fail' | 'skip';
    alerts.push({
      task,
      phase,
      streak,
      status: last.status ?? last.phase,
      lastAt: last.endedAt ?? last.startedAt,
    });
  }
  return alerts.sort((a, b) => b.lastAt - a.lastAt);
}

/** 任务失败提醒条目 */
export interface TaskAlert {
  task: string;
  phase: 'fail' | 'skip';
  streak: number;
  status: string;
  lastAt: number;
}
