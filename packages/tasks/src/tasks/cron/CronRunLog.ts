/**
 * Cron 运行日志持久化
 * 对标 openclaw src/cron/run-log.ts
 */

import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { CronJob, CronJobResult, CronRunStatus } from './types';

const logger = getLogger('tasks:cron:runLog');

export interface CronRunLogEntry {
  id: string;
  jobId: string;
  ts: number;
  action: 'finished';
  status: CronRunStatus;
  error?: string;
  summary?: string;
  /** Task 2-2：触发时的指令快照（不拿当前任务指令顶替） */
  prompt?: string;
  sessionId?: string;
  sessionKey?: string;
  runAtMs: number;
  /** Task 3-2：本次对应的计划发生时刻（scheduledAt，区别于实际开始 runAtMs） */
  scheduledAtMs?: number;
  durationMs?: number;
  nextRunAtMs?: number;
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  deliveryStatus?: string;
  deliveryError?: string;
}

export interface CronRunLogPage {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

const TABLE_CRON_RUN_LOGS = 'cron_run_logs';

const CRON_RUN_LOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS ${TABLE_CRON_RUN_LOGS} (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  action TEXT NOT NULL DEFAULT 'finished',
  status TEXT,
  error TEXT,
  summary TEXT,
  prompt TEXT,
  session_id TEXT,
  session_key TEXT,
  run_at_ms INTEGER NOT NULL,
  scheduled_at_ms INTEGER,
  duration_ms INTEGER,
  next_run_at_ms INTEGER,
  model TEXT,
  provider TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  delivery_status TEXT,
  delivery_error TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cron_run_logs_job ON ${TABLE_CRON_RUN_LOGS}(job_id);
CREATE INDEX IF NOT EXISTS idx_cron_run_logs_ts ON ${TABLE_CRON_RUN_LOGS}(ts);
CREATE INDEX IF NOT EXISTS idx_cron_run_logs_status ON ${TABLE_CRON_RUN_LOGS}(status);
`;

const DEFAULT_MAX_LINES_PER_JOB = 2000;
const DEFAULT_MAX_ENTRIES_PER_JOB = 2000;

function rowToEntry(row: Record<string, unknown>): CronRunLogEntry {
  return {
    id: row.id as string,
    jobId: row.job_id as string,
    ts: row.ts as number,
    action: 'finished',
    status: (row.status as CronRunStatus) ?? undefined,
    error: row.error as string | undefined,
    summary: row.summary as string | undefined,
    prompt: row.prompt as string | undefined,
    sessionId: row.session_id as string | undefined,
    sessionKey: row.session_key as string | undefined,
    runAtMs: row.run_at_ms as number,
    scheduledAtMs: (row.scheduled_at_ms as number | undefined) ?? undefined,
    durationMs: (row.duration_ms as number | undefined) ?? undefined,
    nextRunAtMs: (row.next_run_at_ms as number | undefined) ?? undefined,
    model: row.model as string | undefined,
    provider: row.provider as string | undefined,
    inputTokens: (row.input_tokens as number | undefined) ?? undefined,
    outputTokens: (row.output_tokens as number | undefined) ?? undefined,
    deliveryStatus: row.delivery_status as string | undefined,
    deliveryError: (row.delivery_error as string | undefined) ?? undefined,
  };
}

/** 运行日志条目确定性 ID（调度器入重试队列时用于关联回写） */
export function cronRunLogEntryId(jobId: string, startedAt: number): string {
  return `cron:${jobId}:${startedAt}`;
}

export class CronRunLog {
  private db: Database | null = null;
  private dbPath: string;
  private maxLinesPerJob: number;

  constructor(dbPath: string, maxLinesPerJob?: number) {
    this.dbPath = dbPath;
    this.maxLinesPerJob = maxLinesPerJob ?? DEFAULT_MAX_LINES_PER_JOB;
  }

  /** 打开数据库并初始化表 */
  async init(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.db = new Database(this.dbPath, (err: Error | null) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:runlog',
            action: '打开数据库失败',
          });
          reject(err);
          return;
        }
        this.db!.exec(CRON_RUN_LOG_SCHEMA, (schemaErr) => {
          if (schemaErr) {
            handleError(schemaErr, {
              module: 'tasks:cron:runlog',
              action: '初始化表结构失败',
            });
            reject(schemaErr);
            return;
          }
          try {
            this.db!.exec(
              `ALTER TABLE ${TABLE_CRON_RUN_LOGS} ADD COLUMN prompt TEXT`
            );
          } catch {
            // @ignore-catch — 旧库已存在 prompt 列时 ALTER 会失败，忽略即可
          }
          try {
            this.db!.exec(
              `ALTER TABLE ${TABLE_CRON_RUN_LOGS} ADD COLUMN scheduled_at_ms INTEGER`
            );
          } catch {
            // @ignore-catch — 旧库已存在 scheduled_at_ms 列时 ALTER 会失败，忽略即可
          }
          logger.info('[CronRunLog] 数据库初始化完成');
          resolve();
        });
      });
    });
  }

  /** 关闭数据库 */
  async close(): Promise<void> {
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
      throw new Error('[CronRunLog] 数据库未初始化，请先调用 init()');
    }
    return this.db;
  }

  /** 追加运行日志条目 */
  async appendEntry(entry: CronRunLogEntry): Promise<void> {
    const db = this.ensureDb();
    const now = Date.now();

    const sql = `INSERT INTO ${TABLE_CRON_RUN_LOGS}
      (id, job_id, ts, action, status, error, summary, prompt, session_id, session_key,
       run_at_ms, scheduled_at_ms, duration_ms, next_run_at_ms, model, provider,
       input_tokens, output_tokens, delivery_status, delivery_error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [
          entry.id,
          entry.jobId,
          entry.ts,
          entry.action,
          entry.status ?? null,
          entry.error ?? null,
          entry.summary ?? null,
          entry.prompt ?? null,
          entry.sessionId ?? null,
          entry.sessionKey ?? null,
          entry.runAtMs,
          entry.scheduledAtMs ?? null,
          entry.durationMs ?? null,
          entry.nextRunAtMs ?? null,
          entry.model ?? null,
          entry.provider ?? null,
          entry.inputTokens ?? null,
          entry.outputTokens ?? null,
          entry.deliveryStatus ?? null,
          entry.deliveryError ?? null,
          now,
        ],
        (err: Error | null) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:runlog',
              action: '写入日志失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /** 从结果对象快照启动器构建日志条目 */
  buildEntry(
    job: CronJob,
    result: CronJobResult,
    startedAt: number,
    nextRunAtMs?: number,
    sessionId?: string,
    sessionKey?: string,
    deliveryError?: string,
    scheduledAtMs?: number,
    deliveryStatus?: string
  ): CronRunLogEntry {
    const id = cronRunLogEntryId(job.id, startedAt);
    return {
      id,
      jobId: job.id,
      ts: startedAt,
      action: 'finished',
      status: result.success ? 'ok' : 'failed',
      error: result.error,
      // issue #2108：持久化层不存硬编码 UI 文案，仅保存实际结果摘要
      summary: result.finalResponse || result.output || undefined,
      ...(job.prompt ? { prompt: job.prompt } : {}),
      sessionId,
      sessionKey,
      runAtMs: startedAt,
      ...(scheduledAtMs !== undefined ? { scheduledAtMs } : {}),
      durationMs: result.durationMs,
      nextRunAtMs,
      model: result.model || job.model,
      provider: result.provider || job.provider,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      deliveryStatus: deliveryStatus ?? (deliveryError ? 'failed' : 'pending'),
      deliveryError,
    };
  }

  /**
   * 记录作业运行结果，并自动裁剪旧日志
   */
  async recordRun(
    job: CronJob,
    result: CronJobResult,
    startedAt: number,
    nextRunAtMs?: number,
    sessionId?: string,
    sessionKey?: string,
    deliveryError?: string,
    scheduledAtMs?: number,
    deliveryStatus?: string
  ): Promise<void> {
    const entry = this.buildEntry(
      job,
      result,
      startedAt,
      nextRunAtMs,
      sessionId,
      sessionKey,
      deliveryError,
      scheduledAtMs,
      deliveryStatus
    );
    await this.appendEntry(entry);
    await this.prune(job.id);
  }

  /** 回写运行日志投递状态（重试成功后同步最终回执） */
  async updateDeliveryStatus(
    entryId: string,
    status: string,
    deliveryError?: string | null
  ): Promise<void> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_CRON_RUN_LOGS}
         SET delivery_status = ?, delivery_error = ?
         WHERE id = ?`,
        [status, deliveryError ?? null, entryId],
        (err: Error | null) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:runlog',
              action: '更新投递状态失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /** 裁剪旧日志（保留最近 N 条） */
  private async prune(jobId: string): Promise<void> {
    const db = this.ensureDb();
    return new Promise((resolve) => {
      db.run(
        `DELETE FROM ${TABLE_CRON_RUN_LOGS}
         WHERE job_id = ? AND id NOT IN (
           SELECT id FROM ${TABLE_CRON_RUN_LOGS}
           WHERE job_id = ?
           ORDER BY ts DESC
           LIMIT ?
         )`,
        [jobId, jobId, this.maxLinesPerJob],
        (err: Error | null) => {
          if (err) {
            logger.warning('[CronRunLog] 裁剪日志失败', {
              jobId,
              error: err.message,
            });
          }
          resolve();
        }
      );
    });
  }

  /** 分页查询运行日志 */
  async queryPage(opts: {
    jobId?: string;
    jobIds?: string[];
    limit?: number;
    offset?: number;
    status?: CronRunStatus;
  }): Promise<CronRunLogPage> {
    const db = this.ensureDb();
    const limit =
      opts.limit !== undefined && Number.isFinite(opts.limit)
        ? Math.max(1, Math.min(500, Math.trunc(opts.limit)))
        : 50;
    const offset =
      opts.offset !== undefined && Number.isFinite(opts.offset)
        ? Math.max(0, Math.trunc(opts.offset))
        : 0;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (opts.jobId) {
      conditions.push('job_id = ?');
      params.push(opts.jobId);
    }
    if (opts.jobIds !== undefined) {
      if (opts.jobIds.length === 0) {
        return { entries: [], total: 0, offset, limit, hasMore: false };
      }
      // #2080：jobIds 超过 SQLite 变量安全阈值时分块查询并合并全局排序/分页
      if (opts.jobIds.length > 400) {
        return this.queryPageChunked(
          opts.jobId,
          opts.jobIds,
          opts.status,
          limit,
          offset
        );
      }
      conditions.push(`job_id IN (${opts.jobIds.map(() => '?').join(',')})`);
      params.push(...opts.jobIds);
    }
    if (opts.status) {
      conditions.push('status = ?');
      params.push(opts.status);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    return new Promise((resolve, reject) => {
      db.get(
        `SELECT COUNT(*) as total FROM ${TABLE_CRON_RUN_LOGS} ${whereClause}`,
        params,
        (err, row: any) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:runlog',
              action: '查询总数失败',
            });
            reject(err);
            return;
          }
          const total = row?.total ?? 0;

          db.all(
            `SELECT * FROM ${TABLE_CRON_RUN_LOGS} ${whereClause}
             ORDER BY ts DESC LIMIT ? OFFSET ?`,
            [...params, limit, offset],
            (err2, rows: any[]) => {
              if (err2) {
                handleError(err2, {
                  module: 'tasks:cron:runlog',
                  action: '查询日志失败',
                });
                reject(err2);
                return;
              }
              const entries = (rows ?? []).map(rowToEntry);
              resolve({
                entries,
                total,
                offset,
                limit,
                hasMore: offset + limit < total,
              });
            }
          );
        }
      );
    });
  }

  /** #2080：大 jobIds 列表分块查询，全局聚合 total + ts DESC 后分页 */
  private async queryPageChunked(
    jobId: string | undefined,
    jobIds: string[],
    status: CronRunStatus | undefined,
    limit: number,
    offset: number
  ): Promise<CronRunLogPage> {
    const db = this.ensureDb();
    const uniqueIds = [...new Set(jobIds)];
    const CHUNK = 400;
    const baseConditions: string[] = [];
    const baseParams: unknown[] = [];
    if (jobId) {
      baseConditions.push('job_id = ?');
      baseParams.push(jobId);
    }
    if (status) {
      baseConditions.push('status = ?');
      baseParams.push(status);
    }
    let total = 0;
    const allRows: any[] = [];
    const runGet = (sql: string, params: unknown[]): Promise<any> =>
      new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
      });
    const runAll = (sql: string, params: unknown[]): Promise<any[]> =>
      new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) =>
          err ? reject(err) : resolve(rows ?? [])
        );
      });
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const chunk = uniqueIds.slice(i, i + CHUNK);
      const conditions = [
        ...baseConditions,
        `job_id IN (${chunk.map(() => '?').join(',')})`,
      ];
      const params = [...baseParams, ...chunk];
      const where = `WHERE ${conditions.join(' AND ')}`;
      const countRow = await runGet(
        `SELECT COUNT(*) as total FROM ${TABLE_CRON_RUN_LOGS} ${where}`,
        params
      );
      total += Number(countRow?.total ?? 0);
      const rows = await runAll(
        `SELECT * FROM ${TABLE_CRON_RUN_LOGS} ${where} ORDER BY ts DESC`,
        params
      );
      allRows.push(...rows);
    }
    allRows.sort((a, b) => Number(b.ts) - Number(a.ts));
    return {
      entries: allRows.slice(offset, offset + limit).map(rowToEntry),
      total,
      offset,
      limit,
      hasMore: offset + limit < total,
    };
  }

  /** 获取作业总数 */
  async getTotalCount(): Promise<number> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.get(
        `SELECT COUNT(*) as total FROM ${TABLE_CRON_RUN_LOGS}`,
        [],
        (err, row: any) => {
          if (err) reject(err);
          else resolve(row?.total ?? 0);
        }
      );
    });
  }

  /** 获取指定作业的总执行次数 */
  async getCount(jobId: string): Promise<number> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.get(
        `SELECT COUNT(*) as total FROM ${TABLE_CRON_RUN_LOGS} WHERE job_id = ?`,
        [jobId],
        (err, row: any) => {
          if (err) reject(err);
          else resolve(row?.total ?? 0);
        }
      );
    });
  }

  /** 按作业 ID 批量删除运行日志（IN 分块，避免 SQLite 变量上限） */
  async deleteByJobIds(jobIds: string[]): Promise<number> {
    if (jobIds.length === 0) return 0;
    const db = this.ensureDb();
    let deleted = 0;
    const CRON_RUN_LOG_CHUNK = 500;
    for (let i = 0; i < jobIds.length; i += CRON_RUN_LOG_CHUNK) {
      const chunk = jobIds.slice(i, i + CRON_RUN_LOG_CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const changes = await new Promise<number>((resolve, reject) => {
        db.run(
          `DELETE FROM ${TABLE_CRON_RUN_LOGS} WHERE job_id IN (${placeholders})`,
          chunk,
          function (this: { changes?: number }, err: Error | null) {
            if (err) {
              handleError(err, {
                module: 'tasks:cron:runlog',
                action: '删除作业运行日志失败',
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

  /** 设置传入 db 实例（用于复用已有数据库连接） */
  setDb(db: Database): void {
    this.db = db;
  }
}
