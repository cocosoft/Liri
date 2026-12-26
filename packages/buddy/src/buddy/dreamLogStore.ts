/**
 * dreamLogStore.ts — 梦境审计日志存储模块
 *
 * 记录 AutoDream 每次梦境事件（开始/完成/失败/跳过）作为本地审计 JSONL；
 * `/v1/buddy/dreams` 已改读 DB `dream_cycles`，本模块不再承担对外统计/查询真源。
 *
 * 持久化到 ~/.pyapp/data/buddy-dream-log.jsonl（重启不丢失，保留最近 500 条）。
 *
 * 2026-12-25（P1-03）：
 * - 加载 Promise 去重（并发首载不会用空数组覆盖刚写入的条目）；
 * - 常规事件串行 appendFile，清空/超上限时原子重写；写入串行队列避免并发写乱序；
 * - `clearDreamLogs` 同步清空磁盘文件，重启不复活；
 * - `addDreamLogEntry` 等待落盘完成，调用方可感知顺序。
 */

import type { DreamEvent } from '@openliri/infra/chronos';
import { appendFile, mkdir, readFile } from 'fs/promises';
import { dirname } from 'path';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { resolveDataDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('buddy:dreamLog');

export interface DreamLogEntry {
  id: string;
  type: DreamEvent['type'];
  taskId: string;
  summary: string;
  sessionsCount: number;
  insightsGenerated: number;
  timestamp: number;
}

let dreamLogs: DreamLogEntry[] = [];
const MAX_LOG_ENTRIES = 500;
let logIdCounter = 0;
let loadPromise: Promise<void> | null = null;
let persistChain: Promise<void> = Promise.resolve();

export function dreamLogPath(): string {
  return `${resolveDataDir()}/buddy-dream-log.jsonl`;
}

/** 从 JSONL 文件加载历史日志（幂等；并发调用共享同一 Promise） */
function ensureLoaded(): Promise<void> {
  if (!loadPromise) {
    loadPromise = loadLogs().catch((error) => {
      loadPromise = null;
      throw error;
    });
  }
  return loadPromise;
}

async function loadLogs(): Promise<void> {
  try {
    const raw = await readFile(dreamLogPath(), 'utf-8');
    const entries: DreamLogEntry[] = raw
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line) as DreamLogEntry;
        } catch {
          return null;
        }
      })
      .filter((e): e is DreamLogEntry => e !== null);
    dreamLogs = entries.slice(-MAX_LOG_ENTRIES);
    logIdCounter = Math.max(logIdCounter, entries.length);
    logger.info('梦境日志已加载', { count: dreamLogs.length });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      dreamLogs = [];
      return;
    }
    logger.error('读取梦境日志失败', { error: String(e) });
    throw e;
  }
}

function serializeDreamLogs(entries: DreamLogEntry[]): string {
  const content = entries.map((entry) => JSON.stringify(entry)).join('\n');
  return content.length > 0 ? `${content}\n` : '';
}

type PersistOperation =
  | { kind: 'append'; line: string }
  | { kind: 'rewrite'; content: string };

/** 串行落盘：普通追加走 appendFile，清空/超上限/首次加载截断走原子重写 */
function queuePersist(operation: PersistOperation): Promise<void> {
  const next = persistChain
    .catch(() => {
      // 上一次落盘失败不阻塞后续写入
    })
    .then(async () => {
      try {
        const file = dreamLogPath();
        if (operation.kind === 'append') {
          await mkdir(dirname(file), { recursive: true });
          await appendFile(file, operation.line, 'utf-8');
        } else {
          await writeFileAtomic(file, operation.content);
        }
      } catch (e) {
        logger.error('保存梦境日志失败', { error: String(e) });
      }
    });
  persistChain = next;
  return next;
}

export async function addDreamLogEntry(event: DreamEvent): Promise<void> {
  await ensureLoaded();
  const entry: DreamLogEntry = {
    id: `dream-${++logIdCounter}-${Date.now()}`,
    type: event.type,
    taskId: event.taskId,
    summary: event.summary,
    sessionsCount: event.sessionsCount,
    insightsGenerated: event.insightsGenerated,
    timestamp: event.timestamp,
  };

  dreamLogs.push(entry);
  if (dreamLogs.length > MAX_LOG_ENTRIES) {
    dreamLogs.splice(0, dreamLogs.length - MAX_LOG_ENTRIES);
    // 超上限：按当前内存快照原子重写，文件始终只保留最近 500 条
    await queuePersist({
      kind: 'rewrite',
      content: serializeDreamLogs(dreamLogs),
    });
    return;
  }
  await queuePersist({
    kind: 'append',
    line: `${JSON.stringify(entry)}\n`,
  });
}

export async function getDreamLogs(
  limit: number = 50,
  offset: number = 0
): Promise<{ logs: DreamLogEntry[]; total: number }> {
  await ensureLoaded();
  const sorted = [...dreamLogs].reverse();
  const total = sorted.length;
  const paged = sorted.slice(offset, offset + limit);
  return { logs: paged, total };
}

export async function getDreamLogsByType(
  type: DreamEvent['type'],
  limit: number = 50,
  offset: number = 0
): Promise<{ logs: DreamLogEntry[]; total: number }> {
  await ensureLoaded();
  const filtered = dreamLogs.filter((e) => e.type === type);
  const sorted = [...filtered].reverse();
  const total = sorted.length;
  const paged = sorted.slice(offset, offset + limit);
  return { logs: paged, total };
}

export async function clearDreamLogs(): Promise<void> {
  await ensureLoaded();
  dreamLogs.length = 0;
  await queuePersist({ kind: 'rewrite', content: '' });
}

export async function getDreamStats(): Promise<{
  totalCompleted: number;
  totalFailed: number;
  totalSessions: number;
  totalInsights: number;
  lastDreamAt: number | null;
}> {
  await ensureLoaded();
  const completed = dreamLogs.filter((e) => e.type === 'dream:completed');
  const failed = dreamLogs.filter((e) => e.type === 'dream:failed');

  return {
    totalCompleted: completed.length,
    totalFailed: failed.length,
    totalSessions: completed.reduce((sum, e) => sum + e.sessionsCount, 0),
    totalInsights: completed.reduce(
      (sum, e) => sum + e.insightsGenerated,
      0
    ),
    lastDreamAt:
      dreamLogs.length > 0
        ? Math.max(...dreamLogs.map((e) => e.timestamp))
        : null,
  };
}
