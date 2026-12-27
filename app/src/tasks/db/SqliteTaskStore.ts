import { join } from 'path';
import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';
import { DatabaseError, handleError } from '@openliri/infra/error';
import { resolveDbPath } from '@openliri/infra/environment';
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
import { TaskStatus } from '@openliri/kernel/taskStatus';
import {
  TASKS_SCHEMA,
  FTS5_SCHEMA,
  KANBAN_SCHEMA,
  TABLE_NAMES,
} from './schema';
import type { TaskState } from '../types';
import type {
  TaskFlowRecord,
  TaskFlowSyncMode,
  TaskFlowStatus,
} from '../types';
import type { DeliveryRecord } from '../types';
import type { TaskDeliveryConfig } from '../TaskDeliveryAdapter';
import type { ITaskStore } from '../store/ITaskStore';

export interface TaskRun {
  id: string;
  taskId: string;
  status: string;
  startedAt?: number;
  completedAt?: number;
  output?: string;
  error?: string;
}

export interface SearchResult {
  taskId: string;
  description: string;
  error?: string;
  score: number;
}

const logger = getLogger('tasks:sqliteStore');

function rowToTaskState(row: any): TaskState {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    description: row.description,
    startTime: row.start_time,
    endTime: row.end_time ?? undefined,
    toolUseCount: row.tool_use_count,
    tokenCount: row.token_count,
    outputFile: row.output_file,
    outputOffset: row.output_offset,
    notified: row.notified === 1,
    error: row.error ?? undefined,
    consecutiveFailures: row.consecutive_failures ?? undefined,
    circuitBreakReason: row.circuit_break_reason ?? undefined,
    claimedBy: row.claimed_by ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
  };
}

function taskStateToRow(state: TaskState): Record<string, unknown> {
  return {
    id: state.id,
    type: state.type,
    status: state.status,
    description: state.description,
    start_time: state.startTime,
    end_time: state.endTime ?? null,
    tool_use_count: state.toolUseCount,
    token_count: state.tokenCount,
    output_file: state.outputFile,
    output_offset: state.outputOffset,
    notified: state.notified ? 1 : 0,
    error: state.error ?? null,
    consecutive_failures: state.consecutiveFailures ?? 0,
    circuit_break_reason: state.circuitBreakReason ?? null,
    claimed_by: state.claimedBy ?? null,
    lease_expires_at: state.leaseExpiresAt ?? null,
    metadata: state.metadata ? JSON.stringify(state.metadata) : null,
    updated_at: Date.now(),
  };
}

function rowToTaskFlowRecord(row: any): TaskFlowRecord {
  return {
    flowId: row.flow_id,
    syncMode: row.sync_mode as TaskFlowSyncMode,
    ownerKey: row.owner_key,
    revision: row.revision,
    status: row.status as TaskFlowStatus,
    goal: row.goal,
    currentStep: row.current_step ?? undefined,
    blockedTaskId: row.blocked_task_id ?? undefined,
    stateJson: row.state_json ? JSON.parse(row.state_json) : undefined,
    waitJson: row.wait_json ? JSON.parse(row.wait_json) : undefined,
    cancelRequestedAt: row.cancel_requested_at ?? undefined,
  };
}

function taskFlowRecordToRow(record: TaskFlowRecord): Record<string, unknown> {
  return {
    flow_id: record.flowId,
    sync_mode: record.syncMode,
    owner_key: record.ownerKey,
    revision: record.revision,
    status: record.status,
    goal: record.goal,
    current_step: record.currentStep ?? null,
    blocked_task_id: record.blockedTaskId ?? null,
    state_json: record.stateJson ? JSON.stringify(record.stateJson) : null,
    wait_json: record.waitJson ? JSON.stringify(record.waitJson) : null,
    cancel_requested_at: record.cancelRequestedAt ?? null,
  };
}

export class SqliteTaskStore implements ITaskStore {
  private db: Database | null = null;
  private dbPath: string;

  constructor(dbPath: string = resolveDbPath()) {
    this.dbPath = dbPath;
  }

  async init(): Promise<void> {
    if (this.db) return;

    this.db = await new Promise<Database>((resolve, reject) => {
      const db = new Database(this.dbPath, (err) => {
        if (err) reject(err);
        else resolve(db);
      });
    });

    await this.createTables();
    await this.migrateSchema();
    logger.info('SqliteTaskStore initialized', { dbPath: this.dbPath });
  }

  /** 幂等列迁移：存量库仅新增缺失列（对齐 GoalMetricsService._migrateSchema 模式） */
  private async migrateSchema(): Promise<void> {
    if (!this.db) return;
    const columns = await new Promise<string[]>((resolve, reject) => {
      this.db!.all('PRAGMA table_info(task_states)', (err, rows: any[]) => {
        if (err) reject(err);
        else resolve(rows.map((r) => r.name));
      });
    });
    const existing = new Set(columns);

    const migrations: [string, string][] = [
      [
        'consecutive_failures',
        'ALTER TABLE task_states ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0',
      ],
      [
        'circuit_break_reason',
        'ALTER TABLE task_states ADD COLUMN circuit_break_reason TEXT',
      ],
      ['claimed_by', 'ALTER TABLE task_states ADD COLUMN claimed_by TEXT'],
      [
        'lease_expires_at',
        'ALTER TABLE task_states ADD COLUMN lease_expires_at INTEGER',
      ],
    ];

    for (const [col, sql] of migrations) {
      if (existing.has(col)) continue;
      try {
        await new Promise<void>((resolve, reject) => {
          this.db!.run(sql, (err) => (err ? reject(err) : resolve()));
        });
        logger.info('task_states 列迁移完成', { column: col });
      } catch (err) {
        await handleError(err, {
          module: 'tasks:sqliteStore',
          action: 'migrateColumn',
          context: { column: col },
        });
      }
    }

    // 多租户 P5：usage_records 补 owner_key（存量库幂等；NULL ⇒ 本地/历史行）。
    // 索引也在这里建：schema 里的 `CREATE INDEX` 会在旧库上因缺列而让整个 exec 失败。
    const usageColumns = await new Promise<string[]>((resolve, reject) => {
      this.db!.all(
        'PRAGMA table_info(usage_records)',
        (err, rows: Array<{ name: string }>) => {
          if (err) reject(err);
          else resolve(rows.map((r) => r.name));
        }
      );
    });
    if (!usageColumns.includes('owner_key')) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.db!.run(
            'ALTER TABLE usage_records ADD COLUMN owner_key TEXT',
            (err) => (err ? reject(err) : resolve())
          );
        });
        logger.info('usage_records 列迁移完成', { column: 'owner_key' });
      } catch (err) {
        await handleError(err, {
          module: 'tasks:sqliteStore',
          action: 'migrateUsageOwnerKey',
        });
      }
    }
    await new Promise<void>((resolve) => {
      this.db!.run(
        'CREATE INDEX IF NOT EXISTS idx_usage_owner ON usage_records(owner_key)',
        () => resolve()
      );
    });

    // Phase 2 Task 2-1（2026-12-26）：kanban_cards 扩为团队共享任务板（存量库幂等补列）。
    // 注意：新索引必须在此处（补列之后）建立，不能放进 KANBAN_SCHEMA —— 旧库执行
    // `CREATE INDEX ... (team_id)` 会因缺列失败并让整个 schema init 回滚。
    const kanbanColumns = await new Promise<string[]>((resolve, reject) => {
      this.db!.all(
        'PRAGMA table_info(kanban_cards)',
        (err, rows: Array<{ name: string }>) => {
          if (err) reject(err);
          else resolve((rows || []).map((r) => r.name));
        }
      );
    });
    const existingKanban = new Set(kanbanColumns);
    const kanbanMigrations: Array<[string, string]> = [
      [
        'owner_key',
        "ALTER TABLE kanban_cards ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'",
      ],
      [
        'blocked_by',
        "ALTER TABLE kanban_cards ADD COLUMN blocked_by TEXT DEFAULT '[]'",
      ],
      [
        'revision',
        'ALTER TABLE kanban_cards ADD COLUMN revision INTEGER NOT NULL DEFAULT 1',
      ],
      [
        'owner_agent_id',
        'ALTER TABLE kanban_cards ADD COLUMN owner_agent_id TEXT',
      ],
      ['owner_name', 'ALTER TABLE kanban_cards ADD COLUMN owner_name TEXT'],
      [
        'write_scopes',
        "ALTER TABLE kanban_cards ADD COLUMN write_scopes TEXT DEFAULT '[]'",
      ],
      ['team_id', 'ALTER TABLE kanban_cards ADD COLUMN team_id TEXT'],
      ['deleted_at', 'ALTER TABLE kanban_cards ADD COLUMN deleted_at INTEGER'],
    ];
    for (const [col, sql] of kanbanMigrations) {
      if (existingKanban.has(col)) continue;
      try {
        await new Promise<void>((resolve, reject) => {
          this.db!.run(sql, (err) => (err ? reject(err) : resolve()));
        });
        logger.info('kanban_cards 列迁移完成', { column: col });
      } catch (err) {
        await handleError(err, {
          module: 'tasks:sqliteStore',
          action: 'migrateKanbanColumn',
          context: { column: col },
        });
      }
    }
    for (const indexSql of [
      'CREATE INDEX IF NOT EXISTS idx_kanban_owner ON kanban_cards(owner_key)',
      'CREATE INDEX IF NOT EXISTS idx_kanban_team ON kanban_cards(team_id)',
      'CREATE INDEX IF NOT EXISTS idx_kanban_deleted ON kanban_cards(deleted_at)',
    ]) {
      await new Promise<void>((resolve) => {
        this.db!.run(indexSql, () => resolve());
      });
    }

    // M14（2026-10-30）：下线废弃空表 `work_items`（schema 侧建表语句已删除）
    await this.retireDeadWorkItemsTable();
  }

  /**
   * M14（2026-10-30，一致性核查）：**下线废弃空表 `work_items`**。
   *
   * 背景：该表原由 `TASKS_SCHEMA` 建出（Phase 2 预留），但全仓**零读零写**
   * （CD01–CD04：app/client/scripts/packages 只剩建表语句与一条日志 action 名）；
   * 真实工作项在 `app.db.workitems`（`PdcaWorkItemBridge`，实测 16 行）。
   * `task-surface-map.md` 已登记「空表下线」待办。
   *
   * 安全边界（CD05/CD06）：**只在表存在且 0 行时 DROP**；有任何数据行 ⇒ 保留并告警
   * （绝不静默丢数据），交由人工确认。幂等：表已不存在 ⇒ 直接返回。
   */
  private async retireDeadWorkItemsTable(): Promise<void> {
    if (!this.db) return;
    try {
      const exists = await new Promise<boolean>((resolve, reject) => {
        this.db!.get(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_items'`,
          (err: Error | null, row: unknown) =>
            err ? reject(err) : resolve(Boolean(row))
        );
      });
      if (!exists) return;

      const rows = await new Promise<number>((resolve, reject) => {
        this.db!.get(
          'SELECT COUNT(*) AS n FROM work_items',
          (err: Error | null, row: { n?: number } | undefined) =>
            err ? reject(err) : resolve(Number(row?.n ?? 0))
        );
      });
      if (rows > 0) {
        logger.warn('废弃表 work_items 仍有数据，保留待人工确认', { rows });
        return;
      }

      await new Promise<void>((resolve, reject) => {
        this.db!.run('DROP TABLE work_items', (err: Error | null) =>
          err ? reject(err) : resolve()
        );
      });
      logger.info('废弃空表 work_items 已下线（真实工作项在 workitems 表）');
    } catch (err) {
      await handleError(err, {
        module: 'tasks:sqliteStore',
        action: 'retireDeadWorkItemsTable',
      });
    }
  }

  private async createTables(): Promise<void> {
    if (!this.db)
      throw new DatabaseError(
        'Database not initialized',
        undefined,
        undefined,
        { method: 'createTables' }
      );
    await new Promise<void>((resolve, reject) => {
      this.db!.exec(TASKS_SCHEMA, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        this.db!.exec(FTS5_SCHEMA, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch {
      logger.warn('FTS5 not available, full-text search disabled');
    }

    try {
      await new Promise<void>((resolve, reject) => {
        this.db!.exec(KANBAN_SCHEMA, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch {
      logger.warn('Kanban schema init failed');
    }
  }

  private withDb<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.db)
      throw new DatabaseError(
        'SqliteTaskStore not initialized. Call init() first.'
      );
    return fn();
  }

  async saveTaskState(state: TaskState): Promise<void> {
    return this.withDb(async () => {
      const row = taskStateToRow(state);
      const keys = Object.keys(row);
      const values = Object.values(row);
      const placeholders = keys.map(() => '?').join(', ');
      const updates = keys.map((k) => `${k} = ?`).join(', ');

      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${TABLE_NAMES.TASK_STATES} (${keys.join(', ')})
           VALUES (${placeholders})
           ON CONFLICT(id) DO UPDATE SET ${updates}`,
          [...values, ...values],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });

      await this.tryUpdateFtsIndex(state);
    });
  }

  /** 更新 FTS 索引 */
  private async tryUpdateFtsIndex(state: TaskState): Promise<void> {
    try {
      const description = state.description || '';
      const error = state.error || '';
      const metadata = state.metadata ? JSON.stringify(state.metadata) : '';
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO task_states_fts (rowid, description, error, metadata)
           VALUES ((SELECT rowid FROM ${TABLE_NAMES.TASK_STATES} WHERE id = ?), ?, ?, ?)
           ON CONFLICT(rowid) DO UPDATE SET
             description = excluded.description,
             error = excluded.error,
             metadata = excluded.metadata`,
          [state.id, description, error, metadata],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    } catch {
      logger.warn('FTS5 not available, full-text search disabled');
    }
  }

  async saveTaskStates(states: TaskState[]): Promise<void> {
    for (const state of states) {
      await this.saveTaskState(state);
    }
  }

  async loadTaskStates(): Promise<TaskState[]> {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT * FROM ${TABLE_NAMES.TASK_STATES} ORDER BY start_time DESC`,
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map(rowToTaskState);
    });
  }

  async getTaskState(taskId: string): Promise<TaskState | null> {
    return this.withDb(async () => {
      const row = await new Promise<any>((resolve, reject) => {
        this.db!.get(
          `SELECT * FROM ${TABLE_NAMES.TASK_STATES} WHERE id = ?`,
          [taskId],
          (err: Error | null, row: any) => {
            if (err) reject(err);
            else resolve(row);
          }
        );
      });
      return row ? rowToTaskState(row) : null;
    });
  }

  async deleteTaskState(taskId: string): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_STATES} WHERE id = ?`,
          [taskId],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /**
   * 恢复持久化 LOST 任务（issue #396）：仅 LOST → PENDING，清空终态字段并写审计。
   * 语义与内存 `TaskRegistry.recoverLostTask` 保持一致。
   */
  async recoverLostTask(taskId: string): Promise<boolean> {
    const existing = await this.getTaskState(taskId);
    if (!existing || existing.status !== TaskStatus.LOST) return false;
    await this.saveTaskState({
      ...existing,
      status: TaskStatus.PENDING,
      endTime: undefined,
      error: undefined,
    });
    await this.writeAuditLog({
      taskId,
      eventType: 'recovered',
      oldStatus: TaskStatus.LOST,
      newStatus: TaskStatus.PENDING,
      timestamp: Date.now(),
    });
    return true;
  }

  async clearFinishedStates(): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_STATES}
           WHERE status IN ('completed', 'failed', 'killed')`,
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  async countByStatus(): Promise<Record<string, number>> {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT status, COUNT(*) as count FROM ${TABLE_NAMES.TASK_STATES} GROUP BY status`,
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      const result: Record<string, number> = {};
      for (const row of rows) {
        result[row.status] = row.count;
      }
      return result;
    });
  }

  async queryByStatus(status: string): Promise<TaskState[]> {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT * FROM ${TABLE_NAMES.TASK_STATES} WHERE status = ? ORDER BY start_time DESC`,
          [status],
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map(rowToTaskState);
    });
  }

  /** 审计日志 */
  async appendAuditLog(
    taskId: string,
    eventType: string,
    detail: Record<string, unknown>
  ): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${TABLE_NAMES.TASK_AUDIT_LOG}
           (task_id, event_type, old_status, new_status, detail, timestamp)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            taskId,
            eventType,
            detail.oldStatus ?? null,
            detail.newStatus ?? null,
            detail.message ? JSON.stringify(detail.message) : null,
            Date.now(),
          ],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  async queryAuditLog(
    taskId?: string,
    limit: number = 100
  ): Promise<
    Array<{
      taskId: string;
      eventType: string;
      detail: Record<string, unknown>;
      timestamp: number;
    }>
  > {
    return this.withDb(async () => {
      let sql = `SELECT * FROM ${TABLE_NAMES.TASK_AUDIT_LOG}`;
      const params: unknown[] = [];
      if (taskId) {
        sql += ' WHERE task_id = ?';
        params.push(taskId);
      }
      sql += ' ORDER BY timestamp DESC LIMIT ?';
      params.push(limit);

      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(sql, params, (err: Error | null, rows: any[]) => {
          if (err) reject(err);
          else resolve(rows || []);
        });
      });

      return rows.map((r) => ({
        taskId: r.task_id,
        eventType: r.event_type,
        detail: r.detail ? JSON.parse(r.detail) : {},
        timestamp: r.timestamp,
      }));
    });
  }

  /** 保存任务流记录 */
  async saveTaskFlowRecord(record: TaskFlowRecord): Promise<void> {
    return this.withDb(async () => {
      const row = taskFlowRecordToRow(record);
      const keys = Object.keys(row);
      const values = Object.values(row);
      const placeholders = keys.map(() => '?').join(', ');
      const updates = keys.map((k) => `${k} = ?`).join(', ');

      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${TABLE_NAMES.TASK_FLOW} (${keys.join(', ')})
           VALUES (${placeholders})
           ON CONFLICT(flow_id) DO UPDATE SET ${updates}`,
          [...values, ...values],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /** 加载所有任务流记录 */
  async loadTaskFlowRecords(): Promise<TaskFlowRecord[]> {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT * FROM ${TABLE_NAMES.TASK_FLOW} ORDER BY flow_id`,
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map(rowToTaskFlowRecord);
    });
  }

  /** 获取指定任务流记录 */
  async getTaskFlowRecord(flowId: string): Promise<TaskFlowRecord | null> {
    return this.withDb(async () => {
      const row = await new Promise<any>((resolve, reject) => {
        this.db!.get(
          `SELECT * FROM ${TABLE_NAMES.TASK_FLOW} WHERE flow_id = ?`,
          [flowId],
          (err: Error | null, row: any) => {
            if (err) reject(err);
            else resolve(row);
          }
        );
      });
      return row ? rowToTaskFlowRecord(row) : null;
    });
  }

  /** 删除任务流记录 */
  async deleteTaskFlowRecord(flowId: string): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_FLOW} WHERE flow_id = ?`,
          [flowId],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /**
   * 多租户 P5：删除某归属前缀下的全部任务流（删除租户时调用）
   *
   * @returns 删除的行数
   */
  async deleteTaskFlowsByOwnerPrefix(prefix: string): Promise<number> {
    if (!prefix) return 0;
    return this.withDb(async () => {
      return new Promise<number>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_FLOW} WHERE owner_key LIKE ?`,
          [`${prefix}%`],
          function (this: { changes?: number }, err: Error | null) {
            if (err) reject(err);
            else resolve(this.changes ?? 0);
          }
        );
      });
    });
  }

  /**
   * 多租户 P5：删除某归属前缀下的用量记录（`usage_records`，删除租户时调用）
   *
   * @returns 删除的行数
   */
  async deleteUsageRecordsByOwnerPrefix(prefix: string): Promise<number> {
    if (!prefix) return 0;
    return this.withDb(async () => {
      return new Promise<number>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.USAGE_RECORDS} WHERE owner_key LIKE ?`,
          [`${prefix}%`],
          function (this: { changes?: number }, err: Error | null) {
            if (err) reject(err);
            else resolve(this.changes ?? 0);
          }
        );
      });
    });
  }

  /** 保存投递记录 */
  async saveDeliveryRecord(record: DeliveryRecord): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT OR REPLACE INTO ${TABLE_NAMES.TASK_DELIVERY}
           (task_id, status, deliver_at, delivered_at, retry_count, error, notify_policy)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            record.taskId,
            record.status,
            Date.now(),
            record.lastAttempt,
            record.attemptCount,
            record.error ?? null,
            'done_only',
          ],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /** 加载所有投递记录 */
  async loadDeliveryRecords(): Promise<DeliveryRecord[]> {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT * FROM ${TABLE_NAMES.TASK_DELIVERY} ORDER BY task_id`,
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map(rowToDeliveryRecord);
    });
  }

  /** 删除投递记录 */
  async deleteDeliveryRecord(taskId: string): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_DELIVERY} WHERE task_id = ?`,
          [taskId],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /** 保存任务运行记录 */
  async saveRun(run: TaskRun): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${TABLE_NAMES.TASK_RUNS} (id, task_id, status, started_at, completed_at, output, error)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             status = excluded.status,
             started_at = excluded.started_at,
             completed_at = excluded.completed_at,
             output = excluded.output,
             error = excluded.error`,
          [
            run.id,
            run.taskId,
            run.status,
            run.startedAt ?? null,
            run.completedAt ?? null,
            run.output ?? null,
            run.error ?? null,
          ],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /** 获取指定任务的所有运行记录 */
  async getRunsByTaskId(taskId: string): Promise<TaskRun[]> {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT * FROM ${TABLE_NAMES.TASK_RUNS} WHERE task_id = ? ORDER BY started_at DESC`,
          [taskId],
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map(rowToTaskRun);
    });
  }

  /** 删除指定任务的所有运行记录 */
  async deleteRunsByTaskId(taskId: string): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_RUNS} WHERE task_id = ?`,
          [taskId],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /** 全文搜索任务（FTS5），降级到 LIKE 搜索 */
  async searchTasks(
    query: string,
    limit: number = 20
  ): Promise<SearchResult[]> {
    return this.withDb(async () => {
      try {
        const rows = await new Promise<any[]>((resolve, reject) => {
          this.db!.all(
            `SELECT t.id, t.description, t.error, rank
             FROM task_states_fts f
             JOIN ${TABLE_NAMES.TASK_STATES} t ON f.rowid = t.rowid
             WHERE task_states_fts MATCH ?
             ORDER BY rank
             LIMIT ?`,
            [query, limit],
            (err: Error | null, rows: any[]) => {
              if (err) reject(err);
              else resolve(rows || []);
            }
          );
        });
        return rows.map((r) => ({
          taskId: r.id,
          description: r.description,
          error: r.error ?? undefined,
          score: r.rank,
        }));
      } catch {
        return this.searchTasksFallback(query, limit);
      }
    });
  }

  /** LIKE 搜索（FTS5 不可用时的降级方案） */
  private async searchTasksFallback(
    query: string,
    limit: number
  ): Promise<SearchResult[]> {
    const pattern = `%${query}%`;
    const rows = await new Promise<any[]>((resolve, reject) => {
      this.db!.all(
        `SELECT id, description, error FROM ${TABLE_NAMES.TASK_STATES}
         WHERE description LIKE ? OR error LIKE ?
         ORDER BY updated_at DESC
         LIMIT ?`,
        [pattern, pattern, limit],
        (err: Error | null, rows: any[]) => {
          if (err) reject(err);
          else resolve(rows || []);
        }
      );
    });
    return rows.map((r) => ({
      taskId: r.id,
      description: r.description,
      error: r.error ?? undefined,
      score: 0,
    }));
  }

  /** 从 JSON 文件迁移到 SQLite */
  async migrateFromJsonFile(
    jsonPath: string
  ): Promise<{ migrated: number; skipped: number }> {
    const fs = await import('fs/promises');
    try {
      const content = await fs.readFile(jsonPath, 'utf-8');
      const states: TaskState[] = JSON.parse(content);
      let migrated = 0;
      let skipped = 0;

      for (const state of states) {
        const existing = await this.getTaskState(state.id);
        if (existing) {
          skipped++;
          continue;
        }
        await this.saveTaskState(state);
        migrated++;
      }

      logger.info('Migration from JSON file completed', {
        jsonPath,
        migrated,
        skipped,
      });
      return { migrated, skipped };
    } catch (error) {
      handleError(error, { module: 'tasks:db:store', action: '迁移失败' });
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.db) {
      await new Promise<void>((resolve, reject) => {
        this.db!.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      this.db = null;
    }
  }

  async healthCheck(): Promise<boolean> {
    if (!this.db) return false;
    try {
      await new Promise<void>((resolve, reject) => {
        this.db!.get('SELECT 1 AS ok', (err: Error | null, row: any) => {
          if (err) reject(err);
          else resolve();
        });
      });
      return true;
    } catch {
      return false;
    }
  }

  // ─── 审计日志 ───────────────────────────────────────

  async writeAuditLog(entry: {
    taskId: string;
    eventType: string;
    oldStatus: string | null;
    newStatus: string;
    timestamp: number;
  }): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${TABLE_NAMES.TASK_AUDIT_LOG} (task_id, event_type, old_status, new_status, timestamp)
           VALUES (?, ?, ?, ?, ?)`,
          [
            entry.taskId,
            entry.eventType,
            entry.oldStatus,
            entry.newStatus,
            entry.timestamp,
          ],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /**
   * OBS（M3b-DB）：带 detail 的审计写入（detail 列已在 schema 中，原 writeAuditLog 未使用）
   * 用于 pdca_decision 等需要携带 payload 的事件；失败静默（fire-and-forget 语义由调用方负责）。
   */
  async writeAuditLogWithDetail(entry: {
    taskId: string;
    eventType: string;
    oldStatus: string | null;
    newStatus: string;
    detail?: string | null;
    timestamp: number;
  }): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${TABLE_NAMES.TASK_AUDIT_LOG}
           (task_id, event_type, old_status, new_status, detail, timestamp)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            entry.taskId,
            entry.eventType,
            entry.oldStatus,
            entry.newStatus,
            entry.detail ?? null,
            entry.timestamp,
          ],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /** OBS（M3b-DB）：按事件类型倒序查询审计（decision trace 查询端点用） */
  async listAuditLogByEvent(
    eventType: string,
    limit = 100
  ): Promise<
    Array<{
      taskId: string;
      eventType: string;
      oldStatus: string | null;
      newStatus: string;
      detail: string | null;
      timestamp: number;
    }>
  > {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT task_id, event_type, old_status, new_status, detail, timestamp
           FROM ${TABLE_NAMES.TASK_AUDIT_LOG}
           WHERE event_type = ?
           ORDER BY timestamp DESC
           LIMIT ?`,
          [eventType, limit],
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map((r) => ({
        taskId: r.task_id,
        eventType: r.event_type,
        oldStatus: r.old_status,
        newStatus: r.new_status,
        detail: r.detail,
        timestamp: r.timestamp,
      }));
    });
  }

  async queryAuditLogs(taskId: string): Promise<
    Array<{
      taskId: string;
      eventType: string;
      oldStatus: string | null;
      newStatus: string;
      timestamp: number;
    }>
  > {
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        this.db!.all(
          `SELECT task_id, event_type, old_status, new_status, timestamp
           FROM ${TABLE_NAMES.TASK_AUDIT_LOG}
           WHERE task_id = ?
           ORDER BY timestamp DESC`,
          [taskId],
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map((r) => ({
        taskId: r.task_id,
        eventType: r.event_type,
        oldStatus: r.old_status,
        newStatus: r.new_status,
        timestamp: r.timestamp,
      }));
    });
  }

  // ─── 自动维护 ───────────────────────────────────────

  /**
   * 清理过期终端任务（默认 7 天前的 COMPLETED/FAILED/KILLED/LOST）。
   * 被清理的任务的审计日志保留。
   */
  async cleanupExpiredTasks(retentionDays: number = 7): Promise<number> {
    return this.withDb(async () => {
      const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      const result = await new Promise<number>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_STATES}
           WHERE status IN ('completed', 'failed', 'killed', 'lost')
           AND end_time IS NOT NULL
           AND end_time < ?`,
          [cutoff],
          function (this: any, err: Error | null) {
            if (err) reject(err);
            else resolve((this as any).changes ?? 0);
          }
        );
      });
      logger.info('Task cleanup completed', { deleted: result, retentionDays });
      return result;
    });
  }

  /**
   * 重建索引（定期优化查询性能）
   */
  async rebuildIndexes(): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run('REINDEX task_states;', (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      await new Promise<void>((resolve, reject) => {
        this.db!.run('REINDEX task_audit_log;', (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      logger.info('Task indexes rebuilt');
    });
  }

  // ─── Kanban CRUD ────────────────────────────────────

  async initKanban(): Promise<void> {
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.exec(KANBAN_SCHEMA, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    });
  }

  async loadKanbanCards(options?: {
    includeDeleted?: boolean;
  }): Promise<any[]> {
    const owner = getRequestPrincipalKey();
    return this.withDb(async () => {
      const rows = await new Promise<any[]>((resolve, reject) => {
        const where = ['owner_key = ?'];
        const params: unknown[] = [owner];
        if (options?.includeDeleted !== true) {
          where.push('deleted_at IS NULL');
        }
        this.db!.all(
          `SELECT * FROM kanban_cards WHERE ${where.join(' AND ')} ORDER BY sort_order ASC, created_at DESC`,
          params,
          (err: Error | null, rows: any[]) => {
            if (err) reject(err);
            else resolve(rows || []);
          }
        );
      });
      return rows.map((r: any) => ({
        id: r.id,
        title: r.title,
        description: r.description,
        columnId: r.column_id,
        assignee: r.assignee ?? undefined,
        priority: r.priority,
        tags: parseJsonStringArrayField(r.tags),
        sortOrder: r.sort_order,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        blockedBy: parseJsonStringArrayField(r.blocked_by),
        revision: typeof r.revision === 'number' ? r.revision : 1,
        ...(r.owner_agent_id ? { ownerAgentId: r.owner_agent_id } : {}),
        ...(r.owner_name ? { ownerName: r.owner_name } : {}),
        writeScopes: parseJsonStringArrayField(r.write_scopes),
        ...(r.team_id ? { teamId: r.team_id } : {}),
        ...(typeof r.deleted_at === 'number' && r.deleted_at > 0
          ? { deletedAt: r.deleted_at }
          : {}),
      }));
    });
  }

  async getKanbanCard(cardId: string): Promise<any | null> {
    const cards = await this.loadKanbanCards({ includeDeleted: true });
    return cards.find((card) => card.id === cardId) ?? null;
  }

  async saveKanbanCard(card: {
    id: string;
    title: string;
    description?: string;
    columnId?: string;
    assignee?: string | null;
    priority?: string;
    tags?: string[];
    sortOrder?: number;
    blockedBy?: string[];
    revision?: number;
    ownerAgentId?: string | null;
    ownerName?: string | null;
    writeScopes?: string[];
    teamId?: string | null;
    deletedAt?: number | null;
  }): Promise<void> {
    const owner = getRequestPrincipalKey();
    return this.withDb(async () => {
      const now = Date.now();
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO kanban_cards
             (id, owner_key, title, description, column_id, assignee, priority, tags,
              blocked_by, revision, owner_agent_id, owner_name, write_scopes, team_id,
              deleted_at, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 1), ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             column_id = excluded.column_id,
             assignee = excluded.assignee,
             priority = excluded.priority,
             tags = excluded.tags,
             sort_order = excluded.sort_order,
             blocked_by = COALESCE(excluded.blocked_by, kanban_cards.blocked_by),
             revision = CASE
               WHEN excluded.revision > kanban_cards.revision THEN excluded.revision
               ELSE kanban_cards.revision + 1
             END,
             owner_agent_id = COALESCE(excluded.owner_agent_id, kanban_cards.owner_agent_id),
             owner_name = COALESCE(excluded.owner_name, kanban_cards.owner_name),
             write_scopes = COALESCE(excluded.write_scopes, kanban_cards.write_scopes),
             team_id = COALESCE(excluded.team_id, kanban_cards.team_id),
             deleted_at = COALESCE(excluded.deleted_at, kanban_cards.deleted_at),
             updated_at = excluded.updated_at`,
          [
            card.id,
            owner,
            card.title,
            card.description || '',
            card.columnId || 'todo',
            card.assignee || null,
            card.priority || 'medium',
            JSON.stringify(card.tags || []),
            card.blockedBy !== undefined
              ? JSON.stringify(card.blockedBy)
              : null,
            card.revision ?? null,
            card.ownerAgentId ?? null,
            card.ownerName ?? null,
            card.writeScopes !== undefined
              ? JSON.stringify(card.writeScopes)
              : null,
            card.teamId ?? null,
            card.deletedAt ?? null,
            card.sortOrder ?? 0,
            now,
            now,
          ],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /** 按期望 revision 原子更新（CAS）：返回是否命中 */
  async updateKanbanCardIfRevision(
    card: {
      id: string;
      title: string;
      description?: string;
      columnId?: string;
      assignee?: string | null;
      priority?: string;
      tags?: string[];
      sortOrder?: number;
      blockedBy?: string[];
      revision?: number;
      ownerAgentId?: string | null;
      ownerName?: string | null;
      writeScopes?: string[];
      teamId?: string | null;
      deletedAt?: number | null;
    },
    expectedRevision: number
  ): Promise<boolean> {
    const owner = getRequestPrincipalKey();
    return this.withDb(async () => {
      const changes = await new Promise<number>((resolve, reject) => {
        this.db!.run(
          `UPDATE kanban_cards SET
             title = ?, description = ?, column_id = ?, assignee = ?, priority = ?,
             tags = ?, sort_order = ?, blocked_by = ?, revision = revision + 1,
             owner_agent_id = ?, owner_name = ?, write_scopes = ?, team_id = ?,
             updated_at = ?
           WHERE id = ? AND owner_key = ? AND revision = ? AND deleted_at IS NULL`,
          [
            card.title,
            card.description || '',
            card.columnId || 'todo',
            card.assignee ?? null,
            card.priority || 'medium',
            JSON.stringify(card.tags || []),
            card.sortOrder ?? 0,
            JSON.stringify(card.blockedBy || []),
            card.ownerAgentId ?? null,
            card.ownerName ?? null,
            JSON.stringify(card.writeScopes || []),
            card.teamId ?? null,
            Date.now(),
            card.id,
            owner,
            expectedRevision,
          ],
          function (this: { changes?: number }, err: Error | null) {
            if (err) reject(err);
            else resolve(this?.changes ?? 0);
          }
        );
      });
      return changes > 0;
    });
  }

  async deleteKanbanCard(id: string): Promise<void> {
    const owner = getRequestPrincipalKey();
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `UPDATE kanban_cards
              SET deleted_at = ?, updated_at = ?, revision = revision + 1
            WHERE id = ? AND owner_key = ? AND deleted_at IS NULL`,
          [Date.now(), Date.now(), id, owner],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  async updateKanbanCardColumn(
    cardId: string,
    columnId: string,
    sortOrder: number
  ): Promise<void> {
    const owner = getRequestPrincipalKey();
    return this.withDb(async () => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `UPDATE kanban_cards
              SET column_id = ?, sort_order = ?, updated_at = ?, revision = revision + 1
            WHERE id = ? AND owner_key = ? AND deleted_at IS NULL`,
          [columnId, sortOrder, Date.now(), cardId, owner],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }
}

function parseJsonStringArrayField(value: unknown): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    // @ignore-catch — 非法 JSON 视为空数组（不因历史脏数据阻断任务板读取）
    return [];
  }
}

function rowToTaskRun(row: any): TaskRun {
  return {
    id: row.id,
    taskId: row.task_id,
    status: row.status,
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    output: row.output ?? undefined,
    error: row.error ?? undefined,
  };
}

function rowToDeliveryRecord(row: any): DeliveryRecord {
  return {
    taskId: row.task_id,
    status: row.status,
    lastAttempt: row.delivered_at ?? row.deliver_at ?? Date.now(),
    attemptCount: row.retry_count ?? 0,
    error: row.error ?? undefined,
  };
}

export function createSqliteTaskStore(dbPath?: string): SqliteTaskStore {
  return new SqliteTaskStore(dbPath);
}
