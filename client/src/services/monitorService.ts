import { httpLegacy as http, http as apiHttp } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import i18n from "../i18n";
import type { MetricPoint, Alert, LogEntry, SystemHealth } from "../types";

export interface SessionSummary {
  sessionId: string;
  title?: string;
  totalRequests: number;
  totalTokens: number;
  totalCostUsd: number;
  firstCallAt: string;
  lastCallAt: string;
  models: string[];
}

export interface LLMCallRecord {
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

export interface SessionDetail extends SessionSummary {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreateTokens: number;
  totalReasoningTokens: number;
  providers: string[];
  calls: LLMCallRecord[];
}

export interface MetricsData {
  requests: MetricPoint[];
  responseTime: MetricPoint[];
  errorRate: MetricPoint[];
  cpu: MetricPoint[];
  memory: MetricPoint[];
  /** 应用级（Node.js 进程）CPU 使用率历史 */
  appCpu: MetricPoint[];
  /** 应用级（Node.js 进程）内存使用量历史（MB） */
  appMemory: MetricPoint[];
}

export interface MonitorSummary {
  uptime: number;
  cpuPercent: number;
  memoryPercent: number;
  memoryUsedMB: number;
  memoryTotalMB: number;
  diskTotalGB: number;
  diskUsedGB: number;
  diskFreeGB: number;
  diskUsagePercent: number;
  loadAverage: number[];
  requestCount: number;
  errorCount: number;
  avgResponseTime: number;
}

export interface AnalyticsDashboardData {
  tokens: {
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalLLMRequests: number;
  };
  tools: {
    totalToolCalls: number;
    uniqueToolsUsed: number;
    topTools: Array<{ name: string; count: number }>;
  };
  errors: {
    totalErrors: number;
    errorRate: number;
    topErrors: Array<{ type: string; count: number }>;
  };
  performance: {
    averageLatencyMs: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    p99LatencyMs: number;
    totalMetrics: number;
  };
  cost: {
    totalCostUSD: number;
  };
  session: {
    totalEvents: number;
    totalSessions: number;
    activeSessions: number;
  };
  generatedAt: number;
}

export const monitorService = {
  async getMetrics(timeRange: number = 3600000): Promise<MetricsData> {
    return http.get<MetricsData>(
      `${ENDPOINTS.monitor.metrics}?range=${timeRange}`,
    );
  },

  async getSummary(): Promise<MonitorSummary> {
    return http.get<MonitorSummary>(ENDPOINTS.monitor.summary);
  },

  async getAlerts(acknowledged?: boolean): Promise<Alert[]> {
    const params =
      acknowledged !== undefined ? `?acknowledged=${acknowledged}` : "";
    return http.get<Alert[]>(`${ENDPOINTS.monitor.alerts}${params}`);
  },

  async acknowledgeAlert(id: string): Promise<void> {
    return http.post(ENDPOINTS.monitor.acknowledgeAlert(id), {});
  },

  /** 订阅实时系统日志流（SSE）；返回 AbortController 用于停止订阅 */
  async streamLogs(
    params: {
      level?: "debug" | "info" | "warn" | "error";
      source?: string;
      search?: string;
      module?: string;
      traceId?: string;
      startTime?: number;
      endTime?: number;
    },
    handlers: {
      onLog?: (entry: LogEntry) => void;
      onConnected?: () => void;
      onError?: (message: string) => void;
    },
  ): Promise<AbortController> {
    const searchParams = new URLSearchParams();
    if (params.level) searchParams.set("level", params.level);
    if (params.source) searchParams.set("source", params.source);
    if (params.search) searchParams.set("search", params.search);
    if (params.module) searchParams.set("module", params.module);
    if (params.traceId) searchParams.set("traceId", params.traceId);
    if (params.startTime)
      searchParams.set("start_time", String(params.startTime));
    if (params.endTime) searchParams.set("end_time", String(params.endTime));
    const qs = searchParams.toString();

    return apiHttp.stream(
      `${ENDPOINTS.monitor.logsStream}${qs ? `?${qs}` : ""}`,
      (payload, eventName = "message") => {
        if (eventName === "connected") {
          handlers.onConnected?.();
          return;
        }
        if (eventName !== "log") return;
        try {
          handlers.onLog?.(JSON.parse(payload) as LogEntry);
        } catch {
          // @ignore-catch: 忽略无法解析的 SSE 日志帧
        }
      },
      {
        onError: (err) =>
          handlers.onError?.(err instanceof Error ? err.message : String(err)),
      },
    );
  },

  async getLogs(params: {
    level?: "debug" | "info" | "warn" | "error";
    source?: string;
    search?: string;
    module?: string;
    traceId?: string;
    startTime?: number;
    endTime?: number;
    limit?: number;
    offset?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<{
    logs: LogEntry[];
    total: number;
    hasMore?: boolean;
    nextCursor?: string | null;
  }> {
    const searchParams = new URLSearchParams();
    if (params.level) searchParams.set("level", params.level);
    if (params.source) searchParams.set("source", params.source);
    if (params.search) searchParams.set("search", params.search);
    if (params.module) searchParams.set("module", params.module);
    if (params.traceId) searchParams.set("traceId", params.traceId);
    if (params.startTime)
      searchParams.set("start_time", String(params.startTime));
    if (params.endTime) searchParams.set("end_time", String(params.endTime));
    if (params.limit) searchParams.set("limit", String(params.limit));
    if (params.offset) searchParams.set("offset", String(params.offset));
    if (params.cursor) searchParams.set("cursor", params.cursor);

    return http.get<{
      logs: LogEntry[];
      total: number;
      hasMore?: boolean;
      nextCursor?: string | null;
    }>(`${ENDPOINTS.monitor.logs}?${searchParams.toString()}`, {
      signal: params.signal,
    });
  },

  async getLogDiagnostics(): Promise<{
    logsDir: string;
    files: Array<{ name: string; size: number; mtimeMs: number }>;
    totalBytes: number;
    rotatedCount: number;
    retention: { maxRotatedLogs: number; maxFileSizeBytes: number };
    diagnostic: {
      timestamp: number;
      overall: "healthy" | "degraded" | "unhealthy";
      checks: Array<{
        name: string;
        status: "pass" | "warn" | "fail";
        message: string;
        value?: unknown;
      }>;
      stats: {
        totalLines: number;
        errorCount: number;
        warnCount: number;
        infoCount: number;
        oldestEntry: number;
        newestEntry: number;
      };
    };
  }> {
    const result = await http.get<{
      logsDir: string;
      files: Array<{ name: string; size: number; mtimeMs: number }>;
      totalBytes: number;
      rotatedCount: number;
      retention: { maxRotatedLogs: number; maxFileSizeBytes: number };
      diagnostic: {
        timestamp: number;
        overall: "healthy" | "degraded" | "unhealthy";
        checks: Array<{
          name: string;
          status: "pass" | "warn" | "fail";
          message: string;
          value?: unknown;
        }>;
        stats: {
          totalLines: number;
          errorCount: number;
          warnCount: number;
          infoCount: number;
          oldestEntry: number;
          newestEntry: number;
        };
      };
    }>(`${ENDPOINTS.monitor.logsDiagnostics}`);
    if (
      !result ||
      typeof result !== "object" ||
      !result.diagnostic ||
      !Array.isArray(result.files) ||
      !result.retention ||
      typeof result.totalBytes !== "number" ||
      typeof result.rotatedCount !== "number"
    ) {
      throw new Error(i18n.t("logs.diagnosticsUnavailable"));
    }
    return result;
  },

  async cleanupLogs(): Promise<{
    deleted: number;
    files: string[];
    bytesFreed: number;
  }> {
    return http.post(`${ENDPOINTS.monitor.logsCleanup}`, {});
  },

  async getRunLogs(
    params: {
      date?: string;
      sessionId?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<{
    date: string;
    entries: Array<Record<string, unknown>>;
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
  }> {
    const searchParams = new URLSearchParams();
    if (params.date) searchParams.set("date", params.date);
    if (params.sessionId) searchParams.set("sessionId", params.sessionId);
    if (params.limit) searchParams.set("limit", String(params.limit));
    if (params.offset) searchParams.set("offset", String(params.offset));
    const qs = searchParams.toString();
    return http.get(`${ENDPOINTS.monitor.runLogs}${qs ? `?${qs}` : ""}`);
  },

  async getSystemHealth(): Promise<SystemHealth> {
    return http.get<SystemHealth>(ENDPOINTS.health.report);
  },

  async getAnalyticsDashboard(): Promise<AnalyticsDashboardData> {
    return http.get<AnalyticsDashboardData>(ENDPOINTS.analytics.dashboard);
  },

  async getSessions(params: {
    limit?: number;
    offset?: number;
    search?: string;
  }): Promise<{ sessions: SessionSummary[]; total: number }> {
    const searchParams = new URLSearchParams();
    if (params.limit) searchParams.set("limit", String(params.limit));
    if (params.offset) searchParams.set("offset", String(params.offset));
    if (params.search) searchParams.set("search", params.search);

    return http.get<{ sessions: SessionSummary[]; total: number }>(
      `${ENDPOINTS.monitor.sessions}?${searchParams.toString()}`,
    );
  },

  async getSessionDetail(sessionId: string): Promise<SessionDetail> {
    return http.get<SessionDetail>(ENDPOINTS.monitor.sessionDetail(sessionId));
  },

  async exportLogs(params: {
    format?: "json" | "csv";
    level?: string;
    source?: string;
    search?: string;
    module?: string;
    traceId?: string;
    startTime?: number;
    endTime?: number;
    raw?: boolean;
    confirmRaw?: boolean;
  }): Promise<Blob> {
    // 加固部署鉴权专项（2026-08-30）：原直连 fetch 无鉴权头 → LIRI_API_SECRET 下必 401。
    // 改走统一 http 客户端（Tauri 走 Rust http_proxy 注入 X-API-Key）。
    const res = await apiHttp.post<Blob>(ENDPOINTS.monitor.logsExport, params, {
      responseType: "blob",
    });
    if (!res.ok) {
      throw new Error(res.error?.message || i18n.t("logs.exportFailed"));
    }
    return res.data as Blob;
  },
};
