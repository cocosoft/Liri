/**
 * SqliteTaskStore 存储/查询基类（P3-3 #1824/#1828 自 SqliteTaskStore.ts 抽出）
 */
import { join } from 'path';
import { Database } from '@openliri/infra/external';
import { DatabaseError, handleError } from '@openliri/infra/error';
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
import {
  TASKS_SCHEMA,
  FTS5_SCHEMA,
  KANBAN_SCHEMA,
  TABLE_NAMES,
} from './schema';
import type { TaskState } from '../types';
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
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:sqliteStore');

export abstract class SqliteTaskStoreBase {
  abstract getTaskState(taskId: string): Promise<TaskState | null>;
  abstract saveTaskState(state: TaskState): Promise<void>;

  protected db: Database | null = null;
  protected dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  protected withDb<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.db)
      throw new DatabaseError(
        'SqliteTaskStore not initialized. Call init() first.'
      );
    return fn();
  }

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
