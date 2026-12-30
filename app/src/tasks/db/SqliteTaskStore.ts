import { join } from 'path';
import { Database } from '@openliri/infra/external';
import { DatabaseError, handleError } from '@openliri/infra/error';
import { resolveDbPath } from '@openliri/infra/environment';
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
import { TaskStatus, isTerminalTaskStatus } from '@openliri/kernel/taskStatus';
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
import {
  rowToTaskState,
  taskStateToRow,
  rowToTaskFlowRecord,
  taskFlowRecordToRow,
  parseJsonStringArrayField,
  rowToTaskRun,
  rowToDeliveryRecord,
} from './sqliteTaskStoreSupport';
import type { TaskRun, SearchResult } from './sqliteTaskStoreSupport';
import { SqliteTaskStoreBase } from './sqliteTaskStoreBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:sqliteStore');

export type { TaskRun, SearchResult } from './sqliteTaskStoreSupport';

import type { ITaskStore } from '../store/ITaskStore';

export class SqliteTaskStore extends SqliteTaskStoreBase implements ITaskStore {
  constructor(dbPath: string = resolveDbPath()) {
    super(dbPath);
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
    // #2565：恢复是「重新开始执行」的前置状态，必须清掉上次尝试残留的执行结果，
    // 否则列表/输出仍展示旧 result/用量，误以为任务已有产出。
    const metadata = { ...(existing.metadata ?? {}) };
    delete metadata['result'];
    await this.saveTaskState({
      ...existing,
      status: TaskStatus.PENDING,
      endTime: undefined,
      error: undefined,
      tokenCount: 0,
      toolUseCount: 0,
      outputFile: '',
      outputOffset: 0,
      metadata,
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
      // issue #2566：终态集合以 isTerminalTaskStatus 为唯一事实源（含 lost）
      const terminalStatuses =
        Object.values(TaskStatus).filter(isTerminalTaskStatus);
      const placeholders = terminalStatuses.map(() => '?').join(', ');
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${TABLE_NAMES.TASK_STATES}
           WHERE status IN (${placeholders})`,
          terminalStatuses,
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
}

export function createSqliteTaskStore(dbPath?: string): SqliteTaskStore {
  return new SqliteTaskStore(dbPath);
}
