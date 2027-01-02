/**
 * 查询日志存储
 * 基于 SQLite 的查询日志持久化，记录每次 API 调用、工具调用和完整查询的执行信息
 */

import { join } from 'path';
import { randomUUID } from 'node:crypto';
import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  resolveDbPath,
  resolveTenantDbPath,
} from '@openliri/infra/environment';
import { SimpleMutex } from '@openliri/kernel';
// 租户级 DB 试点（基础设施专项 §6.1 期 2，2026-10-24）：库按**租户**分，用户靠 owner_key 行级隔离
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
  principalKeyOf,
} from '@openliri/kernel/identity/requestScope.js';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources.js';
import type {
  QueryLogEntry,
  QueryLogFilter,
  QueryLogStats,
} from './QueryLogTypes';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';

const logger = getLogger('query:logStore');

const QUERY_LOG_TABLE = 'query_logs';

/**
 * 查询日志存储
 */
export class QueryLogStore {
  private db: Database | null = null;
  private dbPath: string;
  private initialized = false;

  /**
   * 写操作互斥锁（防止并发 SQLite WAL 锁冲突）
   */
  private dbMutex = new SimpleMutex();

  constructor(dbPath?: string) {
    this.dbPath =
      dbPath ??
      (readUtilEnv('NODE_ENV') === 'test' ? ':memory:' : resolveDbPath());
  }

  /**
   * 初始化数据库连接和表结构
   */
  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    // #2914：初始化分段计时，定位 daemon 启动期 DB 空档（resolve/open/建表/索引）
    const initStartedAt = Date.now();
    const timings: Record<string, number> = {};
    const resolveStartedAt = Date.now();
    const dbPath = this.dbPath || resolveDbPath();
    timings.resolvePath = Date.now() - resolveStartedAt;

    const openStartedAt = Date.now();
    this.db = await new Promise<Database>((resolve, reject) => {
      const db = new Database(dbPath, (err: Error | null) => {
        if (err) {
          reject(err);
        } else {
          resolve(db);
        }
      });
    });
    timings.openDb = Date.now() - openStartedAt;

    const tablesStartedAt = Date.now();
    await this.createTables(timings);
    timings.createTables = Date.now() - tablesStartedAt;
    this.initialized = true;
    timings.total = Date.now() - initStartedAt;
    const slowestEntry = Object.entries(timings)
      .filter(([phase]) => phase !== 'total')
      .sort((a, b) => b[1] - a[1])[0];
    logger.info('查询日志存储初始化完成', {
      dbPath: this.dbPath,
      durationMs: timings.total,
      timings,
      slowestPhase: slowestEntry?.[0] ?? null,
      slowestPhaseMs: slowestEntry?.[1] ?? 0,
    });
    for (const [phase, ms] of Object.entries(timings)) {
      if (phase !== 'total' && ms >= 1000) {
        logger.warn('查询日志存储初始化慢阶段', {
          dbPath: this.dbPath,
          phase,
          durationMs: ms,
        });
      }
    }
  }

  /**
   * 创建表结构和索引
   */
  private async createTables(
    timings: Record<string, number> = {}
  ): Promise<void> {
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_001'
      );
    }
    const tableStartedAt = Date.now();
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE TABLE IF NOT EXISTS ${QUERY_LOG_TABLE} (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          model TEXT,
          prompt_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          success INTEGER NOT NULL DEFAULT 1,
          error TEXT,
          tool_name TEXT,
          retry_count INTEGER,
          turn_count INTEGER,
          tool_call_count INTEGER,
          timestamp INTEGER NOT NULL,
          metadata TEXT,
          owner_key TEXT NOT NULL DEFAULT 'local:local'
        )`,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });

    timings.createTable = Date.now() - tableStartedAt;
    // 存量库补列（`CREATE TABLE IF NOT EXISTS` 不改既有表）
    const ownerColStartedAt = Date.now();
    await this.ensureOwnerColumn();
    timings.ensureOwnerColumn = Date.now() - ownerColStartedAt;

    const indexesStartedAt = Date.now();
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_query_logs_owner_key
         ON ${QUERY_LOG_TABLE}(owner_key)`,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });

    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_query_logs_session_id
         ON ${QUERY_LOG_TABLE}(session_id)`,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });

    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_query_logs_type
         ON ${QUERY_LOG_TABLE}(type)`,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });

    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_query_logs_timestamp
         ON ${QUERY_LOG_TABLE}(timestamp)`,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });

    // 2026-12-26：工具统计按 owner_key + type='tool_call' 分组 tool_name（真机 222ms）；
    // 复合覆盖索引避免扫描该 owner 全部 query_logs。
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_query_logs_owner_type_tool
         ON ${QUERY_LOG_TABLE}(owner_key, type, tool_name)`,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });
    timings.createIndexes = Date.now() - indexesStartedAt;
  }

  /**
   * 存量库补 `owner_key` 列。
   *
   * 默认值取 `local:local`（本地身份键）⇒ 桌面端历史行**自然归属**本地身份，
   * 加上 owner 过滤后仍逐字可见（不需要数据回填）。
   */
  private async ensureOwnerColumn(): Promise<void> {
    const columns = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        this.db?.all(
          `PRAGMA table_info(${QUERY_LOG_TABLE})`,
          [],
          (err: Error | null, rows: unknown[]) => {
            if (err) reject(err);
            else resolve((rows || []) as Array<Record<string, unknown>>);
          }
        );
      }
    );
    if (columns.some((c) => c.name === 'owner_key')) return;
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `ALTER TABLE ${QUERY_LOG_TABLE} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /**
   * 记录一条日志
   */
  async log(entry: Omit<QueryLogEntry, 'id'>): Promise<string> {
    await this.init();
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_002'
      );
    }

    const id = randomUUID();
    const metadataStr = entry.metadata ? JSON.stringify(entry.metadata) : null;

    await this.dbMutex.run(async () => {
      // 2026-11-04（运行态排查 C3）：真机出现 `sqlite3:慢查询失败 run`（同一 INSERT），
      // 属 SQLITE_BUSY / database is locked 类瞬时冲突（cost_records 等其它写者共用同一库文件）。
      // 这里在互斥锁内做**有限重试**（最多 3 次、退避 50/100ms），避免日志静默丢失。
      const runInsert = (): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          this.db?.run(
            `INSERT INTO ${QUERY_LOG_TABLE}
          (id, session_id, type, model, prompt_tokens, output_tokens, total_tokens,
           duration_ms, success, error, tool_name, retry_count, turn_count,
           tool_call_count, timestamp, metadata, owner_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              entry.sessionId,
              entry.type,
              entry.model || null,
              entry.promptTokens,
              entry.outputTokens,
              entry.totalTokens,
              entry.durationMs,
              entry.success ? 1 : 0,
              entry.error || null,
              entry.toolName || null,
              entry.retryCount ?? null,
              entry.turnCount ?? null,
              entry.toolCallCount ?? null,
              entry.timestamp,
              metadataStr,
              // 行级归属：本地身份 ⇒ `local:local`，租户内用户 ⇒ `<tenant>:<user>`
              getRequestPrincipalKey(),
            ],
            (err: Error | null) => {
              if (err) {
                reject(err);
              } else {
                resolve();
              }
            }
          );
        });

      // 名称带前缀：`lint:consts` 的同名常量棘轮要求跨文件唯一（`MAX_ATTEMPTS` 已存在）
      const QUERY_LOG_INSERT_MAX_ATTEMPTS = 3;
      for (
        let attempt = 1;
        attempt <= QUERY_LOG_INSERT_MAX_ATTEMPTS;
        attempt++
      ) {
        try {
          await runInsert();
          return;
        } catch (err) {
          const text = String(err);
          const retryable =
            /SQLITE_BUSY|database is locked/i.test(text) &&
            attempt < QUERY_LOG_INSERT_MAX_ATTEMPTS;
          if (!retryable) throw err;
          logger.warn('查询日志写入遇到锁冲突，重试', {
            attempt,
            error: text.slice(0, 160),
          });
          await new Promise((r) => setTimeout(r, 50 * attempt));
        }
      }
    });

    logger.debug('查询日志已记录', {
      id,
      type: entry.type,
      sessionId: entry.sessionId,
    });
    return id;
  }

  /**
   * 查询日志，支持按条件过滤
   */
  async query(filter: QueryLogFilter = {}): Promise<QueryLogEntry[]> {
    await this.init();
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_003'
      );
    }

    // owner 过滤**恒在首位**：租户库内按用户隔离（本地身份 = `local:local`）
    const conditions: string[] = ['owner_key = ?'];
    const params: unknown[] = [getRequestPrincipalKey()];

    if (filter.sessionId) {
      conditions.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.type) {
      conditions.push('type = ?');
      params.push(filter.type);
    }
    if (filter.startTime !== undefined) {
      conditions.push('timestamp >= ?');
      params.push(filter.startTime);
    }
    if (filter.endTime !== undefined) {
      conditions.push('timestamp <= ?');
      params.push(filter.endTime);
    }
    if (filter.successOnly !== undefined) {
      conditions.push('success = ?');
      params.push(filter.successOnly ? 1 : 0);
    }
    if (filter.model) {
      conditions.push('model = ?');
      params.push(filter.model);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const limit = filter.limit ?? 100;
    const offset = filter.offset ?? 0;

    const sql = `SELECT * FROM ${QUERY_LOG_TABLE} ${whereClause} ORDER BY timestamp DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = await new Promise<unknown[]>((resolve, reject) => {
      this.db?.all(sql, params, (err: Error | null, rows: unknown[]) => {
        if (err) {
          reject(err);
        } else {
          resolve(rows || []);
        }
      });
    });

    return rows.map((row) => this.rowToEntry(row as Record<string, unknown>));
  }

  /**
   * 获取指定会话的日志
   */
  async getBySession(
    sessionId: string,
    limit: number = 50
  ): Promise<QueryLogEntry[]> {
    return this.query({ sessionId, limit });
  }

  /**
   * 获取时间范围内的日志统计
   */
  async getStats(startTime?: number, endTime?: number): Promise<QueryLogStats> {
    await this.init();
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_004'
      );
    }

    const now = Date.now();
    const actualStart = startTime ?? 0;
    const actualEnd = endTime ?? now;

    const stats = await new Promise<Record<string, number>>(
      (resolve, reject) => {
        this.db?.get(
          `SELECT
          COALESCE(SUM(CASE WHEN type = 'api_call' THEN 1 ELSE 0 END), 0) AS total_api_calls,
          COALESCE(SUM(CASE WHEN type = 'api_call' THEN duration_ms ELSE 0 END), 0) AS total_api_duration_ms,
          COALESCE(SUM(CASE WHEN type = 'api_call' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
          COALESCE(SUM(CASE WHEN type = 'api_call' AND success = 0 THEN 1 ELSE 0 END), 0) AS api_error_count,
          COALESCE(SUM(CASE WHEN type = 'tool_call' THEN 1 ELSE 0 END), 0) AS total_tool_calls,
          COALESCE(SUM(CASE WHEN type = 'tool_call' AND success = 0 THEN 1 ELSE 0 END), 0) AS tool_error_count,
          COALESCE(SUM(CASE WHEN type = 'query' THEN 1 ELSE 0 END), 0) AS total_queries
        FROM ${QUERY_LOG_TABLE}
        WHERE timestamp >= ? AND timestamp <= ? AND owner_key = ?`,
          [actualStart, actualEnd, getRequestPrincipalKey()],
          (err: Error | null, row: unknown) => {
            if (err) {
              reject(err);
            } else {
              resolve(row as Record<string, number>);
            }
          }
        );
      }
    );

    const totalApiCalls = stats.total_api_calls || 0;
    const apiErrorCount = stats.api_error_count || 0;
    const totalToolCalls = stats.total_tool_calls || 0;
    const toolErrorCount = stats.tool_error_count || 0;

    return {
      totalApiCalls,
      totalApiDurationMs: stats.total_api_duration_ms || 0,
      totalTokens: stats.total_tokens || 0,
      avgApiDurationMs:
        totalApiCalls > 0
          ? Math.round((stats.total_api_duration_ms || 0) / totalApiCalls)
          : 0,
      apiErrorCount,
      apiSuccessRate:
        totalApiCalls > 0 ? (totalApiCalls - apiErrorCount) / totalApiCalls : 1,
      totalToolCalls,
      toolErrorCount,
      toolSuccessRate:
        totalToolCalls > 0
          ? (totalToolCalls - toolErrorCount) / totalToolCalls
          : 1,
      totalQueries: stats.total_queries || 0,
      startTime: actualStart,
      endTime: actualEnd,
    };
  }

  /**
   * 工具调用统计（按工具名聚合，持久化来源 query_logs，重启不清零）
   * @param limit 返回 Top N 工具
   */
  async getToolStats(limit: number = 10): Promise<{
    totalToolCalls: number;
    uniqueToolsUsed: number;
    toolErrorCount: number;
    topTools: Array<{
      name: string;
      count: number;
      successCount: number;
      errorCount: number;
    }>;
  }> {
    await this.init();
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_006'
      );
    }

    // #2744：一次 GROUP BY 扫描同时得出 TopN 与 totals，避免同请求两轮全表聚合。
    const rows = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        this.db?.all(
          `SELECT tool_name,
                  COUNT(*) AS cnt,
                  SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS ok
           FROM ${QUERY_LOG_TABLE}
           WHERE type = 'tool_call' AND owner_key = ?
           GROUP BY tool_name
           ORDER BY cnt DESC`,
          [getRequestPrincipalKey()],
          (err: Error | null, rows: unknown[]) => {
            if (err) reject(err);
            else resolve((rows || []) as Array<Record<string, unknown>>);
          }
        );
      }
    );

    let totalToolCalls = 0;
    let toolErrorCount = 0;
    const namedToolNames = new Set<string>();
    const namedRows: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const cnt = Number(row.cnt || 0);
      const ok = Number(row.ok || 0);
      totalToolCalls += cnt;
      toolErrorCount += cnt - ok;
      const name = row.tool_name;
      if (typeof name === 'string' && name.length > 0) {
        namedToolNames.add(name);
        namedRows.push(row);
      }
    }
    const topTools = namedRows.slice(0, limit).map((r) => {
      const cnt = Number(r.cnt || 0);
      const ok = Number(r.ok || 0);
      return {
        name: r.tool_name as string,
        count: cnt,
        successCount: ok,
        errorCount: cnt - ok,
      };
    });

    return {
      totalToolCalls,
      uniqueToolsUsed: namedToolNames.size,
      toolErrorCount,
      topTools,
    };
  }

  /**
   * 错误统计（持久化来源 query_logs，重启不清零）
   * 统计 api_call / tool_call 中 success=0 的记录
   */
  async getErrorStats(limit: number = 10): Promise<{
    totalErrors: number;
    totalCalls: number;
    errorRate: number;
    topErrors: Array<{ type: string; count: number }>;
  }> {
    await this.init();
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_007'
      );
    }

    const rows = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        this.db?.all(
          `SELECT COALESCE(substr(error, 1, 80), 'unknown') AS err_type,
                  COUNT(*) AS cnt
           FROM ${QUERY_LOG_TABLE}
           WHERE success = 0 AND error IS NOT NULL AND error != ''
             AND owner_key = ?
           GROUP BY err_type
           ORDER BY cnt DESC
           LIMIT ?`,
          [getRequestPrincipalKey(), limit],
          (err: Error | null, rows: unknown[]) => {
            if (err) reject(err);
            else resolve((rows || []) as Array<Record<string, unknown>>);
          }
        );
      }
    );

    const totals = await new Promise<Record<string, number>>(
      (resolve, reject) => {
        this.db?.get(
          `SELECT COUNT(*) AS cnt,
                  SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS errs
           FROM ${QUERY_LOG_TABLE}
           WHERE type IN ('api_call', 'tool_call') AND owner_key = ?`,
          [getRequestPrincipalKey()],
          (err: Error | null, row: unknown) => {
            if (err) reject(err);
            else
              resolve((row || { cnt: 0, errs: 0 }) as Record<string, number>);
          }
        );
      }
    );

    const totalCalls = Number(totals.cnt || 0);
    const totalErrors = Number(totals.errs || 0);

    return {
      totalErrors,
      totalCalls,
      errorRate:
        totalCalls > 0
          ? Math.round((totalErrors / totalCalls) * 10000) / 100
          : 0,
      topErrors: rows.map((r) => ({
        type: r.err_type as string,
        count: Number(r.cnt || 0),
      })),
    };
  }

  /**
   * 清理指定时间之前的日志
   */
  async prune(beforeTimestamp: number): Promise<number> {
    await this.init();
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_005'
      );
    }

    const result = await this.dbMutex.run(async () => {
      return await new Promise<any>((resolve, reject) => {
        this.db?.run(
          `DELETE FROM ${QUERY_LOG_TABLE} WHERE timestamp < ? AND owner_key = ?`,
          [beforeTimestamp, getRequestPrincipalKey()],
          function (this: { changes: number }, err: Error | null) {
            if (err) {
              reject(err);
            } else {
              resolve(this);
            }
          }
        );
      });
    });

    const deletedCount = result?.changes || 0;
    if (deletedCount > 0) {
      logger.info('查询日志清理完成', { deletedCount, beforeTimestamp });
    }
    return deletedCount;
  }

  /** issue #2643：按保留策略清理全部 owner 的历史查询日志 */
  async pruneAll(beforeTimestamp: number): Promise<number> {
    await this.init();
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'QLS_005'
      );
    }
    // #2681：分批删除 + 批间让出事件循环，避免首次启动一次 DELETE 十余万行阻塞数秒
    const PRUNE_BATCH_SIZE = 5000;
    let deletedCount = 0;
    for (;;) {
      const result = await this.dbMutex.run(async () => {
        return await new Promise<{ changes?: number }>((resolve, reject) => {
          this.db?.run(
            `DELETE FROM ${QUERY_LOG_TABLE} WHERE rowid IN (SELECT rowid FROM ${QUERY_LOG_TABLE} WHERE timestamp < ? AND owner_key IS NOT NULL LIMIT ?)`,
            [beforeTimestamp, PRUNE_BATCH_SIZE],
            function (this: { changes?: number }, err: Error | null) {
              if (err) reject(err);
              else resolve(this);
            }
          );
        });
      });
      const batchDeleted = result?.changes || 0;
      deletedCount += batchDeleted;
      if (batchDeleted < PRUNE_BATCH_SIZE) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (deletedCount > 0) {
      logger.info('查询日志全量清理完成', {
        deletedCount,
        beforeTimestamp,
      });
    }
    return deletedCount;
  }

  /**
   * 关闭数据库连接
   */
  async close(): Promise<void> {
    if (this.db) {
      await new Promise<void>((resolve, reject) => {
        this.db?.close((err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
      this.db = null;
    }
  }

  /**
   * 数据库行记录转 QueryLogEntry
   */
  private rowToEntry(row: Record<string, unknown>): QueryLogEntry {
    const entry: QueryLogEntry = {
      id: row.id as string,
      sessionId: row.session_id as string,
      type: row.type as QueryLogEntry['type'],
      model: (row.model as string) || undefined,
      promptTokens: row.prompt_tokens as number,
      outputTokens: row.output_tokens as number,
      totalTokens: row.total_tokens as number,
      durationMs: row.duration_ms as number,
      success: row.success === 1,
      error: (row.error as string) || undefined,
      toolName: (row.tool_name as string) || undefined,
      retryCount: (row.retry_count as number) ?? undefined,
      turnCount: (row.turn_count as number) ?? undefined,
      toolCallCount: (row.tool_call_count as number) ?? undefined,
      timestamp: row.timestamp as number,
    };

    if (row.metadata) {
      try {
        entry.metadata = JSON.parse(row.metadata as string);
      } catch {
        entry.metadata = { raw: row.metadata as string };
      }
    }

    return entry;
  }
}

/**
 * 全局单例
 */
let globalQueryLogStore: QueryLogStore | null = null;
/** 多租户 §6.1：**租户级**查询日志库实例（同租户的用户共用连接，行级隔离靠 `owner_key`） */
const scopedQueryLogStores = new Map<string, QueryLogStore>(); // key = tenantId

/**
 * 获取查询日志存储实例。
 *
 * 多租户 §6.1（2026-10-24 拍板"租户级 DB"）：本地身份 ⇒ 原全局实例（零变更）；
 * 已认证身份 ⇒ **该租户**的实例（`tenants/<t>/app.db`），用户维度的可见性由
 * 每条 SQL 的 `owner_key = <tenant>:<user>` 决定。
 * 本类所有公开方法都先 `await this.init()` ⇒ 新实例首次读写会自动建表，无需额外预热。
 */
export function getQueryLogStore(): QueryLogStore {
  const principal = getRequestPrincipal();
  if (!isLocalPrincipal(principal)) {
    const tenantKey = principal.tenantId;
    const existing = scopedQueryLogStores.get(tenantKey);
    if (existing) return existing;
    const scoped = new QueryLogStore(resolveTenantDbPath(principal));
    scopedQueryLogStores.set(tenantKey, scoped);
    // 登记键用**创建者**的 `<tenant>:<user>`：purge 按 `<tenant>:` 前缀关闭 ⇒
    // 无论哪个用户触发创建，删租户都能命中这**一个**租户级实例。
    registerScopedResource(principalKeyOf(principal), async () => {
      await scoped.close();
      scopedQueryLogStores.delete(tenantKey);
    });
    return scoped;
  }
  if (!globalQueryLogStore) {
    globalQueryLogStore = new QueryLogStore();
  }
  return globalQueryLogStore;
}

/**
 * 重置全局实例（主要用于测试）
 */
export function resetQueryLogStore(): void {
  globalQueryLogStore = null;
  scopedQueryLogStores.clear();
}
