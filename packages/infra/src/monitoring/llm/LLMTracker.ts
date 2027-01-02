/**
 * LLM 调用跟踪器
 * 按会话聚合统计 token 消耗和成本信息
 */

import { createLogger, LogLevel } from '../logs/Logger.js';
import { OTelAwareLogger } from '../logs/OTelAwareLogger.js';
import {
  appendLogEntry,
  getCurrentLogTenantId,
  type StructuredLogEntry,
  type LogSource,
} from '../logs/LogMemory.js';
import { Database } from '@openliri/infra/external';
import { resolveDbPath } from '@openliri/infra/environment';
// 租户级 DB（基础设施专项 §6.1 期 3）：库按**租户**分，用户靠 `owner_key` 行级隔离
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';

interface LLMCallRecord {
  requestId: string;
  timestamp: string;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  reasoningTokens: number;
  costUsd: number;
  durationMs: number;
  request?: object;
  response?: object;
}

interface SessionLLMStats {
  sessionId: string;
  title?: string;
  totalRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreateTokens: number;
  totalReasoningTokens: number;
  totalCostUsd: number;
  models: string[];
  providers: string[];
  firstCallAt: string;
  lastCallAt: string;
}

interface SessionSummary {
  sessionId: string;
  title?: string;
  totalRequests: number;
  totalTokens: number;
  totalCostUsd: number;
  firstCallAt: string;
  lastCallAt: string;
  models: string[];
}

interface SessionDetail extends SessionLLMStats {
  calls: LLMCallRecord[];
}

/**
 * 敏感信息脱敏工具
 * 支持多种敏感信息类型的自动识别和脱敏
 */
class SensitiveDataScrubber {
  private apiKeyPatterns = [
    /sk-[a-zA-Z0-9]{20,}/g,
    /pk_[a-zA-Z0-9]{20,}/g,
    /AKIA[a-zA-Z0-9]{16}/g,
    /apikey.*?["']([^"']+)["']/gi,
    /api_key.*?["']([^"']+)["']/gi,
    /apiKey.*?["']([^"']+)["']/gi,
    /secret.*?["']([^"']+)["']/gi,
    /access_token.*?["']([^"']+)["']/gi,
    /accessToken.*?["']([^"']+)["']/gi,
    /Bearer\s+[a-zA-Z0-9._-]+/gi,
    /X-API-Key:\s*[a-zA-Z0-9._-]+/gi,
    /Authorization:\s*[a-zA-Z0-9._-]+/gi,
    /api-[a-zA-Z0-9]{32,}/g,
    /[a-zA-Z0-9]{32,}/g,
  ];

  private piiPatterns = [
    /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g,
    /(1[3-9]\d{9})/g,
    /(\d{18})/g,
    /(\d{15})/g,
    /(\d{17}[\dXx])/g,
    /((?:\d{3}[-.]?){2}\d{4})/g,
    /(\d{4}[-.]?\d{4}[-.]?\d{4}[-.]?\d{4})/g,
    /(\d{4}[-.]?\d{6})/g,
  ];

  private ipPatterns = [
    /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/g,
    /([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}/g,
  ];

  private urlPatterns = [/(?:https?:\/\/)[^\s]+/g];

  private credentialPatterns = [
    /password.*?["']([^"']+)["']/gi,
    /passwd.*?["']([^"']+)["']/gi,
    /pwd.*?["']([^"']+)["']/gi,
    /username.*?["']([^"']+)["']/gi,
    /user.*?["']([^"']+)["']/gi,
    /login.*?["']([^"']+)["']/gi,
    /email.*?["']([^"']+)["']/gi,
    /phone.*?["']([^"']+)["']/gi,
    /mobile.*?["']([^"']+)["']/gi,
    /address.*?["']([^"']+)["']/gi,
  ];

  private secretPatterns = [
    /-----BEGIN\s+[A-Z ]+-----[\s\S]*?-----END\s+[A-Z ]+-----/g,
    /(\b[0-9a-f]{40}\b)/g,
    /(\b[0-9a-f]{64}\b)/g,
  ];

  scrub(obj: unknown): unknown {
    if (typeof obj === 'string') {
      return this.scrubString(obj);
    }
    if (Array.isArray(obj)) {
      return obj.map((item) => this.scrub(item));
    }
    if (typeof obj === 'object' && obj !== null) {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(obj)) {
        if (this.isSensitiveKey(key)) {
          result[key] = '***';
        } else {
          result[key] = this.scrub(value);
        }
      }
      return result;
    }
    return obj;
  }

  private scrubString(str: string): string {
    let result = str;

    for (const pattern of this.secretPatterns) {
      result = result.replace(pattern, '***');
    }

    for (const pattern of this.apiKeyPatterns) {
      result = result.replace(pattern, '***');
    }

    for (const pattern of this.credentialPatterns) {
      result = result.replace(pattern, '$1: "***"');
    }

    for (const pattern of this.piiPatterns) {
      result = result.replace(pattern, '***');
    }

    for (const pattern of this.ipPatterns) {
      result = result.replace(pattern, '***.***.***.***');
    }

    return result;
  }

  private isSensitiveKey(key: string): boolean {
    const sensitiveKeys = [
      'api_key',
      'apikey',
      'apiKey',
      'secret',
      'password',
      'token',
      'key',
      'credentials',
      'access_token',
      'accessToken',
      'auth_token',
      'authToken',
      'bearer',
      'authorization',
      'username',
      'user',
      'login',
      'email',
      'phone',
      'mobile',
      'tel',
      'address',
      'id_card',
      'idCard',
      'identity',
      'ssn',
      'credit_card',
      'creditCard',
      'bank_card',
      'bankCard',
      'cvv',
      'pin',
      'passphrase',
      'private_key',
      'privateKey',
      'public_key',
      'publicKey',
      'ssh_key',
      'sshKey',
      'certificate',
      'cert',
      'fingerprint',
      'mac_address',
      'macAddress',
      'ip',
      'host',
      'url',
      'endpoint',
      'connection_string',
      'connectionString',
      'database_url',
      'databaseUrl',
      'dsn',
    ];
    return sensitiveKeys.some((k) => key.toLowerCase().includes(k));
  }
}

export class LLMTracker {
  private sessionStats = new Map<string, SessionLLMStats>();
  private sessionCalls = new Map<string, LLMCallRecord[]>();
  private logger = createLogger({ module: 'LLMTracker', source: 'llm' });
  private otelLogger = new OTelAwareLogger({
    module: 'LLMTracker',
    source: 'llm',
  } as any);
  private scrubber = new SensitiveDataScrubber();
  private db: Database | null = null;
  private initialized = false;

  /** 初始化 DB 表并从持久化数据恢复 */
  async init(): Promise<void> {
    if (this.initialized) return;
    try {
      this.db = new Database(resolveDbPath());
      this.createSchema();
      // 从 DB 恢复会话统计
      await this.restoreFromDB();
      this.initialized = true;
      this.logger.info('LLMTracker DB 初始化完成', {
        sessions: this.sessionStats.size,
        calls: this.countTotalCalls(),
      });
    } catch (err) {
      this.logger.warn('LLMTracker DB 初始化失败，使用纯内存模式', {
        error: String(err),
      });
      this.db = null;
    }
  }

  /**
   * 多租户 P1（2026-10-21）：为**非本地身份**同步开库并建表。
   *
   * 为什么同步：`recordLLMCall` 是同步方法（热路径），异步 `init()` 未完成期间的记录
   * 会因 `db === null` 被跳过 ⇒ 该身份的调用记录静默丢失。同步建表保证首条即落库。
   * **不做** `restoreFromDB()`（异步）：内存统计从空开始，仅影响该用户首屏的历史聚合，
   * 不影响写入与本次运行统计。
   */
  openScopedSync(path: string): void {
    if (this.initialized) return;
    try {
      this.db = new Database(path);
      this.createSchema();
      this.initialized = true;
    } catch (err) {
      this.logger.warn('LLMTracker 分区库初始化失败，使用纯内存模式', {
        error: String(err),
      });
      this.db = null;
    }
  }

  /**
   * 关闭 DB 连接（幂等）。
   *
   * 多租户 P5：删租户前由 `core/identity/scopedResources` 的登记器调用释放分区句柄；
   * **不**清理 `scopedTrackers`（由调用方 closer 负责摘除缓存）。
   */
  close(): void {
    try {
      this.db?.close();
    } catch {
      // 已关闭 / 关闭中：忽略（幂等）
    }
    this.db = null;
    this.initialized = false;
  }

  /**
   * 内存 Map 的键：`<owner>\u0000<sessionId>`。
   *
   * 租户内两用户共用实例/连接（基础设施专项 §6.1），但内存统计**不能混算** ——
   * 同名会话必须各记各的。
   */
  private memoryKey(sessionId: string): string {
    return `${getRequestPrincipalKey()}\u0000${sessionId}`;
  }

  /** 当前身份的内存键前缀（遍历时过滤用） */
  private ownerPrefix(): string {
    return `${getRequestPrincipalKey()}\u0000`;
  }

  /** 建表/索引 DDL（`init` 与按身份同步开库共用，避免两份 DDL 漂移） */
  private createSchema(): void {
    if (!this.db) return;
    this.db.run(`
        CREATE TABLE IF NOT EXISTS llm_call_records (
          request_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          title TEXT,
          timestamp TEXT NOT NULL,
          model TEXT NOT NULL,
          provider TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER DEFAULT 0,
          cache_create_tokens INTEGER DEFAULT 0,
          reasoning_tokens INTEGER DEFAULT 0,
          cost_usd REAL NOT NULL DEFAULT 0,
          duration_ms INTEGER DEFAULT 0,
          owner_key TEXT NOT NULL DEFAULT 'local:local',
          PRIMARY KEY (request_id, owner_key)
        )
      `);
    // 旧库（单身份）补列：`ALTER` 不能改主键，但本地全 `local:local` ⇒ 不碰撞。
    // 无回调时兼容层会静默吞错 ⇒ 显式带回调，只对"非重复列"的失败告警。
    this.db.run(
      `ALTER TABLE llm_call_records ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
      (err: Error | null) => {
        if (err && !/duplicate column/i.test(err.message)) {
          this.logger.warn('llm_call_records 补 owner_key 列失败', {
            error: err.message,
          });
        }
      }
    );
    this.db.run(`
        CREATE INDEX IF NOT EXISTS idx_llm_calls_session
        ON llm_call_records(session_id, timestamp)
      `);
    // `restoreFromDB` 的启动恢复按 `owner_key + timestamp` 取近 7 天。
    // 仅有 `(session_id, timestamp)` 索引时该查询会全表扫 + 临时 B 树排序
    // （真机 25 万行实测 154ms，加索引后 63ms，且不再排序）。
    this.db.run(`
        CREATE INDEX IF NOT EXISTS idx_llm_calls_owner_ts
        ON llm_call_records(owner_key, timestamp)
      `);
  }

  private countTotalCalls(): number {
    let count = 0;
    for (const calls of this.sessionCalls.values()) count += calls.length;
    return count;
  }

  private async restoreFromDB(): Promise<void> {
    if (!this.db) return;
    // 加载最近 7 天的调用记录。
    // 边界值必须与写入侧同一文本格式（`toISOString()` ⇒ `...T...Z`）：
    // `datetime('now','-7 days')` 产出 `YYYY-MM-DD HH:MM:SS`（空格分隔），与 ISO 文本比较时
    // 第 10 位 `T`(0x54) > ` `(0x20) ⇒ 边界当天的记录全部被判为「晚于」⇒ 窗口被放宽近 24h。
    const rows = await new Promise<any[]>((resolve) => {
      this.db!.all(
        `SELECT * FROM llm_call_records
         WHERE owner_key = ?
           AND timestamp > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
         ORDER BY timestamp ASC`,
        [getRequestPrincipalKey()],
        (err: Error | null, rows: any[]) => resolve(err ? [] : rows)
      );
    });

    for (const row of rows) {
      const memKey = this.memoryKey(row.session_id);
      const existingStats = this.sessionStats.get(memKey);
      if (existingStats) {
        existingStats.totalRequests++;
        existingStats.totalInputTokens += row.input_tokens;
        existingStats.totalOutputTokens += row.output_tokens;
        existingStats.totalCostUsd += row.cost_usd;
        if (row.timestamp > existingStats.lastCallAt) {
          existingStats.lastCallAt = row.timestamp;
        }
        if (!existingStats.models.includes(row.model)) {
          existingStats.models.push(row.model);
        }
        if (!existingStats.providers.includes(row.provider)) {
          existingStats.providers.push(row.provider);
        }
      } else {
        this.sessionStats.set(memKey, {
          sessionId: row.session_id,
          title: row.title || undefined,
          totalRequests: 1,
          totalInputTokens: row.input_tokens,
          totalOutputTokens: row.output_tokens,
          totalCacheReadTokens: row.cache_read_tokens || 0,
          totalCacheCreateTokens: row.cache_create_tokens || 0,
          totalReasoningTokens: row.reasoning_tokens || 0,
          totalCostUsd: row.cost_usd,
          models: [row.model],
          providers: [row.provider],
          firstCallAt: row.timestamp,
          lastCallAt: row.timestamp,
        });
      }

      let calls = this.sessionCalls.get(memKey);
      if (!calls) {
        calls = [];
        this.sessionCalls.set(memKey, calls);
      }
      calls.push({
        requestId: row.request_id,
        timestamp: row.timestamp,
        model: row.model,
        provider: row.provider,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read_tokens || 0,
        cacheCreateTokens: row.cache_create_tokens || 0,
        reasoningTokens: row.reasoning_tokens || 0,
        costUsd: row.cost_usd,
        durationMs: row.duration_ms || 0,
      });
    }
  }

  private persistCall(params: {
    sessionId: string;
    requestId: string;
    title?: string;
    timestamp: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
    reasoningTokens: number;
    costUsd: number;
    durationMs: number;
  }): void {
    if (!this.db) return;
    try {
      this.db.run(
        `INSERT OR REPLACE INTO llm_call_records
         (request_id, session_id, title, timestamp, model, provider,
          input_tokens, output_tokens, cache_read_tokens, cache_create_tokens,
          reasoning_tokens, cost_usd, duration_ms, owner_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          params.requestId,
          params.sessionId,
          params.title || null,
          params.timestamp,
          params.model,
          params.provider,
          params.inputTokens,
          params.outputTokens,
          params.cacheReadTokens,
          params.cacheCreateTokens,
          params.reasoningTokens,
          params.costUsd,
          params.durationMs,
          getRequestPrincipalKey(),
        ]
      );
    } catch (err) {
      // DB 写入失败静默忽略，不影响主流程
    }
  }

  /**
   * 记录 LLM 调用
   */
  recordLLMCall(params: {
    sessionId: string;
    requestId: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreateTokens?: number;
    reasoningTokens?: number;
    costUsd: number;
    durationMs: number;
    request?: object;
    response?: object;
    title?: string;
  }): void {
    const now = new Date().toISOString();

    const callRecord: LLMCallRecord = {
      requestId: params.requestId,
      timestamp: now,
      model: params.model,
      provider: params.provider,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens ?? 0,
      cacheCreateTokens: params.cacheCreateTokens ?? 0,
      reasoningTokens: params.reasoningTokens ?? 0,
      costUsd: params.costUsd,
      durationMs: params.durationMs,
      request: params.request
        ? (this.scrubber.scrub(params.request) as object)
        : undefined,
      response: params.response
        ? (this.scrubber.scrub(params.response) as object)
        : undefined,
    };

    // 更新会话统计（内存键带 owner 前缀：租户内两用户的同名会话不得混算）
    const memKey = this.memoryKey(params.sessionId);
    const existingStats = this.sessionStats.get(memKey);
    if (existingStats) {
      existingStats.totalRequests++;
      existingStats.totalInputTokens += params.inputTokens;
      existingStats.totalOutputTokens += params.outputTokens;
      existingStats.totalCacheReadTokens += params.cacheReadTokens ?? 0;
      existingStats.totalCacheCreateTokens += params.cacheCreateTokens ?? 0;
      existingStats.totalReasoningTokens += params.reasoningTokens ?? 0;
      existingStats.totalCostUsd += params.costUsd;
      existingStats.lastCallAt = now;
      if (!existingStats.models.includes(params.model)) {
        existingStats.models.push(params.model);
      }
      if (!existingStats.providers.includes(params.provider)) {
        existingStats.providers.push(params.provider);
      }
      if (params.title) {
        existingStats.title = params.title;
      }
    } else {
      this.sessionStats.set(memKey, {
        sessionId: params.sessionId,
        title: params.title,
        totalRequests: 1,
        totalInputTokens: params.inputTokens,
        totalOutputTokens: params.outputTokens,
        totalCacheReadTokens: params.cacheReadTokens ?? 0,
        totalCacheCreateTokens: params.cacheCreateTokens ?? 0,
        totalReasoningTokens: params.reasoningTokens ?? 0,
        totalCostUsd: params.costUsd,
        models: [params.model],
        providers: [params.provider],
        firstCallAt: now,
        lastCallAt: now,
      });
    }

    // 保存调用记录（限制每个会话最多 10000 条）
    let calls = this.sessionCalls.get(memKey);
    if (!calls) {
      calls = [];
      this.sessionCalls.set(memKey, calls);
    }
    calls.push(callRecord);
    if (calls.length > 10000) {
      calls.shift();
    }

    // 持久化到 DB（异步，不阻塞主流程）
    this.persistCall({
      sessionId: params.sessionId,
      requestId: params.requestId,
      title: params.title,
      timestamp: now,
      model: params.model,
      provider: params.provider,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens ?? 0,
      cacheCreateTokens: params.cacheCreateTokens ?? 0,
      reasoningTokens: params.reasoningTokens ?? 0,
      costUsd: params.costUsd,
      durationMs: params.durationMs,
    });

    // 记录到日志系统（source='llm'）
    const logEntry: StructuredLogEntry = {
      timestamp: now,
      level: LogLevel.INFO,
      module: `LLMTracker/${params.sessionId.substring(0, 8)}`,
      message: 'LLM call recorded',
      data: {
        sessionId: params.sessionId,
        model: params.model,
        provider: params.provider,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        cacheReadTokens: params.cacheReadTokens,
        cacheCreateTokens: params.cacheCreateTokens,
        reasoningTokens: params.reasoningTokens,
        costUsd: params.costUsd,
        durationMs: params.durationMs,
      },
      source: 'llm' as LogSource,
      tenantId: getCurrentLogTenantId(),
    };
    appendLogEntry(logEntry);

    // P2-1（2026-11-04）：稳态计费行降 debug —— 同一事实已由上方 `appendLogEntry(logEntry)`
    // （结构化日志内存 = 日志查看器 LLM 列表的数据源）与 `persistCall()`（`llm_call_records` 落库）承载。
    // **零成本 = 计价异常**（未命中定价 / 无用量）⇒ 保持 warn，与 `CostTracker.resolveCostLogLevel`
    // 同口径；此处不直接复用该函数：`monitoring → cost` 的模块级依赖会与既有 `cost → monitoring`
    // 构成 R7 层内环（基线 0 环）。
    const callLogMessage = `LLM call recorded: ${params.model} ${params.inputTokens}/${params.outputTokens} tokens, $${params.costUsd.toFixed(4)}`;
    const callLogMeta = {
      sessionId: params.sessionId,
      provider: params.provider,
    };
    if (params.costUsd === 0) {
      this.logger.warn(callLogMessage, callLogMeta);
    } else {
      this.logger.debug(callLogMessage, callLogMeta);
    }

    // 输出 OTel 上下文感知的结构化日志（自动注入 traceId/spanId）
    // P2-1（2026-11-04）：同一次调用已由上方 `appendLogEntry(logEntry)` 写入**结构化日志内存**
    // （日志查看器的 LLM 调用列表即该数据源）⇒ 这里再打一条 app.log 属重复（实测 11 486 条）⇒ debug。
    this.otelLogger.debug('LLM 调用记录', {
      sessionId: params.sessionId,
      model: params.model,
      provider: params.provider,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens,
      cacheCreateTokens: params.cacheCreateTokens,
      reasoningTokens: params.reasoningTokens,
      costUsd: params.costUsd,
      durationMs: params.durationMs,
    });
  }

  /**
   * 获取会话统计
   */
  getSessionStats(sessionId: string): SessionLLMStats | null {
    return this.sessionStats.get(this.memoryKey(sessionId)) ?? null;
  }

  /**
   * 获取所有会话列表
   */
  getAllSessions(): SessionSummary[] {
    const summaries: SessionSummary[] = [];
    const prefix = this.ownerPrefix();
    for (const [key, stats] of this.sessionStats) {
      if (!key.startsWith(prefix)) continue; // 只列自己的（租户内共用实例）
      summaries.push({
        sessionId: stats.sessionId,
        title: stats.title,
        totalRequests: stats.totalRequests,
        totalTokens: stats.totalInputTokens + stats.totalOutputTokens,
        totalCostUsd: stats.totalCostUsd,
        firstCallAt: stats.firstCallAt,
        lastCallAt: stats.lastCallAt,
        models: stats.models,
      });
    }
    return summaries.sort((a, b) => b.lastCallAt.localeCompare(a.lastCallAt));
  }

  /**
   * 获取会话详情
   */
  getSessionDetail(sessionId: string): SessionDetail | null {
    const memKey = this.memoryKey(sessionId);
    const stats = this.sessionStats.get(memKey);
    const calls = this.sessionCalls.get(memKey) ?? [];

    if (!stats) {
      return null;
    }

    return {
      ...stats,
      calls: [...calls].sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
    };
  }

  /**
   * 获取所有会话的汇总统计
   */
  getGlobalSummary(): {
    totalSessions: number;
    totalRequests: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCostUsd: number;
  } {
    let totalRequests = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let totalSessions = 0;

    const prefix = this.ownerPrefix();
    for (const [key, stats] of this.sessionStats) {
      if (!key.startsWith(prefix)) continue; // 只汇总自己的
      totalSessions++;
      totalRequests += stats.totalRequests;
      totalInputTokens += stats.totalInputTokens;
      totalOutputTokens += stats.totalOutputTokens;
      totalCostUsd += stats.totalCostUsd;
    }

    return {
      totalSessions,
      totalRequests,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd,
    };
  }

  /**
   * 清理指定会话
   */
  clearSession(sessionId: string): void {
    const memKey = this.memoryKey(sessionId);
    this.sessionStats.delete(memKey);
    this.sessionCalls.delete(memKey);
  }

  /**
   * 清理所有会话（**仅当前身份**的；租户内共用实例不得清掉别人）
   */
  clearAll(): void {
    const prefix = this.ownerPrefix();
    for (const key of [...this.sessionStats.keys()]) {
      if (key.startsWith(prefix)) this.sessionStats.delete(key);
    }
    for (const key of [...this.sessionCalls.keys()]) {
      if (key.startsWith(prefix)) this.sessionCalls.delete(key);
    }
  }

  /**
   * 按时间删除持久化的 `llm_call_records`（#2960 ST-1 表级 retention）。
   *
   * `timestamp` 以 ISO 字符串写入（见 recordLLMCall），按字典序比较即可。
   * DB 未初始化/不可用时返回 0，不阻断调用方。
   */
  async pruneBefore(cutoffIso: string): Promise<number> {
    if (!this.db) await this.init();
    if (!this.db) return 0;
    return new Promise<number>((resolve, reject) => {
      this.db!.run(
        `DELETE FROM llm_call_records WHERE timestamp < ?`,
        [cutoffIso],
        function (this: { changes?: number }, err: Error | null) {
          if (err) reject(err);
          else resolve(this.changes ?? 0);
        }
      );
    });
  }

  /**
   * 清理超过指定天数的会话
   */
  cleanupOldSessions(daysToKeep: number): number {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - daysToKeep);
    const cutoffStr = cutoff.toISOString();

    let cleanedCount = 0;
    // 内存键是 `<owner>\0<sessionId>`；按 key 删除即对（跨用户清理属维护动作：
    // 过期条目对谁都已无价值，且内存只是 DB 的缓存）。
    for (const [key, stats] of this.sessionStats) {
      if (stats.lastCallAt < cutoffStr) {
        this.sessionStats.delete(key);
        this.sessionCalls.delete(key);
        cleanedCount++;
      }
    }

    if (cleanedCount > 0) {
      this.logger.info(
        `Cleaned up ${cleanedCount} old sessions (older than ${daysToKeep} days)`
      );
    }

    return cleanedCount;
  }
}

export type { LLMCallRecord, SessionLLMStats, SessionSummary, SessionDetail };
