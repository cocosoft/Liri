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
 * 模型使用量统计服务
 * 对标 CC 源码 cc-switch/src-tauri/src/services/usage_stats.rs 实现
 *
 * 负责：
 * - model_usage_logs 表的创建和维护
 * - 请求日志记录
 * - 多维度聚合统计（总览/每日趋势/模型/供应商）
 */

import { Database } from '@openliri/infra/external';
import { randomUUID } from 'crypto';
import { resolveDbPath } from '@openliri/infra/environment';
// 多租户 P5：使用日志带归属（删除租户时可按前缀清除）
import { currentOwnerKey } from '@openliri/kernel/identity/requestScope.js';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

const logger = getLogger('ai:usageStats');

const USAGE_LOGS_TABLE = 'model_usage_logs';

// ─── 数据类型 ───────────────────────────────────────────

/** 使用量汇总 */
export interface UsageSummary {
  totalRequests: number;
  totalCost: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  successRate: number;
}

/** 每日统计 */
export interface DailyStats {
  date: string;
  requestCount: number;
  totalCost: number;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
}

/** 模型统计 */
export interface ModelStats {
  model: string;
  requestCount: number;
  totalTokens: number;
  totalCost: number;
  avgLatencyMs: number;
}

/** 供应商统计 */
export interface ProviderStats {
  providerId: string;
  providerName: string;
  requestCount: number;
  totalTokens: number;
  totalCost: number;
  successRate: number;
  avgLatencyMs: number;
}

/** 请求日志记录 */
export interface UsageLogRecord {
  /** 主键 */
  id: string;
  /** 模型名称 */
  model: string;
  /** 供应商ID */
  providerId?: string;
  /** 输入 token 数 */
  inputTokens: number;
  /** 输出 token 数 */
  outputTokens: number;
  /** 缓存读取 token 数 */
  cacheReadTokens: number;
  /** 缓存写入 token 数 */
  cacheCreationTokens: number;
  /** 总成本 (USD) */
  costUSD: number;
  /** 延迟 (ms) */
  latencyMs: number;
  /** HTTP 状态码 */
  statusCode: number;
  /** 是否为流式请求 */
  isStreaming: boolean;
  /** 请求时间戳 (秒) */
  timestamp: number;
  /** 错误信息 */
  errorMessage?: string;
}

/** 创建日志记录的参数 */
export interface CreateUsageLogParams {
  model: string;
  providerId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUSD: number;
  latencyMs: number;
  statusCode?: number;
  isStreaming?: boolean;
  errorMessage?: string;
  /** [v1.2] 请求唯一标识，用于与 cost_records 表对账 */
  requestId?: string;
}

/** 查询过滤器 */
export interface UsageLogFilter {
  model?: string;
  providerId?: string;
  startDate?: number;
  endDate?: number;
  statusCode?: number;
  limit?: number;
  offset?: number;
}

/** 分页结果 */
export interface PaginatedLogs {
  data: UsageLogRecord[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * 模型使用量统计服务
 */
export class UsageStatsService {
  private static instance: UsageStatsService;

  private db: Database | null = null;
  private dbPath: string;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  private constructor(dbPath: string = resolveDbPath()) {
    this.dbPath = dbPath;
  }

  /** 显式 `dbPath` 实例缓存（键 = 路径；仅测试/工具注入，如 `':memory:'`） */
  private static explicitInstances = new Map<string, UsageStatsService>();

  static getInstance(dbPath?: string): UsageStatsService {
    // 2026-10-24：显式路径（测试/工具注入）按路径分桶，**不**复用默认单例 ——
    // 原"首次创建后忽略入参"会让 `:memory:` 在默认单例已存在时拿到真实 `app.db`。
    if (dbPath !== undefined) {
      const existing = UsageStatsService.explicitInstances.get(dbPath);
      if (existing) return existing;
      const created = new UsageStatsService(dbPath);
      UsageStatsService.explicitInstances.set(dbPath, created);
      return created;
    }
    if (!UsageStatsService.instance) {
      UsageStatsService.instance = new UsageStatsService(dbPath);
    }
    return UsageStatsService.instance;
  }

  /**
   * 一次性实例（**不触碰单例**）：用于删除租户等运维场景
   *
   * 与 `getInstance()` 分开的原因：单例可能在任何模块导入期就以默认路径建好，
   * 运维操作必须显式指向"当前数据目录"，并在结束后 `close()`。
   */
  static async openAt(dbPath: string): Promise<UsageStatsService> {
    const service = new UsageStatsService(dbPath);
    await service.initialize();
    return service;
  }

  /**
   * 当前实例绑定的库路径
   *
   * 单例在**首次 import 时**即以当时的 `resolveDbPath()` 固定路径；测试期若之后才
   * `setUserDataDirOverride()`，单例仍指向旧根（真实库）⇒ 调用方需用本方法核对
   * "实例路径 vs 当前解析路径" 是否一致（见 `UsageTracker.shouldSkipUsageStatsWrite`）。
   */
  getDatabasePath(): string {
    return this.dbPath;
  }

  /** 关闭连接（一次性实例用完即关；单例不使用） */
  async close(): Promise<void> {
    const db = this.db;
    this.db = null;
    this.initialized = false;
    this.initPromise = null;
    if (!db) return;
    await new Promise<void>((resolve) => db.close(() => resolve()));
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this._doInitialize();
    return this.initPromise;
  }

  private async _doInitialize(): Promise<void> {
    try {
      this.db = await new Promise<Database>((resolve, reject) => {
        const db = new Database(this.dbPath, (err: Error | null) => {
          if (err) reject(err);
          else resolve(db);
        });
      });

      await this.createTables();
      this.initialized = true;
      logger.info('UsageStatsService 初始化完成');
    } catch (error) {
      await handleError(error, { module: 'ai:usage', action: 'initialize' });
      throw new AppError(
        'Failed to initialize UsageStatsService',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'USAGE_INIT_FAILED',
        { cause: error }
      );
    }
  }

  private async createTables(): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    const run = (sql: string): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        this.db!.run(sql, (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });

    await run(`
      CREATE TABLE IF NOT EXISTS ${USAGE_LOGS_TABLE} (
        id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        provider_id TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL DEFAULT 200,
        is_streaming INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL,
        error_message TEXT,
        request_id TEXT,
        owner_key TEXT
      )
    `);

    // [v1.2] 为已有数据库新增 request_id 列（如果不存在）
    try {
      await run(`
        ALTER TABLE ${USAGE_LOGS_TABLE} ADD COLUMN request_id TEXT
      `);
    } catch {
      // 列已存在时忽略（SQLite 不支持 IF NOT EXISTS for ALTER TABLE）
    }

    // 多租户 P5：为已有数据库新增 owner_key 列（幂等；NULL ⇒ 本地/历史行）
    try {
      await run(`
        ALTER TABLE ${USAGE_LOGS_TABLE} ADD COLUMN owner_key TEXT
      `);
    } catch {
      // 列已存在时忽略
    }

    await run(`
      CREATE INDEX IF NOT EXISTS idx_usage_logs_owner
      ON ${USAGE_LOGS_TABLE}(owner_key)
    `);

    await run(`
      CREATE INDEX IF NOT EXISTS idx_usage_logs_model
      ON ${USAGE_LOGS_TABLE}(model)
    `);

    await run(`
      CREATE INDEX IF NOT EXISTS idx_usage_logs_timestamp
      ON ${USAGE_LOGS_TABLE}(timestamp)
    `);

    await run(`
      CREATE INDEX IF NOT EXISTS idx_usage_logs_provider
      ON ${USAGE_LOGS_TABLE}(provider_id)
    `);

    // 2026-12-26：延迟百分位查询按 latency_ms 排序/offset（真机 200-375ms 慢查询）；
    // 单列索引服务本地全库统计，复合索引服务租户 owner_key + latency_ms 过滤。
    await run(`
      CREATE INDEX IF NOT EXISTS idx_usage_logs_latency
      ON ${USAGE_LOGS_TABLE}(latency_ms)
    `);

    await run(`
      CREATE INDEX IF NOT EXISTS idx_usage_logs_owner_latency
      ON ${USAGE_LOGS_TABLE}(owner_key, latency_ms)
    `);

    logger.info('model_usage_logs 表创建/验证完成');
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.db) {
      throw new AppError(
        'UsageStatsService not initialized',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'USAGE_NOT_INIT'
      );
    }
  }

  private runAsync(sql: string, params?: unknown[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.db!.run(sql, params || [], (err: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private getAsync<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
      this.db!.get(sql, params || [], (err: Error | null, row: any) => {
        if (err) reject(err);
        else resolve(row as T | undefined);
      });
    });
  }

  private allAsync<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return new Promise<T[]>((resolve, reject) => {
      this.db!.all(sql, params || [], (err: Error | null, rows: unknown[]) => {
        if (err) reject(err);
        else resolve(rows as T[]);
      });
    });
  }

  // ─── 日志记录 ────────────────────────────────────────

  /** 记录一条使用日志 */
  async logUsage(params: CreateUsageLogParams): Promise<UsageLogRecord> {
    this.ensureInitialized();

    const id = randomUUID();
    const timestamp = Math.floor(Date.now() / 1000);

    await this.runAsync(
      `INSERT INTO ${USAGE_LOGS_TABLE}
       (id, model, provider_id, input_tokens, output_tokens, cache_read_tokens,
        cache_creation_tokens, cost_usd, latency_ms, status_code, is_streaming,
        timestamp, error_message, request_id, owner_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        params.model,
        params.providerId || null,
        params.inputTokens,
        params.outputTokens,
        params.cacheReadTokens || 0,
        params.cacheCreationTokens || 0,
        params.costUSD,
        params.latencyMs,
        params.statusCode || 200,
        params.isStreaming ? 1 : 0,
        timestamp,
        params.errorMessage || null,
        params.requestId || null,
        // 多租户 P5：本地身份 ⇒ NULL（与改造前一致）
        currentOwnerKey() ?? null,
      ]
    );

    return {
      id,
      model: params.model,
      providerId: params.providerId,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens || 0,
      cacheCreationTokens: params.cacheCreationTokens || 0,
      costUSD: params.costUSD,
      latencyMs: params.latencyMs,
      statusCode: params.statusCode || 200,
      isStreaming: params.isStreaming || false,
      timestamp,
      errorMessage: params.errorMessage,
    };
  }

  /**
   * 多租户 P5：删除某**归属前缀**下的使用日志（删除租户时调用）
   *
   * 只删 `owner_key LIKE '<prefix>%'` 的行；本地/历史行（`owner_key IS NULL`）保留。
   *
   * @returns 删除的行数
   */
  async deleteByOwnerPrefix(prefix: string): Promise<number> {
    if (!prefix) return 0;
    await this.initialize();
    return new Promise<number>((resolve, reject) => {
      this.db!.run(
        `DELETE FROM ${USAGE_LOGS_TABLE} WHERE owner_key LIKE ?`,
        [`${prefix}%`],
        function (this: { changes?: number }, err: Error | null) {
          if (err) reject(err);
          else resolve(this.changes ?? 0);
        }
      );
    });
  }

  // ─── 统计查询 ────────────────────────────────────────

  /**
   * 多租户 P5：读取侧的归属过滤条件
   *
   * - 本地/后台（无归属）⇒ `null`（不过滤：宿主/运维可看全库，与改造前一致）；
   * - 已认证 ⇒ 只读**自己的**行（`owner_key = '<tenantId>:<userId>'`）；
   *   历史/本地行 `owner_key IS NULL` 对已认证身份**不可见**（fail-closed）。
   */
  private ownerCondition(): { sql: string; value: string } | null {
    const owner = currentOwnerKey();
    return owner ? { sql: 'owner_key = ?', value: owner } : null;
  }

  /** 把归属条件并入 `conditions/values`（各读方法的统一收口） */
  private applyOwnerCondition(conditions: string[], values: unknown[]): void {
    const ownerCond = this.ownerCondition();
    if (!ownerCond) return;
    conditions.push(ownerCond.sql);
    values.push(ownerCond.value);
  }

  /** 获取使用量汇总 */
  async getUsageSummary(
    startDate?: number,
    endDate?: number,
    model?: string,
    providerId?: string
  ): Promise<UsageSummary> {
    this.ensureInitialized();

    const conditions: string[] = [];
    const values: unknown[] = [];

    if (startDate !== undefined) {
      conditions.push('timestamp >= ?');
      values.push(startDate);
    }
    if (endDate !== undefined) {
      conditions.push('timestamp <= ?');
      values.push(endDate);
    }
    if (model) {
      conditions.push('model = ?');
      values.push(model);
    }
    if (providerId) {
      conditions.push('provider_id = ?');
      values.push(providerId);
    }

    // 多租户 P5：已认证身份只看自己的行（本地 ⇒ 不过滤）
    this.applyOwnerCondition(conditions, values);

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const row = await this.getAsync<{
      total_requests: number;
      total_cost: number;
      total_input_tokens: number;
      total_output_tokens: number;
      total_cache_read_tokens: number;
      total_cache_creation_tokens: number;
      success_count: number;
    }>(
      `SELECT
        COUNT(*) as total_requests,
        ROUND(SUM(cost_usd), 6) as total_cost,
        SUM(input_tokens) as total_input_tokens,
        SUM(output_tokens) as total_output_tokens,
        SUM(cache_read_tokens) as total_cache_read_tokens,
        SUM(cache_creation_tokens) as total_cache_creation_tokens,
        SUM(CASE WHEN status_code < 400 THEN 1 ELSE 0 END) as success_count
      FROM ${USAGE_LOGS_TABLE} ${where}`,
      values
    );

    if (!row || row.total_requests === 0) {
      return {
        totalRequests: 0,
        totalCost: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        successRate: 100,
      };
    }

    return {
      totalRequests: row.total_requests,
      totalCost: row.total_cost,
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      totalCacheReadTokens: row.total_cache_read_tokens,
      totalCacheCreationTokens: row.total_cache_creation_tokens,
      successRate:
        row.total_requests > 0
          ? Math.round((row.success_count / row.total_requests) * 1000) / 10
          : 100,
    };
  }

  /** 获取每日统计趋势 */
  async getDailyTrends(
    startDate?: number,
    endDate?: number,
    model?: string
  ): Promise<DailyStats[]> {
    this.ensureInitialized();

    const conditions: string[] = [];
    const values: unknown[] = [];

    if (startDate !== undefined) {
      conditions.push('timestamp >= ?');
      values.push(startDate);
    }
    if (endDate !== undefined) {
      conditions.push('timestamp <= ?');
      values.push(endDate);
    }
    if (model) {
      conditions.push('model = ?');
      values.push(model);
    }

    // 多租户 P5：已认证身份只看自己的行（本地 ⇒ 不过滤）
    this.applyOwnerCondition(conditions, values);

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = await this.allAsync<{
      date: string;
      request_count: number;
      total_cost: number;
      total_tokens: number;
      total_input_tokens: number;
      total_output_tokens: number;
    }>(
      `SELECT
        date(timestamp, 'unixepoch') as date,
        COUNT(*) as request_count,
        ROUND(SUM(cost_usd), 6) as total_cost,
        SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) as total_tokens,
        SUM(input_tokens) as total_input_tokens,
        SUM(output_tokens) as total_output_tokens
      FROM ${USAGE_LOGS_TABLE} ${where}
      GROUP BY date
      ORDER BY date ASC`,
      values
    );

    return rows.map((r) => ({
      date: r.date,
      requestCount: r.request_count,
      totalCost: r.total_cost,
      totalTokens: r.total_tokens,
      totalInputTokens: r.total_input_tokens,
      totalOutputTokens: r.total_output_tokens,
    }));
  }

  /** 获取按模型统计 */
  async getModelStats(
    startDate?: number,
    endDate?: number
  ): Promise<ModelStats[]> {
    this.ensureInitialized();

    const conditions: string[] = [];
    const values: unknown[] = [];

    if (startDate !== undefined) {
      conditions.push('timestamp >= ?');
      values.push(startDate);
    }
    if (endDate !== undefined) {
      conditions.push('timestamp <= ?');
      values.push(endDate);
    }

    // 多租户 P5：已认证身份只看自己的行（本地 ⇒ 不过滤）
    this.applyOwnerCondition(conditions, values);

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = await this.allAsync<{
      model: string;
      request_count: number;
      total_tokens: number;
      total_cost: number;
      avg_latency_ms: number;
    }>(
      `SELECT
        model,
        COUNT(*) as request_count,
        SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) as total_tokens,
        ROUND(SUM(cost_usd), 6) as total_cost,
        ROUND(AVG(latency_ms)) as avg_latency_ms
      FROM ${USAGE_LOGS_TABLE} ${where}
      GROUP BY model
      ORDER BY request_count DESC`,
      values
    );

    return rows.map((r) => ({
      model: r.model,
      requestCount: r.request_count,
      totalTokens: r.total_tokens,
      totalCost: r.total_cost,
      avgLatencyMs: r.avg_latency_ms,
    }));
  }

  /** 获取按供应商统计 */
  async getProviderStats(
    startDate?: number,
    endDate?: number
  ): Promise<ProviderStats[]> {
    this.ensureInitialized();

    const conditions: string[] = [];
    const values: unknown[] = [];

    if (startDate !== undefined) {
      conditions.push('timestamp >= ?');
      values.push(startDate);
    }
    if (endDate !== undefined) {
      conditions.push('timestamp <= ?');
      values.push(endDate);
    }

    // 多租户 P5：已认证身份只看自己的行（本地 ⇒ 不过滤）
    this.applyOwnerCondition(conditions, values);

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = await this.allAsync<{
      provider_id: string;
      request_count: number;
      total_tokens: number;
      total_cost: number;
      success_rate: number;
      avg_latency_ms: number;
    }>(
      `SELECT
        COALESCE(provider_id, 'unknown') as provider_id,
        COUNT(*) as request_count,
        SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) as total_tokens,
        ROUND(SUM(cost_usd), 6) as total_cost,
        ROUND(100.0 * SUM(CASE WHEN status_code < 400 THEN 1 ELSE 0 END) / COUNT(*), 1) as success_rate,
        ROUND(AVG(latency_ms)) as avg_latency_ms
      FROM ${USAGE_LOGS_TABLE} ${where}
      GROUP BY provider_id
      ORDER BY request_count DESC`,
      values
    );

    return rows.map((r) => ({
      providerId: r.provider_id,
      providerName: r.provider_id,
      requestCount: r.request_count,
      totalTokens: r.total_tokens,
      totalCost: r.total_cost,
      successRate: r.success_rate,
      avgLatencyMs: r.avg_latency_ms,
    }));
  }

  /** 获取请求日志（分页） */
  async getRequestLogs(
    filter: UsageLogFilter,
    page: number = 1,
    pageSize: number = 20
  ): Promise<PaginatedLogs> {
    this.ensureInitialized();

    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filter.model) {
      conditions.push('model = ?');
      values.push(filter.model);
    }
    if (filter.providerId) {
      conditions.push('provider_id = ?');
      values.push(filter.providerId);
    }
    if (filter.startDate !== undefined) {
      conditions.push('timestamp >= ?');
      values.push(filter.startDate);
    }
    if (filter.endDate !== undefined) {
      conditions.push('timestamp <= ?');
      values.push(filter.endDate);
    }
    if (filter.statusCode !== undefined) {
      conditions.push('status_code = ?');
      values.push(filter.statusCode);
    }

    // 多租户 P5：已认证身份只看自己的行（本地 ⇒ 不过滤）
    this.applyOwnerCondition(conditions, values);

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRow = await this.getAsync<{ total: number }>(
      `SELECT COUNT(*) as total FROM ${USAGE_LOGS_TABLE} ${where}`,
      values
    );
    const total = countRow?.total || 0;

    const safePage = Math.max(1, page);
    const safePageSize = Math.min(100, Math.max(1, pageSize));
    const offset = (safePage - 1) * safePageSize;

    const rows = await this.allAsync<{
      id: string;
      model: string;
      provider_id: string | null;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
      cost_usd: number;
      latency_ms: number;
      status_code: number;
      is_streaming: number;
      timestamp: number;
      error_message: string | null;
    }>(
      `SELECT * FROM ${USAGE_LOGS_TABLE} ${where}
       ORDER BY timestamp DESC
       LIMIT ? OFFSET ?`,
      [...values, safePageSize, offset]
    );

    return {
      data: rows.map((r) => ({
        id: r.id,
        model: r.model,
        providerId: r.provider_id || undefined,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheCreationTokens: r.cache_creation_tokens,
        costUSD: r.cost_usd,
        latencyMs: r.latency_ms,
        statusCode: r.status_code,
        isStreaming: r.is_streaming === 1,
        timestamp: r.timestamp,
        errorMessage: r.error_message || undefined,
      })),
      total,
      page: safePage,
      pageSize: safePageSize,
    };
  }

  /** 获取请求总数（用于监控） */
  async getTotalLogCount(): Promise<number> {
    this.ensureInitialized();

    // 多租户 P5：已认证身份只统计自己的行（本地 ⇒ 全库）
    const ownerCond = this.ownerCondition();
    const row = await this.getAsync<{ total: number }>(
      `SELECT COUNT(*) as total FROM ${USAGE_LOGS_TABLE}${ownerCond ? ' WHERE owner_key = ?' : ''}`,
      ownerCond ? [ownerCond.value] : []
    );
    return row?.total || 0;
  }

  /**
   * 延迟百分位统计（持久化来源 model_usage_logs.latency_ms，重启不清零）
   */
  async getLatencyStats(): Promise<{
    sampleCount: number;
    averageLatencyMs: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    p99LatencyMs: number;
  }> {
    this.ensureInitialized();

    // 多租户 P5：已认证身份只看自己的样本（本地 ⇒ 全库）
    const ownerCond = this.ownerCondition();
    const ownerSql = ownerCond ? ' AND owner_key = ?' : '';
    const ownerValues = ownerCond ? [ownerCond.value] : [];

    const row = await this.getAsync<{ n: number; avg: number }>(
      `SELECT COUNT(*) as n, COALESCE(AVG(latency_ms), 0) as avg
       FROM ${USAGE_LOGS_TABLE} WHERE latency_ms > 0${ownerSql}`,
      ownerValues
    );
    const n = row?.n || 0;

    const percentile = async (p: number): Promise<number> => {
      if (n === 0) return 0;
      const offset = Math.max(0, Math.ceil(n * p) - 1);
      const r = await this.getAsync<{ v: number }>(
        `SELECT latency_ms as v FROM ${USAGE_LOGS_TABLE}
         WHERE latency_ms > 0${ownerSql} ORDER BY latency_ms LIMIT 1 OFFSET ?`,
        [...ownerValues, offset]
      );
      return r?.v || 0;
    };

    return {
      sampleCount: n,
      averageLatencyMs: Math.round(row?.avg || 0),
      p50LatencyMs: await percentile(0.5),
      p95LatencyMs: await percentile(0.95),
      p99LatencyMs: await percentile(0.99),
    };
  }
}

export const usageStatsService = UsageStatsService.getInstance();
