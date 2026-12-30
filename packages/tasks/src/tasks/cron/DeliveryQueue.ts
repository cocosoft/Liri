/**
 * Cron 投递重试队列
 * 基于 SQLite 持久化，支持指数退避重试、失败管理、统计查询
 */

import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { SafeInterval } from '@openliri/infra/utils/SafeInterval';
import type { CronJob, CronJobResult } from './types';

const logger = getLogger('tasks:cron:deliveryQueue');

const TABLE_DELIVERY_QUEUE = 'delivery_queue';

const DELIVERY_QUEUE_SCHEMA = `
CREATE TABLE IF NOT EXISTS delivery_queue (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_delivery_status ON delivery_queue(status);
CREATE INDEX IF NOT EXISTS idx_delivery_retry ON delivery_queue(next_retry_at);
CREATE INDEX IF NOT EXISTS idx_delivery_job ON delivery_queue(job_id);
CREATE INDEX IF NOT EXISTS idx_delivery_finished_retention ON delivery_queue(status, updated_at);
`;

export interface DeliveryQueueConfig {
  baseRetryDelayMs: number;
  maxRetryDelayMs: number;
  defaultMaxAttempts: number;
  /** completed/failed 历史记录保留期（毫秒，默认 7 天） */
  finishedRetentionMs: number;
  /** processing 占位超时恢复阈值（毫秒，默认 5 分钟） */
  processingStaleMs: number;
}

export interface DeliveryQueueEntry {
  id: string;
  jobId: string;
  payload: DeliveryPayload;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  attempts: number;
  maxAttempts: number;
  nextRetryAt?: string;
  lastError?: string;
  createdAt: string;
}

export interface DeliveryPayload {
  deliver: string;
  /** 对应运行日志条目 ID（旧队列条目缺省，重试成功后安全跳过回写） */
  runLogEntryId?: string;
  origin?: {
    platform: string;
    chatId: string;
    chatName?: string;
    threadId?: string;
  };
  result: {
    success: boolean;
    output: string;
    finalResponse: string;
    error?: string;
    durationMs: number;
  };
}

export interface DeliveryQueueStats {
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  total: number;
}

const DEFAULT_FINISHED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PROCESSING_STALE_MS = 5 * 60 * 1000;

const DEFAULT_CONFIG: DeliveryQueueConfig = {
  baseRetryDelayMs: 1000,
  maxRetryDelayMs: 60000,
  defaultMaxAttempts: 5,
  finishedRetentionMs: DEFAULT_FINISHED_RETENTION_MS,
  processingStaleMs: DEFAULT_PROCESSING_STALE_MS,
};

function rowToEntry(row: any): DeliveryQueueEntry {
  return {
    id: row.id,
    jobId: row.job_id,
    payload: JSON.parse(row.payload),
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextRetryAt: row.next_retry_at ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
  };
}

export class DeliveryQueue {
  private db: Database | null = null;
  private dbPath: string;
  private config: DeliveryQueueConfig;
  private processingTimer: SafeInterval | null = null;

  constructor(dbPath: string, config?: Partial<DeliveryQueueConfig>) {
    this.dbPath = dbPath;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /** 队列 DB 路径（用于跨进程处理锁按 DB 隔离） */
  getDbPath(): string {
    return this.dbPath;
  }

  async init(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.db = new Database(this.dbPath, (err: Error | null) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:delivery',
            action: '打开数据库失败',
          });
          reject(err);
          return;
        }
        this.db!.exec(DELIVERY_QUEUE_SCHEMA, (schemaErr) => {
          if (schemaErr) {
            handleError(schemaErr, {
              module: 'tasks:cron:delivery',
              action: '初始化表结构失败',
            });
            reject(schemaErr);
            return;
          }
          resolve();
        });
      });
    });
  }

  async close(): Promise<void> {
    this.stopAutoRetry();
    if (!this.db) return;
    return new Promise((resolve, reject) => {
      this.db!.close((err: Error | null) => {
        if (err) reject(err);
        else {
          this.db = null;
          resolve();
        }
      });
    });
  }

  private ensureDb(): Database {
    if (!this.db) {
      throw new Error('[DeliveryQueue] 数据库未初始化，请先调用 init()');
    }
    return this.db;
  }

  /** 将投递任务加入队列 */
  async enqueue(
    job: CronJob,
    result: CronJobResult,
    error?: string,
    runLogEntryId?: string
  ): Promise<string> {
    const db = this.ensureDb();
    const id = `del-${job.id}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)
      .padEnd(6, '0')}`;
    const now = new Date().toISOString();

    const payload: DeliveryPayload = {
      deliver: job.deliver,
      ...(runLogEntryId ? { runLogEntryId } : {}),
      origin: job.origin,
      result: {
        success: result.success,
        output: result.output,
        finalResponse: result.finalResponse,
        error: result.error,
        durationMs: result.durationMs,
      },
    };

    // 首次入队 next_retry_at 设为当前时间，立即可重试

    const sql = `INSERT INTO ${TABLE_DELIVERY_QUEUE}
      (id, job_id, payload, status, attempts, max_attempts, next_retry_at, last_error, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [
          id,
          job.id,
          JSON.stringify(payload),
          this.config.defaultMaxAttempts,
          now,
          error ?? null,
          now,
          Date.now(),
        ],
        (err: Error | null) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:delivery',
              action: '入队失败',
            });
            reject(err);
            return;
          }
          resolve(id);
        }
      );
    });
  }

  /** 获取待处理的投递任务（按重试时间排序） */
  async getPending(): Promise<DeliveryQueueEntry[]> {
    const db = this.ensureDb();
    const now = new Date().toISOString();

    const sql = `SELECT * FROM ${TABLE_DELIVERY_QUEUE}
      WHERE status = 'pending'
        AND next_retry_at IS NOT NULL
        AND next_retry_at <= ?
      ORDER BY next_retry_at ASC
      LIMIT 50`;

    return new Promise((resolve, reject) => {
      db.all(sql, [now], (err: Error | null, rows: any[]) => {
        if (err) {
          reject(err);
          return;
        }
        resolve((rows as any[]).map(rowToEntry));
      });
    });
  }

  /** 标记投递为处理中 */
  async markProcessing(entryId: string): Promise<void> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_DELIVERY_QUEUE} SET status = 'processing', updated_at = ? WHERE id = ?`,
        [Date.now(), entryId],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /** 标记投递成功 */
  async markCompleted(entryId: string): Promise<void> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_DELIVERY_QUEUE} SET status = 'completed', updated_at = ? WHERE id = ?`,
        [Date.now(), entryId],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /** 标记投递失败（自动计算下次重试或标记为永久失败） */
  async markFailed(entryId: string, error: string): Promise<boolean> {
    const db = this.ensureDb();
    const entry = await this.getEntry(entryId);
    if (!entry) throw new Error(`投递记录不存在: ${entryId}`);

    const newAttempts = entry.attempts + 1;

    if (newAttempts >= entry.maxAttempts) {
      await new Promise<void>((resolve, reject) => {
        db.run(
          `UPDATE ${TABLE_DELIVERY_QUEUE}
            SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
            WHERE id = ?`,
          [newAttempts, error, Date.now(), entryId],
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
      return false;
    }

    const nextRetryAt = this.computeNextRetry(newAttempts);
    await new Promise<void>((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_DELIVERY_QUEUE}
          SET status = 'pending', attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ?
          WHERE id = ?`,
        [newAttempts, error, nextRetryAt, Date.now(), entryId],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
    return true;
  }

  /** 按作业 ID 批量删除投递队列记录（IN 分块，避免 SQLite 变量上限） */
  async deleteByJobIds(jobIds: string[]): Promise<number> {
    if (jobIds.length === 0) return 0;
    const db = this.ensureDb();
    let deleted = 0;
    const DELIVERY_QUEUE_CHUNK = 500;
    for (let i = 0; i < jobIds.length; i += DELIVERY_QUEUE_CHUNK) {
      const chunk = jobIds.slice(i, i + DELIVERY_QUEUE_CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const changes = await new Promise<number>((resolve, reject) => {
        db.run(
          `DELETE FROM ${TABLE_DELIVERY_QUEUE} WHERE job_id IN (${placeholders})`,
          chunk,
          function (this: { changes?: number }, err: Error | null) {
            if (err) {
              handleError(err, {
                module: 'tasks:cron:delivery',
                action: '删除作业投递队列记录失败',
              });
              reject(err);
              return;
            }
            resolve(this.changes ?? 0);
          }
        );
      });
      deleted += changes;
    }
    return deleted;
  }

  /** 根据 ID 获取投递记录 */
  async getEntry(entryId: string): Promise<DeliveryQueueEntry | undefined> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.get(
        `SELECT * FROM ${TABLE_DELIVERY_QUEUE} WHERE id = ?`,
        [entryId],
        (err: Error | null, row: any) => {
          if (err) reject(err);
          else resolve(row ? rowToEntry(row) : undefined);
        }
      );
    });
  }

  /** 获取指定作业的所有投递记录 */
  async getEntriesByJobId(jobId: string): Promise<DeliveryQueueEntry[]> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.all(
        `SELECT * FROM ${TABLE_DELIVERY_QUEUE} WHERE job_id = ? ORDER BY created_at DESC`,
        [jobId],
        (err: Error | null, rows: any[]) => {
          if (err) reject(err);
          else resolve((rows as any[]).map(rowToEntry));
        }
      );
    });
  }

  /** 获取统计信息 */
  /** 恢复超时的 processing 占位（崩溃遗留）；未耗尽重试次数回 pending，耗尽转 failed */
  async recoverStaleProcessing(nowMs: number = Date.now()): Promise<number> {
    const db = this.ensureDb();
    const staleMs =
      Number.isFinite(this.config.processingStaleMs) &&
      this.config.processingStaleMs > 0
        ? this.config.processingStaleMs
        : DEFAULT_PROCESSING_STALE_MS;
    const cutoff = nowMs - staleMs;
    const rows = await new Promise<Array<{ id: string }>>((resolve, reject) => {
      db.all(
        `SELECT id FROM ${TABLE_DELIVERY_QUEUE}
         WHERE status = 'processing' AND updated_at < ?`,
        [cutoff],
        (err: Error | null, result: unknown[]) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:delivery',
              action: '查询超时 processing 失败',
            });
            reject(err);
            return;
          }
          resolve((result ?? []) as Array<{ id: string }>);
        }
      );
    });
    let recovered = 0;
    for (const row of rows) {
      await this.markFailed(row.id, 'processing timeout');
      recovered += 1;
    }
    return recovered;
  }

  /** 清理超过保留期的 completed/failed 历史记录（pending/processing 永不清理） */
  async pruneFinished(nowMs: number = Date.now()): Promise<number> {
    const db = this.ensureDb();
    const retentionMs =
      Number.isFinite(this.config.finishedRetentionMs) &&
      this.config.finishedRetentionMs > 0
        ? this.config.finishedRetentionMs
        : DEFAULT_FINISHED_RETENTION_MS;
    const cutoff = nowMs - retentionMs;
    return new Promise((resolve, reject) => {
      db.run(
        `DELETE FROM ${TABLE_DELIVERY_QUEUE}
         WHERE status IN ('completed', 'failed') AND updated_at < ?`,
        [cutoff],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:delivery',
              action: '清理投递历史失败',
            });
            reject(err);
            return;
          }
          resolve(this.changes ?? 0);
        }
      );
    });
  }

  async getStats(): Promise<DeliveryQueueStats> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.all(
        `SELECT
          SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) as processing,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
          COUNT(*) as total
        FROM ${TABLE_DELIVERY_QUEUE}`,
        [],
        (err: Error | null, rows: any[]) => {
          if (err) {
            reject(err);
            return;
          }
          const row = (rows as any[])[0] || {};
          resolve({
            pending: row.pending || 0,
            processing: row.processing || 0,
            completed: row.completed || 0,
            failed: row.failed || 0,
            total: row.total || 0,
          });
        }
      );
    });
  }

  /** 重试所有失败投递 */
  async retryAllFailed(): Promise<number> {
    const db = this.ensureDb();
    const now = new Date().toISOString();

    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_DELIVERY_QUEUE}
          SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = NULL, updated_at = ?
          WHERE status = 'failed'`,
        [now, Date.now()],
        function (this: any, err) {
          if (err) reject(err);
          else resolve(this.changes || 0);
        }
      );
    });
  }

  /** 重试单个失败投递 */
  async retryEntry(entryId: string): Promise<void> {
    const db = this.ensureDb();
    const now = new Date().toISOString();

    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_DELIVERY_QUEUE}
          SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = NULL, updated_at = ?
          WHERE id = ? AND status = 'failed'`,
        [now, Date.now(), entryId],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /** 清理已完成/过期的记录 */
  async cleanOlderThan(ageMs: number): Promise<number> {
    const db = this.ensureDb();
    const cutoff = Date.now() - ageMs;

    return new Promise((resolve, reject) => {
      db.run(
        `DELETE FROM ${TABLE_DELIVERY_QUEUE}
          WHERE (status = 'completed' OR status = 'failed')
          AND updated_at <= ?`,
        [cutoff],
        function (this: any, err) {
          if (err) reject(err);
          else resolve(this.changes || 0);
        }
      );
    });
  }

  /** 启动自动重试处理 */
  startAutoRetry(
    intervalMsOrHandler:
      | number
      | ((entry: DeliveryQueueEntry) => Promise<boolean>) = 5000,
    maybeIntervalMs: number = 5000
  ): void {
    const intervalMs =
      typeof intervalMsOrHandler === 'number'
        ? intervalMsOrHandler
        : maybeIntervalMs;
    const handler =
      typeof intervalMsOrHandler === 'function'
        ? intervalMsOrHandler
        : undefined;
    if (!handler) {
      throw new Error(
        'DeliveryQueue.startAutoRetry requires a delivery handler'
      );
    }
    this.processingTimer?.stop();
    this.processingTimer = null;
    this.processingTimer = new SafeInterval({
      name: 'tasks:cron:deliveryQueue:retry',
      // 重试队列是投递可靠性的存活来源，保留保活语义（不 unref）
      unref: false,
      run: () => {
        // KB-CRON-DELIVERY-PN（2026-08-29）：processNext 的 getPending() 在 try 外，
        // SQLite 查询失败会 reject → 每 5s tick 产生 unhandled rejection
        void this.processNext(handler).catch((e) => {
          void handleError(e, {
            module: 'tasks:cron:deliveryQueue',
            action: 'processNext',
          });
          logger.error('重试投递处理失败', {
            error: e instanceof Error ? e.message : String(e),
          });
        });
      },
    });
    this.processingTimer.start(intervalMs);
  }

  /** 停止自动重试 */
  stopAutoRetry(): void {
    this.processingTimer?.stop();
    this.processingTimer = null;
  }

  /** 处理下一批待重试投递 */
  async processNext(
    handler?: (entry: DeliveryQueueEntry) => Promise<boolean>
  ): Promise<number> {
    if (typeof handler !== 'function') {
      // issue #2274：无 handler 时不得把 pending 记录计为已处理（静默空转）
      return 0;
    }
    const pending = await this.getPending();
    if (pending.length === 0) return 0;

    let processed = 0;
    for (const entry of pending) {
      try {
        if (handler) {
          await this.markProcessing(entry.id);
          const ok = await handler(entry);
          if (ok) {
            await this.markCompleted(entry.id);
          } else {
            await this.markFailed(entry.id, '投递处理器返回失败');
          }
        }
        processed++;
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        await this.markFailed(entry.id, errMsg);
        processed++;
      }
    }

    return processed;
  }

  /** 计算下次重试时间（指数退避 + 随机抖动） */
  private computeNextRetry(attempt: number): string {
    const exponential = this.config.baseRetryDelayMs * Math.pow(2, attempt - 1);
    const capped = Math.min(exponential, this.config.maxRetryDelayMs);
    const jitter = Math.random() * 0.1 * capped;
    return new Date(Date.now() + capped + jitter).toISOString();
  }
}
