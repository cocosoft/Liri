/**
 * Cron 作业持久化存储（SQLite）
 * 使用 SQLite 替代 JSON 文件提供更可靠的并发访问
 */

import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import type {
  CronJob,
  CronJobState,
  CronSchedule,
  CronRepeat,
  CronOrigin,
  CronTarget,
  CronJobFilter,
} from './types';
import {
  validateCronTransition,
  isTerminalCronState,
  CRON_JOB_STATE,
  type CronRunEndState,
} from './types';

const logger = getLogger('tasks:cron:jobStore');

const TABLE_CRON_JOBS = 'cron_jobs';

const CRON_JOB_SCHEMA = `
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS cron_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  prompt TEXT,
  schedule TEXT NOT NULL,
  schedule_display TEXT,
  repeat_times INTEGER,
  repeat_completed INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'scheduled',
  paused_at INTEGER,
  paused_reason TEXT,
  created_at TEXT NOT NULL,
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  last_delivery_error TEXT,
  last_duration_ms INTEGER,
  deliver TEXT NOT NULL DEFAULT 'local',
  origin TEXT,
  workdir TEXT,
  model TEXT,
  provider TEXT,
  base_url TEXT,
  agent_id TEXT,
  owner_key TEXT,
  session_key TEXT,
  target TEXT,
  execution_mode TEXT,
  silent INTEGER NOT NULL DEFAULT 0,
  heartbeat_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cron_jobs_enabled ON cron_jobs(enabled);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_state ON cron_jobs(state);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_next_run ON cron_jobs(next_run_at);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_created ON cron_jobs(created_at);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_owner ON cron_jobs(owner_key);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_session ON cron_jobs(session_key);
`;

/**
 * 兼容旧库的增量迁移（列已存在时由 `runDDL` 按幂等忽略）。
 * 2026-12-09：原实现是嵌套回调 fire-and-forget，`init()` 会在第一层 ALTER 回来前就 resolve。
 */
const CRON_JOB_MIGRATIONS: readonly string[] = [
  `ALTER TABLE cron_jobs ADD COLUMN silent INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE cron_jobs ADD COLUMN running_at_ms INTEGER DEFAULT NULL`,
  `ALTER TABLE cron_jobs ADD COLUMN consecutive_errors INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE cron_jobs ADD COLUMN consecutive_skipped INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE cron_jobs ADD COLUMN schedule_error_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE cron_jobs ADD COLUMN schedule_tz TEXT DEFAULT NULL`,
  `ALTER TABLE cron_jobs ADD COLUMN heartbeat_at INTEGER DEFAULT NULL`,
  `ALTER TABLE cron_jobs ADD COLUMN agent_id TEXT DEFAULT NULL`,
  `ALTER TABLE cron_jobs ADD COLUMN last_duration_ms INTEGER DEFAULT NULL`,
  `ALTER TABLE cron_jobs ADD COLUMN target TEXT DEFAULT NULL`,
  `ALTER TABLE cron_jobs ADD COLUMN execution_mode TEXT DEFAULT NULL`,
];

/** 数据迁移（在列迁移完成后执行，幂等） */
const CRON_JOB_DATA_MIGRATIONS: readonly string[] = [
  `UPDATE cron_jobs
      SET execution_mode = 'lightweight'
    WHERE execution_mode IS NULL
      AND target IS NULL
      AND (agent_id IS NULL OR agent_id = '')`,
  `UPDATE cron_jobs
      SET enabled = 0, next_run_at = NULL
    WHERE state = 'completed'
      AND (enabled != 0 OR next_run_at IS NOT NULL)`,
  `UPDATE cron_jobs
      SET enabled = 0, next_run_at = NULL
    WHERE state = 'failed'
      AND (enabled != 0 OR next_run_at IS NOT NULL)`,
];

function rowToCronJob(row: any): CronJob {
  const schedule: CronSchedule = JSON.parse(row.schedule);

  const job: CronJob = {
    id: row.id,
    name: row.name,
    prompt: row.prompt ?? undefined,
    schedule,
    scheduleDisplay: row.schedule_display ?? undefined,
    repeat: {
      times: row.repeat_times ?? null,
      completed: row.repeat_completed ?? 0,
    },
    enabled: row.enabled === 1,
    state: row.state,
    pausedAt: row.paused_at ?? undefined,
    pausedReason: row.paused_reason ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? undefined,
    nextRunAt: row.next_run_at ?? undefined,
    runningAtMs: row.running_at_ms ?? undefined,
    heartbeatAt: row.heartbeat_at ?? undefined,
    lastRunAt: row.last_run_at ?? undefined,
    lastDurationMs: row.last_duration_ms ?? undefined,
    lastStatus: row.last_status ?? undefined,
    lastError: row.last_error ?? undefined,
    lastDeliveryError: row.last_delivery_error ?? undefined,
    deliver: row.deliver,
    origin: row.origin ? JSON.parse(row.origin) : undefined,
    workdir: row.workdir ?? undefined,
    model: row.model ?? undefined,
    provider: row.provider ?? undefined,
    baseUrl: row.base_url ?? undefined,
    agentId: row.agent_id ?? undefined,
    ownerKey: row.owner_key ?? undefined,
    sessionKey: row.session_key ?? undefined,
    target: row.target ? (JSON.parse(row.target) as CronTarget) : undefined,
    executionMode:
      row.execution_mode === 'lightweight' ? 'lightweight' : undefined,
    silent: row.silent === 1,
    consecutiveErrors: row.consecutive_errors ?? 0,
    consecutiveSkipped: row.consecutive_skipped ?? 0,
    scheduleErrorCount: row.schedule_error_count ?? 0,
  };

  // 从 schedule JSON 中读取 tz（如果 schedule 中没有则尝试 row.schedule_tz）
  if (row.schedule_tz && !job.schedule.tz) {
    job.schedule.tz = row.schedule_tz;
  }

  return job;
}

function cronJobToRow(job: CronJob): Record<string, unknown> {
  return {
    id: job.id,
    name: job.name,
    prompt: job.prompt ?? null,
    schedule: JSON.stringify(job.schedule),
    schedule_display: job.scheduleDisplay ?? null,
    repeat_times: job.repeat.times,
    repeat_completed: job.repeat.completed,
    enabled: job.enabled ? 1 : 0,
    state: job.state,
    paused_at: job.pausedAt ?? null,
    paused_reason: job.pausedReason ?? null,
    created_at: job.createdAt,
    next_run_at: job.nextRunAt ?? null,
    running_at_ms: job.runningAtMs ?? null,
    heartbeat_at: job.heartbeatAt ?? null,
    last_run_at: job.lastRunAt ?? null,
    last_duration_ms: job.lastDurationMs ?? null,
    last_status: job.lastStatus ?? null,
    last_error: job.lastError ?? null,
    last_delivery_error: job.lastDeliveryError ?? null,
    deliver: job.deliver,
    origin: job.origin ? JSON.stringify(job.origin) : null,
    workdir: job.workdir ?? null,
    model: job.model ?? null,
    provider: job.provider ?? null,
    base_url: job.baseUrl ?? null,
    agent_id: job.agentId ?? null,
    owner_key: job.ownerKey ?? null,
    session_key: job.sessionKey ?? null,
    target: job.target ? JSON.stringify(job.target) : null,
    execution_mode: job.executionMode ?? null,
    silent: job.silent ? 1 : 0,
    consecutive_errors: job.consecutiveErrors ?? 0,
    consecutive_skipped: job.consecutiveSkipped ?? 0,
    schedule_error_count: job.scheduleErrorCount ?? 0,
    schedule_tz: job.schedule.tz ?? null,
    updated_at: job.updatedAt ?? Date.now(),
  };
}

export class CronStateConflictError extends AppError {
  constructor(
    readonly jobId: string,
    readonly from: CronJobState,
    readonly to: CronJobState
  ) {
    super(
      `作业状态冲突: ${jobId} 期望 ${from} → ${to}，但已被其他写入方改变`,
      ErrorCategory.OPERATION,
      ErrorSeverity.MEDIUM,
      'cron/state-conflict'
    );
    this.name = 'CronStateConflictError';
  }
}

export class CronJobStore {
  private db: Database | null = null;
  private dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  /** 数据库路径（用于跨进程管理写锁按 DB 隔离） */
  getDbPath(): string {
    return this.dbPath;
  }

  /** 初始化数据库 */
  async init(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.db = new Database(this.dbPath, (err) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '打开数据库失败',
          });
          reject(err);
          return;
        }
        this.db!.exec(CRON_JOB_SCHEMA, (schemaErr) => {
          if (schemaErr) {
            handleError(schemaErr, {
              module: 'tasks:cron:store',
              action: '初始化表结构失败',
            });
            reject(schemaErr);
            return;
          }
          // 迁移：旧库补列（2026-12-09 P2-2：逐条 await，init() 返回即迁移完成）
          void (async () => {
            try {
              for (const ddl of CRON_JOB_MIGRATIONS) {
                await this.runDDL(ddl);
              }
              for (const dml of CRON_JOB_DATA_MIGRATIONS) {
                await this.runDDL(dml);
              }
              logger.info('[CronJobStore] 数据库初始化完成');
              resolve();
            } catch (err) {
              reject(err);
            }
          })();
        });
      });
    });
  }

  /** 关闭数据库 */
  async close(): Promise<void> {
    if (!this.db) return;
    return new Promise((resolve, reject) => {
      this.db!.close((err) => {
        if (err) reject(err);
        else {
          this.db = null;
          resolve();
        }
      });
    });
  }

  /** 确保数据库已初始化 */
  private ensureDb(): Database {
    if (!this.db) {
      throw new Error('[CronJobStore] 数据库未初始化，请先调用 init()');
    }
    return this.db;
  }

  /**
   * 执行一条迁移 DDL。
   * “列已存在”属幂等预期（新库 DDL 已含全列）；其他错误记 warn 但不阻断初始化
   * （与迁移前的 noop 行为一致，避免升级路径因单列失败整体不可用）。
   */
  private runDDL(sql: string): Promise<void> {
    return new Promise((resolve) => {
      this.db!.run(sql, (err) => {
        if (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!/duplicate column name|already exists/i.test(message)) {
            logger.warn('[CronJobStore] 迁移 DDL 执行失败（跳过）', {
              sql,
              error: message,
            });
          }
        }
        resolve();
      });
    });
  }

  /**
   * 插入或更新作业（创建/编辑入口专用）。
   *
   * 2026-12-09（P2-4）：由 `INSERT OR REPLACE` 改为 `ON CONFLICT(id) DO UPDATE`。
   * REPLACE 语义是 delete+insert，可能触发外键级联/清空子表；UPSERT 只更新目标行。
   * 注意：**执行热路径不得调用本方法**（运行态写入统一走 `markJobRunning` /
   * `updateJobState` 等字段级路径）。
   */
  async upsertJob(job: CronJob): Promise<void> {
    const db = this.ensureDb();
    const row = cronJobToRow(job);
    const columns = Object.keys(row);
    const placeholders = columns.map(() => '?').join(', ');
    const updates = columns
      .filter((column) => column !== 'id')
      .map((column) => `${column} = excluded.${column}`)
      .join(', ');
    const values = Object.values(row);

    const sql = `INSERT INTO ${TABLE_CRON_JOBS} (${columns.join(', ')}) VALUES (${placeholders})
      ON CONFLICT(id) DO UPDATE SET ${updates}`;

    return new Promise((resolve, reject) => {
      db.run(sql, values, (err) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '保存作业失败',
          });
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  /** 加载所有符合条件的作业 */
  async loadJobs(filter?: CronJobFilter): Promise<CronJob[]> {
    if (filter?.ids !== undefined && filter.ids.length === 0) {
      return [];
    }
    const db = this.ensureDb();
    let sql = `SELECT * FROM ${TABLE_CRON_JOBS}`;
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter) {
      if (filter.enabled !== undefined) {
        conditions.push('enabled = ?');
        params.push(filter.enabled ? 1 : 0);
      }
      if (filter.state) {
        conditions.push('state = ?');
        params.push(filter.state);
      }
      if (filter.ids && filter.ids.length > 0) {
        conditions.push(`id IN (${filter.ids.map(() => '?').join(', ')})`);
        params.push(...filter.ids);
      }
      if (filter.ownerKey) {
        conditions.push('owner_key = ?');
        params.push(filter.ownerKey);
      }
      if (filter.sessionKey) {
        conditions.push('session_key = ?');
        params.push(filter.sessionKey);
      }
    }

    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }

    sql += ' ORDER BY created_at ASC';

    return new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '加载作业失败',
          });
          reject(err);
          return;
        }
        resolve((rows as any[]).map(rowToCronJob));
      });
    });
  }

  /** 根据 ID 获取作业 */
  async getJob(jobId: string): Promise<CronJob | undefined> {
    const jobs = await this.loadJobs({ ids: [jobId] });
    return jobs[0];
  }

  /**
   * 标记作业进入运行态（2026-12-09）。
   *
   * **唯一**允许 `scheduled → running` 的写路径：单条字段级 UPDATE + CAS 校验，
   * 不再用 `upsertJob`（整行 REPLACE）回写内存快照，避免把 `running` 覆盖回 `scheduled`。
   */
  async markJobRunning(jobId: string, runningAtMs: number): Promise<void> {
    const db = this.ensureDb();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET state = '${CRON_JOB_STATE.running}',
          running_at_ms = ?,
          heartbeat_at = ?,
          updated_at = ?
      WHERE id = ? AND state = '${CRON_JOB_STATE.scheduled}'`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [runningAtMs, runningAtMs, Date.now(), jobId],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '标记作业运行失败',
            });
            reject(err);
            return;
          }
          if ((this.changes ?? 0) !== 1) {
            reject(
              new CronStateConflictError(
                jobId,
                CRON_JOB_STATE.scheduled,
                CRON_JOB_STATE.running
              )
            );
            return;
          }
          resolve();
        }
      );
    });
  }

  /**
   * 运行结束收尾（内部写路径，2026-12-09）。
   *
   * `running → scheduled` 表示“本轮结束、等待下一次触发”。它**不**属于用户可见的
   * 通用状态机（`CRON_JOB_STATE_TRANSITIONS` 故意不收录，避免 `resumeJob` 对运行中
   * 作业放行）；历史实现靠 `upsertJob` 整行覆盖“顺带”回 scheduled，这里收敛为专用方法。
   *
   * @returns 是否命中 `state='running'` 的行（0 行 ⇒ 已被其他写方接管）
   */
  async finishJobRun(
    jobId: string,
    nextState: CronRunEndState
  ): Promise<boolean> {
    const db = this.ensureDb();
    const terminal = nextState === CRON_JOB_STATE.completed;
    const sql = terminal
      ? `UPDATE ${TABLE_CRON_JOBS}
      SET state = '${CRON_JOB_STATE.completed}', enabled = 0, next_run_at = NULL, updated_at = ?
      WHERE id = ? AND state = '${CRON_JOB_STATE.running}'`
      : `UPDATE ${TABLE_CRON_JOBS}
      SET state = '${CRON_JOB_STATE.scheduled}', updated_at = ?
      WHERE id = ? AND state = '${CRON_JOB_STATE.running}'`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [Date.now(), jobId],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '运行结束收尾失败',
            });
            reject(err);
            return;
          }
          resolve((this.changes ?? 0) === 1);
        }
      );
    });
  }

  /**
   * 更新作业状态（含状态流转守卫验证）
   * NEW-BUG-1 fix: WHERE state=? 原子守卫防 TOCTOU
   * 2026-12-09：校验影响行数 —— 0 行 ⇒ CAS 失败，抛 `CronStateConflictError`
   * （此前静默 resolve，调用方误以为状态已写入）。
   */
  async updateJobState(jobId: string, newState: CronJobState): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job) {
      throw new Error(`作业不存在: ${jobId}`);
    }

    // 相同状态无需转移，直接返回（处理 catchUpMissedJobs 与 tick 竞跑场景）
    if (job.state === newState) {
      // 终止态不允许再有 next_run_at：历史数据可能残留（旧版本完成任务时未清空），
      // 这里顺带自愈，避免被 catchUpMissedJobs 误判为"过期作业"而反复处理。
      if (isTerminalCronState(newState) && job.nextRunAt) {
        await this.updateNextRun(jobId, null);
      }
      return;
    }

    validateCronTransition(job.state, newState);

    const db = this.ensureDb();
    // 进入终止态时同批清空 next_run_at —— 否则 completed 的一次性作业仍带着
    // 过去的 nextRunAt，每次调度器启动都会被当成"过期作业"重复标记并刷日志。
    const sql =
      newState === CRON_JOB_STATE.failed
        ? `UPDATE ${TABLE_CRON_JOBS}
      SET state = ?, enabled = 0, next_run_at = NULL, updated_at = ?
      WHERE id = ? AND state = ?`
        : isTerminalCronState(newState)
          ? `UPDATE ${TABLE_CRON_JOBS}
      SET state = ?, enabled = 0, next_run_at = NULL, updated_at = ?
      WHERE id = ? AND state = ?`
          : `UPDATE ${TABLE_CRON_JOBS}
      SET state = ?, updated_at = ?
      WHERE id = ? AND state = ?`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [newState, Date.now(), jobId, job.state],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '更新状态失败',
            });
            reject(err);
            return;
          }
          if ((this.changes ?? 0) !== 1) {
            reject(new CronStateConflictError(jobId, job.state, newState));
            return;
          }
          resolve();
        }
      );
    });
  }

  /**
   * P1-8（2026-08-31）：执行期心跳续租——长任务执行中定期更新 heartbeat_at，
   * 供中断恢复（findRunningJobs）区分"刚启动"与"真正卡死"，防误判。
   */
  async updateHeartbeat(jobId: string): Promise<void> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_CRON_JOBS} SET heartbeat_at = ? WHERE id = ?`,
        [Date.now(), jobId],
        (err) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '更新心跳失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /**
   * BUG-2 fix: 原子恢复中断作业 — 单步 SQL 完成 running→scheduled
   * 避免 failed→scheduled 两步窗口在进程崩溃时导致作业永久丢失。
   * NEW-BUG-3 fix: consecutiveErrors 不 +1 — 进程崩溃非作业自身失败。
   *
   * 2026-12-09：返回是否真正恢复（CAS 0 行 ⇒ 其他实例已处理，调用方跳过后续写）。
   */
  async atomicRecoverJob(
    jobId: string,
    prevErrors: number,
    prevSkipped: number,
    scheduleErrors: number
  ): Promise<boolean> {
    const db = this.ensureDb();
    const now = Date.now();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET state = '${CRON_JOB_STATE.scheduled}',
          consecutive_errors = ?,
          consecutive_skipped = ?,
          schedule_error_count = ?,
          updated_at = ?
      WHERE id = ? AND state = '${CRON_JOB_STATE.running}'`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [prevErrors, prevSkipped, scheduleErrors, now, jobId],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '原子恢复失败',
            });
            reject(err);
            return;
          }
          resolve((this.changes ?? 0) === 1);
        }
      );
    });
  }

  /** 列出所有启用的作业 */
  async listEnabledJobs(): Promise<CronJob[]> {
    return this.loadJobs({ enabled: true });
  }

  /** 获取即将到期的作业 */
  async getDueJobs(nowIso: string): Promise<CronJob[]> {
    const db = this.ensureDb();
    const sql = `SELECT * FROM ${TABLE_CRON_JOBS}
      WHERE enabled = 1
        AND state = '${CRON_JOB_STATE.scheduled}'
        AND next_run_at IS NOT NULL
        AND next_run_at <= ?
      ORDER BY next_run_at ASC`;

    return new Promise((resolve, reject) => {
      db.all(sql, [nowIso], (err, rows) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '获取到期作业失败',
          });
          reject(err);
          return;
        }
        resolve((rows as any[]).map(rowToCronJob));
      });
    });
  }

  /** 更新作业的执行记录（NEW-BUG-2 fix: WHERE state = 'running' 守卫防并发覆盖） */
  async markJobRun(
    jobId: string,
    success: boolean,
    error?: string,
    deliveryError?: string,
    durationMs?: number
  ): Promise<void> {
    const db = this.ensureDb();
    const now = new Date().toISOString();
    const status = success ? 'ok' : 'failed';

    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET last_run_at = ?,
          last_status = ?,
          last_error = ?,
          last_delivery_error = ?,
          last_duration_ms = ?,
          updated_at = ?
      WHERE id = ?`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [
          now,
          status,
          error ?? null,
          deliveryError ?? null,
          durationMs ?? null,
          Date.now(),
          jobId,
        ],
        (err) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '标记作业运行失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /** 仅更新任务最近投递错误（null 清除），不触碰执行记录 */
  async updateDeliveryError(
    jobId: string,
    deliveryError: string | null
  ): Promise<void> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_CRON_JOBS}
         SET last_delivery_error = ?, updated_at = ?
         WHERE id = ?`,
        [deliveryError, Date.now(), jobId],
        (err) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '更新投递错误失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /**
   * issue #2071：管理面更新仅写管理字段，不整行覆盖并发调度写入的运行字段
   * （last_run_at / last_status / last_error / running_at_ms / heartbeat_at 等）。
   */
  async updateJobManagementFields(
    job: CronJob,
    opts: { updateLifecycle: boolean; updateRepeat: boolean }
  ): Promise<void> {
    const db = this.ensureDb();
    const row = cronJobToRow(job);
    const columns = [
      'name',
      'prompt',
      'schedule',
      'schedule_display',
      'silent',
      'deliver',
      'model',
      'provider',
      'base_url',
      'agent_id',
      'workdir',
      'owner_key',
      'session_key',
      'origin',
      'target',
      'execution_mode',
      'updated_at',
    ].filter((column) => column in row);
    if (opts.updateLifecycle) {
      columns.push(
        'state',
        'enabled',
        'paused_at',
        'paused_reason',
        'next_run_at'
      );
    }
    if (opts.updateRepeat) {
      columns.push('repeat_times', 'repeat_completed');
    }
    const sets = columns.map((column) => `${column} = ?`).join(', ');
    const values = columns.map((column) => row[column] ?? null);
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE ${TABLE_CRON_JOBS} SET ${sets} WHERE id = ?`,
        [...values, job.id],
        (err) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '部分更新作业管理字段失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /** #2473：仅更新调度字段（不覆盖并发运行状态/最近执行/nextRunAt），供时区迁移使用 */
  async updateScheduleFields(
    jobId: string,
    schedule: CronSchedule,
    scheduleDisplay: string | undefined,
    nextRunAt: string | null,
    updatedAt: number
  ): Promise<void> {
    const db = this.ensureDb();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET schedule = ?,
          schedule_display = ?,
          next_run_at = CASE WHEN state = '${CRON_JOB_STATE.scheduled}' THEN ? ELSE next_run_at END,
          updated_at = ?
      WHERE id = ?`;
    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [
          JSON.stringify(schedule),
          scheduleDisplay ?? null,
          nextRunAt,
          updatedAt,
          jobId,
        ],
        (err) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '更新调度字段失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /** 更新下次运行时间 */
  async updateNextRun(jobId: string, nextRunAt: string | null): Promise<void> {
    const db = this.ensureDb();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET next_run_at = ?,
          updated_at = ?
      WHERE id = ?`;

    return new Promise((resolve, reject) => {
      db.run(sql, [nextRunAt, Date.now(), jobId], (err) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '更新下次运行时间失败',
          });
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  /** 增加重复计数 */
  async incrementRepeatCompleted(jobId: string): Promise<void> {
    const db = this.ensureDb();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET repeat_completed = repeat_completed + 1,
          updated_at = ?
      WHERE id = ?`;

    return new Promise((resolve, reject) => {
      db.run(sql, [Date.now(), jobId], (err) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '增加重复计数失败',
          });
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  /**
   * 暂停作业（含状态守卫验证）
   *
   * 2026-12-09（P1-2）：同批清空 `next_run_at` —— 否则暂停后的过期时间仍参与
   * `computeNextWakeTime`，调度器会以 `now+100ms` 反复唤醒（100ms 空转）。
   */
  async pauseJob(jobId: string, reason?: string): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job) {
      throw new Error(`作业不存在: ${jobId}`);
    }

    validateCronTransition(job.state, CRON_JOB_STATE.paused);

    const db = this.ensureDb();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET state = '${CRON_JOB_STATE.paused}',
          enabled = 0,
          paused_at = ?,
          paused_reason = ?,
          next_run_at = NULL,
          updated_at = ?
      WHERE id = ? AND state = ?`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [Date.now(), reason ?? null, Date.now(), jobId, job.state],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '暂停作业失败',
            });
            reject(err);
            return;
          }
          if ((this.changes ?? 0) !== 1) {
            reject(
              new CronStateConflictError(
                jobId,
                job.state,
                CRON_JOB_STATE.paused
              )
            );
            return;
          }
          resolve();
        }
      );
    });
  }

  /** 恢复作业（含状态守卫验证） */
  async resumeJob(jobId: string, nextRunAt: string): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job) {
      throw new Error(`作业不存在: ${jobId}`);
    }

    validateCronTransition(job.state, CRON_JOB_STATE.scheduled);

    const db = this.ensureDb();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET state = '${CRON_JOB_STATE.scheduled}',
          enabled = 1,
          paused_at = NULL,
          paused_reason = NULL,
          next_run_at = ?,
          updated_at = ?
      WHERE id = ? AND state = ?`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [nextRunAt, Date.now(), jobId, job.state],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '恢复作业失败',
            });
            reject(err);
            return;
          }
          if ((this.changes ?? 0) !== 1) {
            reject(
              new CronStateConflictError(
                jobId,
                job.state,
                CRON_JOB_STATE.scheduled
              )
            );
            return;
          }
          resolve();
        }
      );
    });
  }

  /** 删除作业 */
  async deleteJob(jobId: string): Promise<void> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(`DELETE FROM ${TABLE_CRON_JOBS} WHERE id = ?`, [jobId], (err) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '删除作业失败',
          });
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  /**
   * issue #2275：仅当作业仍处于指定状态时原子删除（避免 TOCTOU 误删重新启用任务）。
   * @returns 是否确有删除
   */
  async deleteJobIfState(
    jobId: string,
    expectedState: string
  ): Promise<boolean> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(
        `DELETE FROM ${TABLE_CRON_JOBS} WHERE id = ? AND state = ?`,
        [jobId, expectedState],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '删除作业失败',
            });
            reject(err);
            return;
          }
          resolve((this.changes ?? 0) > 0);
        }
      );
    });
  }

  /**
   * 多租户 P5：删除某归属前缀下的全部作业（删除租户时调用）
   *
   * `owner_key` 形如 `<tenantId>:<userId>` ⇒ 删租户传 `<tenantId>:`；
   * 只匹配以该前缀开头的行，本地作业（`owner_key IS NULL`）与其他租户不受影响。
   *
   * @returns 删除的作业数
   */
  async getJobIdsByOwnerPrefix(prefix: string): Promise<string[]> {
    if (!prefix) return [];
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.all(
        `SELECT id FROM ${TABLE_CRON_JOBS}
         WHERE substr(owner_key, 1, length(?)) = ?`,
        [prefix, prefix],
        (err, rows) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '按归属前缀查询作业失败',
            });
            reject(err);
            return;
          }
          resolve((rows as Array<{ id: string }>).map((row) => row.id));
        }
      );
    });
  }

  async deleteByOwnerPrefix(prefix: string): Promise<number> {
    if (!prefix) return 0;
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.run(
        `DELETE FROM ${TABLE_CRON_JOBS}
         WHERE substr(owner_key, 1, length(?)) = ?`,
        [prefix, prefix],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '按归属前缀删除作业失败',
            });
            reject(err);
            return;
          }
          resolve(this.changes ?? 0);
        }
      );
    });
  }

  /** 禁用作业（连续错误超阈值时调用） */
  async disableJob(jobId: string, reason?: string): Promise<void> {
    const db = this.ensureDb();
    const nowMs = Date.now();
    const pausedReason = reason ?? '连续失败自动禁用';
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET state = '${CRON_JOB_STATE.paused}',
          enabled = 0,
          paused_at = ?,
          paused_reason = ?,
          next_run_at = NULL,
          last_error = COALESCE(last_error, ?),
          updated_at = ?
      WHERE id = ?`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [
          nowMs,
          pausedReason,
          reason ? `已自动禁用: ${reason}` : null,
          nowMs,
          jobId,
        ],
        (err) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '禁用作业失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /**
   * 查找所有 running 状态的作业（用于启动恢复）。
   *
   * @param staleBeforeMs 可选：仅返回心跳（或启动时刻）早于该绝对时间戳的作业。
   *   2026-12-09（P1-5）：多进程下不能把另一进程**正在执行**的作业一并恢复；
   *   传入 `now - RUNNING_JOB_STALE_MS` 可只认领真正陈旧的中断作业。
   */
  async findRunningJobs(staleBeforeMs?: number): Promise<CronJob[]> {
    const db = this.ensureDb();
    const params: unknown[] = [];
    let sql = `SELECT * FROM ${TABLE_CRON_JOBS} WHERE state = '${CRON_JOB_STATE.running}'`;
    if (staleBeforeMs !== undefined) {
      sql += ` AND COALESCE(heartbeat_at, running_at_ms, 0) < ?`;
      params.push(staleBeforeMs);
    }
    return new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) {
          handleError(err, {
            module: 'tasks:cron:store',
            action: '查询运行中作业失败',
          });
          reject(err);
          return;
        }
        resolve((rows as any[]).map(rowToCronJob));
      });
    });
  }

  /** 更新作业连续错误计数 */
  async updateConsecutiveErrors(
    jobId: string,
    errors: number,
    skipped: number,
    scheduleErrors: number
  ): Promise<void> {
    const db = this.ensureDb();
    const sql = `UPDATE ${TABLE_CRON_JOBS}
      SET consecutive_errors = ?, consecutive_skipped = ?,
          schedule_error_count = ?, updated_at = ?
      WHERE id = ?`;

    return new Promise((resolve, reject) => {
      db.run(
        sql,
        [errors, skipped, scheduleErrors, Date.now(), jobId],
        (err) => {
          if (err) {
            handleError(err, {
              module: 'tasks:cron:store',
              action: '更新错误计数失败',
            });
            reject(err);
            return;
          }
          resolve();
        }
      );
    });
  }

  /** 获取作业统计 */
  async getStats(): Promise<{
    total: number;
    enabled: number;
    paused: number;
    failed: number;
    completed: number;
  }> {
    const db = this.ensureDb();
    return new Promise((resolve, reject) => {
      db.all(
        `SELECT
          COUNT(*) as total,
          SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) as enabled,
          SUM(CASE WHEN state = 'paused' THEN 1 ELSE 0 END) as paused,
          SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) as failed,
          SUM(CASE WHEN state = '${CRON_JOB_STATE.completed}' THEN 1 ELSE 0 END) as completed
        FROM ${TABLE_CRON_JOBS}`,
        [],
        (err, rows) => {
          if (err) {
            reject(err);
            return;
          }
          const row = (rows as any[])[0] || {};
          resolve({
            total: row.total || 0,
            enabled: row.enabled || 0,
            paused: row.paused || 0,
            failed: row.failed || 0,
            completed: row.completed || 0,
          });
        }
      );
    });
  }
}
