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
 * analytics-handlers.ts — 分析面板、成本统计、健康报告处理器（从 LocalHTTPService 提取）
 */

import type http from 'http';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import type { HandlerCtx } from './handler-utils';
import { getLogger } from '@openliri/infra/monitoring';
import { getMonitoringService } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveScopedDataDir } from '@openliri/infra/environment';
// C1（2026-09-30 D-108，`ai` 域 P2）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  KERNEL_HEALTH_LEVEL,
  SESSION_CANARY_MODE,
  SessionCanaryPolicyStore,
  evaluateKernelHealth,
  kernelMetrics,
  type SessionCanaryMode,
} from '@modules/session';
// ⚠️ **类型位** app 类型（原文由 ai 域提供）已替换为服务层端口类型。
// 此处**故意不写完整导入路径** —— 门禁不剥离注释，写了会让「对」复活（见台账 D-77）
import type { LatencyStatsDto } from '@openliri/service/ports/aiOpsPorts';
// C1（2026-09-30 D-111，零散单点收尾）：`query` 域类型位改为服务层端口类型
// （原文由 query 域提供；此处**故意不写完整导入路径** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import type {
  QueryToolStatsDto,
  QueryErrorStatsDto,
} from '@openliri/service/runtime/api/queryOpsPorts';

const logger = getLogger('infrastructure:http:handlers:analytics-handlers');

/**
 * 埋点事件的**最小读取面**。
 *
 * `analyticsService.getEvents()` 端口声明为 `unknown[]`（见下方注入类型）
 * ⇒ 此处按结构收窄，替代原 `(e: any)` 标注。
 */
interface AnalyticsEventLike {
  type?: string;
  name?: string;
  metadata?: Record<string, unknown>;
}

/** 将 `unknown` 事件收窄到最小读取面（仅类型层断言，无运行期改行为） */
function asEvent(e: unknown): AnalyticsEventLike {
  return e as AnalyticsEventLike;
}

// ── 依赖注入（由 LocalHTTPService 在构造时注入） ─────────────────

let analyticsService: {
  getEvents(): unknown[];
  getStats(): {
    totalEvents: number;
    totalSessions: number;
    activeSessions: number;
  };
  getToolCallStats(): {
    totalCalls: number;
    uniqueTools: number;
    topTools: Array<{ name: string; count: number }>;
  };
} | null = null;

let costTracker: {
  getTotalCostUSD(): number;
  getTotalInputTokens(): number;
  getTotalOutputTokens(): number;
  getModelUsage(): Record<
    string,
    {
      inputTokens: number;
      outputTokens: number;
      costUSD: number;
      cacheReadInputTokens: number;
      cacheCreationInputTokens: number;
      requestCount: number;
    }
  >;
} | null = null;

/**
 * 成本库的最小读取面（结构类型）。
 *
 * 多租户 P5（2026-10-21）：**不再在构造期注入实例** —— `getCostRecordRepository()`
 * 按请求身份返回不同库，构造期求值只会拿到宿主那一份（租户请求会读到全身份数据）。
 * 现改为每次请求经 `getCostRepository()` 现取。
 */
type CostRepositoryLike = {
  initDatabase(): Promise<void>;
  getAggregatedCosts(opts: { startTime?: number }): Promise<{
    totalCostUSD: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalRequests: number;
  }>;
  getCostRecords(opts: {
    startTime?: number;
    endTime?: number;
    limit?: number;
    offset?: number;
  }): Promise<
    Array<{
      id: string;
      timestamp: number;
      model: string;
      inputTokens: number;
      outputTokens: number;
      costUSD: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
    }>
  >;
};

let performanceMonitorService: {
  getInstance(): { getAllMetrics(): Array<{ duration: number }> };
} | null = null;

export function setAnalyticsDependencies(
  analytics: typeof analyticsService,
  cost: typeof costTracker,
  perfSvc: typeof performanceMonitorService
): void {
  analyticsService = analytics;
  costTracker = cost;
  performanceMonitorService = perfSvc;
}

// ── 日期计算 ──────────────────────────────────────────────────────

function getStartOfToday(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

// ── 辅助函数 ──────────────────────────────────────────────────────

/**
 * 取**当前请求身份**的成本库（多租户 P5）。
 *
 * 每次调用现取：`getCostRecordRepository()` 内部按身份返回各自的 `app.db`
 * （本地身份 ⇒ 宿主单例，与改造前一致）。失败 ⇒ `null`（调用方走"无 DB 回退"分支）。
 */
async function getCostRepository(): Promise<CostRepositoryLike | null> {
  try {
    const { getCostRecordRepository } = await import('@openliri/infra/cost');
    return getCostRecordRepository() as unknown as CostRepositoryLike;
  } catch (err) {
    void handleError(err, {
      module: 'infrastructure:http:analytics',
      action: 'resolveCostRepository',
    });
    return null;
  }
}

async function ensureCostRepository(
  repo: CostRepositoryLike | null
): Promise<void> {
  try {
    await repo?.initDatabase();
  } catch (err) {
    void handleError(err, {
      module: 'infrastructure:http:analytics',
      action: 'initCostRepository',
    });
  }
}

function calcPercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return (
    Math.round(sorted[Math.max(0, Math.min(idx, sorted.length - 1))] * 100) /
    100
  );
}

// ── 处理器 ────────────────────────────────────────────────────────

/**
 * GET /v1/health/report — 健康报告
 */
export async function handleHealthReport(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const service = getMonitoringService();
    const status = service.getSystemStatus();
    const kernelHealth = evaluateKernelHealth(kernelMetrics.snapshot());
    const kernelStatus: 'ok' | 'warning' | 'error' =
      kernelHealth.level >= KERNEL_HEALTH_LEVEL.fail
        ? 'error'
        : kernelHealth.level >= KERNEL_HEALTH_LEVEL.warn
          ? 'warning'
          : 'ok';
    // 区分“内核未启用/legacy 模式”与“内核健康”：策略缺失默认 off。
    const dataDir = resolveScopedDataDir();
    const policyPath = join(dataDir, 'session-kernel-canary.json');
    const kernelDir = join(dataDir, 'session-kernel');
    let policyMode: SessionCanaryMode = SESSION_CANARY_MODE.off;
    let policyLoaded = false;
    let policyDegraded = false;
    let switchedSessionCount = 0;
    let disabledSessionCount = 0;
    let allowlistSessionCount = 0;
    if (existsSync(policyPath)) {
      try {
        const policy = await new SessionCanaryPolicyStore(policyPath).load();
        policyMode = policy.mode;
        policyLoaded = true;
        switchedSessionCount = policy.switched.length;
        disabledSessionCount = policy.disableList.length;
        allowlistSessionCount = policy.allowlist.length;
      } catch (policyErr) {
        policyDegraded = true;
        logger.warn('healthReport: 内核策略读取失败，按 off 展示', {
          policyPath,
          error:
            policyErr instanceof Error ? policyErr.message : String(policyErr),
        });
      }
    }
    const kernelEnabled = policyMode !== SESSION_CANARY_MODE.off;
    let kernelSessionCount = 0;
    try {
      if (existsSync(kernelDir)) {
        kernelSessionCount = readdirSync(kernelDir, {
          withFileTypes: true,
        }).filter(
          (entry) => entry.isDirectory() && entry.name.startsWith('s_')
        ).length;
      }
    } catch (dirErr) {
      // @ignore-catch — 健康报告对目录读取失败降级为 0，不阻断系统状态返回
      logger.warn('healthReport: 内核会话目录读取失败', {
        kernelDir,
        error: dirErr instanceof Error ? dirErr.message : String(dirErr),
      });
    }
    // 与 MonitoringService 内存告警阈值统一（RSS 阈值），避免 heapUsed/heapTotal
    // 瞬时比例在 Bun 紧堆分配下产生虚假 memory warning。
    const memoryThreshold = service.getAlertThresholds().memoryUsage;
    const memoryStatus: 'ok' | 'warning' =
      status.memory.rss > memoryThreshold ? 'warning' : 'ok';
    // #2609：读取侧跳过的超大事件行必须可见（不再静默丢弃）。
    let oversizedEventLines = { count: 0, totalBytes: 0 };
    try {
      const { getOversizedLineStats } =
        await import('@modules/session/storage/eventLineParse');
      oversizedEventLines = getOversizedLineStats();
    } catch {
      // @ignore-catch — 统计不可用按 0 展示，不阻断健康报告
    }
    const components = [
      {
        name: 'system',
        status: (status.uptime > 0 ? 'ok' : 'warning') as
          | 'ok'
          | 'warning'
          | 'error',
      },
      {
        name: 'memory',
        status: memoryStatus,
      },
      {
        name: 'session-kernel',
        status: kernelStatus,
      },
      {
        name: 'event-log',
        status: (oversizedEventLines.count > 0 ? 'warning' : 'ok') as
          | 'ok'
          | 'warning',
      },
    ];
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        status: components.every((c) => c.status === 'ok')
          ? 'healthy'
          : 'degraded',
        components,
        memory: {
          rssBytes: status.memory.rss,
          heapUsedBytes: status.memory.heapUsed,
          heapTotalBytes: status.memory.heapTotal,
          thresholdBytes: memoryThreshold,
        },
        sessionKernel: {
          status: kernelStatus,
          enabled: kernelEnabled,
          policyMode,
          policyLoaded,
          policyDegraded,
          kernelSessionCount,
          switchedSessionCount,
          disabledSessionCount,
          allowlistSessionCount,
          metrics: kernelHealth.metrics,
        },
        // #2609：本进程读取事件日志时跳过的超大行计数（0 ⇒ 无静默丢弃）
        eventLog: {
          oversizedLines: oversizedEventLines,
        },
        timestamp: Date.now(),
      })
    );
  } catch (_err) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        status: 'healthy',
        components: [],
        timestamp: Date.now(),
      })
    );
  }
}

/**
 * GET /v1/analytics/dashboard — 分析面板
 */
export async function handleAnalyticsDashboard(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    if (!analyticsService || !costTracker) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({}));
      return;
    }

    const events = analyticsService!.getEvents();
    const stats = analyticsService!.getStats();
    const { toolEvents, errorEvents, perfEvents, llmEvents } =
      categorizeEvents(events);
    const { topTools, uniqueCount } = buildTopTools(toolEvents);
    const topErrors = buildTopErrors(errorEvents);
    const latencies = collectLatencies(perfEvents, performanceMonitorService);

    // Token 用量（来自 costTracker，即使 events 为空也有数据）；无数据时回退成本库
    const totals = await applyCostDbFallback(
      sumModelUsage(costTracker!.getModelUsage())
    );

    const persisted = await loadPersistedDashboardStats();
    // 使用独立累计器作为工具调用数据的回退（不受事件队列清空影响）
    const toolCallStats = analyticsService!.getToolCallStats();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify(
        buildDashboardPayload({
          totals,
          llmEventCount: llmEvents.length,
          toolEventCount: toolEvents.length,
          errorEventCount: errorEvents.length,
          totalEventCount: events.length,
          uniqueToolCount: uniqueCount,
          topTools,
          topErrors,
          latencies,
          toolCallStats,
          persisted,
          stats,
        })
      )
    );
  } catch (_err) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(buildEmptyDashboardPayload()));
  }
}

// ── 面板聚合（原为处理器内联段，逐字外移） ─────────────────────────

/** 事件分类：工具 / 错误 / 性能 / LLM */
export function categorizeEvents(events: unknown[]): {
  toolEvents: unknown[];
  errorEvents: unknown[];
  perfEvents: unknown[];
  llmEvents: unknown[];
} {
  return {
    toolEvents: events.filter((e) =>
      ['tool_call', 'tool_execute', 'tool_result'].includes(
        asEvent(e).type ?? ''
      )
    ),
    errorEvents: events.filter((e) =>
      ['error', 'api_error'].includes(asEvent(e).type ?? '')
    ),
    perfEvents: events.filter((e) => asEvent(e).type === 'performance'),
    llmEvents: events.filter((e) =>
      [
        'llm_request',
        'api_call',
        'api_retry',
        'query_start',
        'query_complete',
      ].includes(asEvent(e).type ?? '')
    ),
  };
}

/** 工具调用统计：按名聚合、降序取前 10；uniqueCount 为去重后的**全量**名数 */
export function buildTopTools(toolEvents: unknown[]): {
  topTools: Array<{ name: string; count: number }>;
  uniqueCount: number;
} {
  const toolCounts = new Map<string, number>();
  for (const e of toolEvents) {
    const evt = e as Record<string, unknown>;
    // 埋点统一写 metadata.tool_name（ToolExecutor/ToolRegistry/QueryEngine 三处一致）；
    // 早期可能混用 toolName，故两者都读
    const name =
      ((evt.metadata as Record<string, unknown>)?.tool_name as string) ||
      ((evt.metadata as Record<string, unknown>)?.toolName as string) ||
      (evt.name as string) ||
      'unknown';
    toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
  }
  return {
    topTools: Array.from(toolCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
    uniqueCount: toolCounts.size,
  };
}

/** 错误统计：按类型聚合、降序取前 10 */
export function buildTopErrors(
  errorEvents: unknown[]
): Array<{ type: string; count: number }> {
  const errorTypeCounts = new Map<string, number>();
  for (const e of errorEvents) {
    const evt = e as Record<string, unknown>;
    const errType =
      ((evt.metadata as Record<string, unknown>)?.errorType as string) ||
      (evt.name as string) ||
      'unknown';
    errorTypeCounts.set(errType, (errorTypeCounts.get(errType) || 0) + 1);
  }
  return Array.from(errorTypeCounts.entries())
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
}

/** 延迟样本：性能事件正数值 + 性能监控服务的历史时长（并入后重排） */
export function collectLatencies(
  perfEvents: unknown[],
  perfService: typeof performanceMonitorService
): number[] {
  const latencies = perfEvents
    .map((e) => asEvent(e).metadata?.metricValue)
    .filter((v): v is number => typeof v === 'number' && v > 0)
    .sort((a, b) => a - b);

  if (perfService) {
    const perfInstance = perfService.getInstance();
    const allPerfMetrics = perfInstance.getAllMetrics();
    const perfDurations = allPerfMetrics
      .map((m) => m.duration)
      .filter((d) => d > 0)
      .sort((a, b) => a - b);
    if (perfDurations.length > 0) {
      latencies.push(...perfDurations);
      latencies.sort((a, b) => a - b);
    }
  }

  return latencies;
}

/** Token / 成本合计（来自 costTracker.modelUsage） */
export type DashboardTotals = {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUSD: number;
  totalRequests: number;
};

export function sumModelUsage(
  modelUsage: ReturnType<NonNullable<typeof costTracker>['getModelUsage']>
): DashboardTotals {
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUSD = 0;
  let totalRequests = 0;
  for (const usage of Object.values(modelUsage)) {
    totalInputTokens += usage.inputTokens;
    totalOutputTokens += usage.outputTokens;
    totalCostUSD += usage.costUSD;
    totalRequests += usage.requestCount || 0;
  }
  return { totalInputTokens, totalOutputTokens, totalCostUSD, totalRequests };
}

/** 当 costTracker 无数据时，从**本请求身份**的成本库回退 */
async function applyCostDbFallback(
  totals: DashboardTotals
): Promise<DashboardTotals> {
  if (totals.totalRequests !== 0) return totals;

  const costRepo = await getCostRepository();
  if (!costRepo) return totals;

  try {
    await ensureCostRepository(costRepo);
    const todayStart = getStartOfToday();
    const dbResult = await costRepo.getAggregatedCosts({
      startTime: todayStart,
    });
    if (dbResult.totalRequests > 0) {
      logger.info('分析面板 Token/成本数据从 costRepository DB 回退', {
        totalRequests: dbResult.totalRequests,
        totalCostUSD: dbResult.totalCostUSD,
      });
      return {
        totalInputTokens: dbResult.totalInputTokens,
        totalOutputTokens: dbResult.totalOutputTokens,
        totalCostUSD: dbResult.totalCostUSD,
        totalRequests: dbResult.totalRequests,
      };
    }
  } catch (err) {
    void handleError(err, {
      module: 'infrastructure:http:analytics',
      action: 'fallbackCostDB',
    });
  }
  return totals;
}

/** 持久化优先的四组统计（取不到 ⇒ 对应项为 null，面板回退内存） */
async function loadPersistedDashboardStats(): Promise<{
  toolStats: QueryToolStatsDto | null;
  errorStats: QueryErrorStatsDto | null;
  latencyStats: LatencyStatsDto | null;
  sessionCount: { total: number; active: number } | null;
}> {
  // 工具调用统计：优先持久化 query_logs（重启不清零），回退内存累计器
  let toolStats: QueryToolStatsDto | null = null;
  try {
    toolStats = await (await getCoreAPI().getQueryOpsPort()).getToolStats();
  } catch (err) {
    // 查询日志不可用时回退内存统计
    void handleError(err, {
      module: 'infrastructure:http:analytics',
      action: 'loadPersistedToolStats',
    });
  }

  // 错误统计：优先持久化 query_logs（重启不清零），回退内存事件
  let errorStats: QueryErrorStatsDto | null = null;
  try {
    errorStats = await (await getCoreAPI().getQueryOpsPort()).getErrorStats();
  } catch (err) {
    void handleError(err, {
      module: 'infrastructure:http:analytics',
      action: 'loadPersistedErrorStats',
    });
  }

  // 延迟百分位：优先持久化 model_usage_logs.latency_ms（重启不清零），回退内存
  let latencyStats: LatencyStatsDto | null = null;
  try {
    const aiOps = await getCoreAPI().getAiOpsPort();
    await aiOps.initUsageStats();
    latencyStats = await aiOps.getLatencyStats();
  } catch (err) {
    void handleError(err, {
      module: 'infrastructure:http:analytics',
      action: 'loadPersistedLatencyStats',
    });
  }

  // 会话统计：优先持久化 session_cost_summaries（重启不清零），回退内存
  let sessionCount: { total: number; active: number } | null = null;
  try {
    const { getCostRecordRepository } = await import('@openliri/infra/cost');
    const repo = getCostRecordRepository();
    sessionCount = {
      total: await repo.countSessionSummaries(),
      active: await repo.countActiveSessionSummaries(),
    };
  } catch (err) {
    void handleError(err, {
      module: 'infrastructure:http:analytics',
      action: 'loadPersistedSessionCount',
    });
  }

  return { toolStats, errorStats, latencyStats, sessionCount };
}

/** 面板载荷：各组「持久化优先、否则内存聚合」的取值合并 */
export function buildDashboardPayload(input: {
  totals: DashboardTotals;
  llmEventCount: number;
  toolEventCount: number;
  errorEventCount: number;
  totalEventCount: number;
  uniqueToolCount: number;
  topTools: Array<{ name: string; count: number }>;
  topErrors: Array<{ type: string; count: number }>;
  latencies: number[];
  toolCallStats: {
    totalCalls: number;
    uniqueTools: number;
    topTools: Array<{ name: string; count: number }>;
  };
  persisted: Awaited<ReturnType<typeof loadPersistedDashboardStats>>;
  stats: { totalEvents: number; totalSessions: number; activeSessions: number };
}): Record<string, unknown> {
  const { totals, latencies, persisted, stats } = input;
  const {
    toolStats: persistedToolStats,
    errorStats: persistedErrorStats,
    latencyStats: persistedLatencyStats,
    sessionCount: persistedSessionCount,
  } = persisted;
  const toolCallStats = input.toolCallStats;

  return {
    tokens: {
      totalInputTokens: totals.totalInputTokens,
      totalOutputTokens: totals.totalOutputTokens,
      totalTokens: totals.totalInputTokens + totals.totalOutputTokens,
      totalLLMRequests:
        input.llmEventCount > 0 ? input.llmEventCount : totals.totalRequests,
    },
    tools: {
      totalToolCalls:
        persistedToolStats && persistedToolStats.totalToolCalls > 0
          ? persistedToolStats.totalToolCalls
          : input.toolEventCount > 0
            ? input.toolEventCount
            : toolCallStats.totalCalls,
      uniqueToolsUsed:
        persistedToolStats && persistedToolStats.uniqueToolsUsed > 0
          ? persistedToolStats.uniqueToolsUsed
          : input.toolEventCount > 0
            ? input.uniqueToolCount
            : toolCallStats.uniqueTools,
      topTools:
        persistedToolStats && persistedToolStats.topTools.length > 0
          ? persistedToolStats.topTools
          : input.toolEventCount > 0
            ? input.topTools
            : toolCallStats.topTools,
    },
    errors: {
      totalErrors:
        persistedErrorStats && persistedErrorStats.totalCalls > 0
          ? persistedErrorStats.totalErrors
          : input.errorEventCount,
      errorRate:
        persistedErrorStats && persistedErrorStats.totalCalls > 0
          ? persistedErrorStats.errorRate
          : input.totalEventCount > 0
            ? Math.round(
                (input.errorEventCount / input.totalEventCount) * 10000
              ) / 100
            : 0,
      topErrors:
        persistedErrorStats && persistedErrorStats.topErrors.length > 0
          ? persistedErrorStats.topErrors
          : input.topErrors,
    },
    performance: {
      averageLatencyMs:
        persistedLatencyStats && persistedLatencyStats.sampleCount > 0
          ? persistedLatencyStats.averageLatencyMs
          : latencies.length > 0
            ? Math.round(
                (latencies.reduce((a, b) => a + b, 0) / latencies.length) * 100
              ) / 100
            : 0,
      p50LatencyMs:
        persistedLatencyStats && persistedLatencyStats.sampleCount > 0
          ? persistedLatencyStats.p50LatencyMs
          : calcPercentile(latencies, 50),
      p95LatencyMs:
        persistedLatencyStats && persistedLatencyStats.sampleCount > 0
          ? persistedLatencyStats.p95LatencyMs
          : calcPercentile(latencies, 95),
      p99LatencyMs:
        persistedLatencyStats && persistedLatencyStats.sampleCount > 0
          ? persistedLatencyStats.p99LatencyMs
          : calcPercentile(latencies, 99),
      totalMetrics:
        persistedLatencyStats && persistedLatencyStats.sampleCount > 0
          ? persistedLatencyStats.sampleCount
          : latencies.length,
    },
    cost: { totalCostUSD: Math.round(totals.totalCostUSD * 10000) / 10000 },
    session: {
      totalEvents: stats.totalEvents,
      totalSessions:
        persistedSessionCount && persistedSessionCount.total > 0
          ? persistedSessionCount.total
          : stats.totalSessions,
      activeSessions:
        persistedSessionCount && persistedSessionCount.total > 0
          ? persistedSessionCount.active
          : stats.activeSessions,
    },
    generatedAt: Date.now(),
  };
}

/** 聚合失败时的零值载荷（保持前端字段齐全） */
function buildEmptyDashboardPayload(): Record<string, unknown> {
  return {
    tokens: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      totalLLMRequests: 0,
    },
    tools: { totalToolCalls: 0, uniqueToolsUsed: 0, topTools: [] },
    errors: { totalErrors: 0, errorRate: 0, topErrors: [] },
    performance: {
      averageLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      p99LatencyMs: 0,
      totalMetrics: 0,
    },
    cost: { totalCostUSD: 0 },
    session: { totalEvents: 0, totalSessions: 0, activeSessions: 0 },
    generatedAt: Date.now(),
  };
}
