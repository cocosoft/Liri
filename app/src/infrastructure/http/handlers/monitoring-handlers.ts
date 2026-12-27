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
 * monitoring-handlers.ts — 监控相关 HTTP 处理器（从 LocalHTTPService 提取）
 */

import type http from 'http';
import { createHash } from 'crypto';
import { promises as fsPromises } from 'fs';
import { join } from 'path';
import os from 'os';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from './handler-utils';
import { readRequestBody, sendApiError } from './handler-utils';
import {
  addLogHandler,
  getLogger,
  LOG_RETENTION_POLICY,
  logDiagnostic,
} from '@openliri/infra/monitoring';
import { getMonitoringService } from '@openliri/infra/monitoring';
import { resolveLogsDir } from '@openliri/infra/environment';
import { formatApplicationDateKey } from '@openliri/infra/config';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope';
import {
  filterLogEntries,
  loadMonitorLogEntries,
  paginateLogEntries,
  parseMonitorLogQuery,
  readRunLogEntries,
  toApiLogEntry,
  toExportedLogEntry,
} from './monitoring-log-query';
import {
  getSystemCpuPercentAsync,
  getDiskInfoAsync,
} from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { queryAuditLogs } from '@openliri/infra/security';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';

const logger = getLogger('infra:handler:monitoring');

// ── 指标数据环形缓冲区 ────────────────────────────────────────────

interface MetricPoint {
  timestamp: number;
  value: number;
}

const MAX_BUFFER_POINTS = 360;
// 系统级指标
let cpuHistory: MetricPoint[] = [];
let memoryHistory: MetricPoint[] = [];
// 应用级指标（当前进程）
let appCpuHistory: MetricPoint[] = [];
let appMemoryHistory: MetricPoint[] = [];

// 进程 CPU 采样辅助（用于计算 CPU 使用率增量）
let prevCpuUsage: { user: number; system: number } | null = null;
let prevCpuSampleTime: number = 0;

/**
 * 计算当前进程的 CPU 使用率（%）
 * 基于 process.cpuUsage() 的增量除以时间间隔
 */
function sampleProcessCpuPercent(): number {
  const now = Date.now();
  const currentUsage = process.cpuUsage();
  if (!prevCpuUsage) {
    // 首次采样，只记录基准值
    prevCpuUsage = currentUsage;
    prevCpuSampleTime = now;
    return 0;
  }
  const deltaUser = currentUsage.user - prevCpuUsage.user;
  const deltaSystem = currentUsage.system - prevCpuUsage.system;
  const deltaTotalUs = deltaUser + deltaSystem; // 微秒
  const elapsedMs = now - prevCpuSampleTime;
  prevCpuUsage = currentUsage;
  prevCpuSampleTime = now;
  if (elapsedMs <= 0) return 0;
  // CPU% = (总CPU微秒 / (毫秒 * 1000)) * 100 = 微秒 / (毫秒 * 10)
  const percent = deltaTotalUs / (elapsedMs * 10);
  return Math.min(Math.round(percent * 10) / 10, 100);
}

/**
 * 采样当前进程的内存使用量（MB）
 */
function sampleProcessMemoryMB(): number {
  return Math.round((process.memoryUsage().rss / 1024 / 1024) * 100) / 100;
}

/**
 * 向环形缓冲区添加一个数据点
 */
function pushMetric(buffer: MetricPoint[], point: MetricPoint): void {
  buffer.push(point);
  if (buffer.length > MAX_BUFFER_POINTS) {
    buffer.shift();
  }
}

/**
 * 从缓冲区中筛选指定时间范围内的数据点
 */
function filterMetric(buffer: MetricPoint[], range: number): MetricPoint[] {
  const cutoff = Date.now() - range;
  return buffer.filter((p) => p.timestamp >= cutoff);
}

// ── 处理器 ────────────────────────────────────────────────────────

/**
 * GET /v1/monitor/summary — 监控摘要
 */
export async function handleMonitorSummary(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const service = getMonitoringService();
    const status = service.getSystemStatus();

    const cpuPercent = await getSystemCpuPercentAsync();
    const freeMemMB = Math.round(os.freemem() / 1024 / 1024);
    const totalMemMB = Math.round(os.totalmem() / 1024 / 1024);
    const usedMemMB = totalMemMB - freeMemMB;
    const memoryPercent =
      totalMemMB > 0 ? Math.round((usedMemMB / totalMemMB) * 100) : 0;
    const disk = await getDiskInfoAsync();
    const loadAverage =
      status.loadAverage.length > 0
        ? status.loadAverage.map((l) => Math.round(l * 100) / 100)
        : [];

    // 2-2（2026-09-03，评审 2 修复）：安全 KPI 并入监控摘要——
    // 单次 queryAuditLogs 全量读复用；不重复调 getAuditLogStats 二次同步读同一 JSONL。
    let security: Record<string, number> = {
      auditEventCount: 0,
      autoDeniedBlocks: 0,
    };
    try {
      const securityEvents = queryAuditLogs({});
      security = {
        auditEventCount: securityEvents.length,
        autoDeniedBlocks: securityEvents.filter(
          (e) => e.decision === 'auto_denied'
        ).length,
      };
    } catch {
      // 安全段失败不阻塞监控摘要
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        uptime: Math.floor(status.uptime),
        cpuPercent,
        memoryPercent,
        memoryUsedMB: usedMemMB,
        memoryTotalMB: totalMemMB,
        diskTotalGB: disk.totalGB,
        diskUsedGB: disk.usedGB,
        diskFreeGB: disk.freeGB,
        diskUsagePercent: disk.percent,
        loadAverage,
        requestCount: 0,
        errorCount: 0,
        avgResponseTime: 0,
        security,
        // P0-2（2026-12-09）：活跃 span 数（运维面板/巡检可直接观察泄漏趋势）
        otelActiveSpans: getOTelTracing().getActiveSpanCount(),
      })
    );
  } catch (_err) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        uptime: 0,
        cpuPercent: 0,
        memoryPercent: 0,
        memoryUsedMB: 0,
        memoryTotalMB: 0,
        diskTotalGB: 0,
        diskUsedGB: 0,
        diskFreeGB: 0,
        diskUsagePercent: 0,
        loadAverage: [],
        requestCount: 0,
        errorCount: 0,
        avgResponseTime: 0,
        security: { auditEventCount: 0, autoDeniedBlocks: 0 },
        otelActiveSpans: getOTelTracing().getActiveSpanCount(),
      })
    );
  }
}

/**
 * GET /v1/monitor/metrics — 监控指标
 * 返回系统级与应用级（当前进程）CPU/内存双线数据
 */
export async function handleMonitorMetrics(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const now = Date.now();

    // 系统级采样
    const sysCpu = await getSystemCpuPercentAsync();
    const sysMem =
      Math.round(((os.totalmem() - os.freemem()) / 1024 / 1024) * 100) / 100;

    // 应用级（进程级）采样
    const appCpu = sampleProcessCpuPercent();
    const appMem = sampleProcessMemoryMB();

    // 追加到各自的环形缓冲区
    pushMetric(cpuHistory, { timestamp: now, value: sysCpu });
    pushMetric(memoryHistory, { timestamp: now, value: sysMem });
    pushMetric(appCpuHistory, { timestamp: now, value: appCpu });
    pushMetric(appMemoryHistory, { timestamp: now, value: appMem });

    const range = 3600000; // 默认返回最近 1 小时数据
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        requests: [],
        responseTime: [],
        errorRate: [],
        cpu: filterMetric(cpuHistory, range), // 系统 CPU
        memory: filterMetric(memoryHistory, range), // 系统内存
        appCpu: filterMetric(appCpuHistory, range), // 应用 CPU
        appMemory: filterMetric(appMemoryHistory, range), // 应用内存
      })
    );
  } catch (_err) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        requests: [],
        responseTime: [],
        errorRate: [],
        cpu: [],
        memory: [],
        appCpu: [],
        appMemory: [],
      })
    );
  }
}

/**
 * GET /v1/monitor/alerts — 告警列表
 */
export async function handleMonitorAlerts(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const service = getMonitoringService();
    const alerts = service.getAlerts().map((msg, index) => ({
      id: `alert-${index}`,
      level: 'info' as const,
      message: msg,
      timestamp: Date.now(),
      acknowledged: false,
    }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(alerts));
  } catch (_err) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify([]));
  }
}

/**
 * POST /v1/monitor/alerts/:id/acknowledge — 确认告警
 */
export async function handleAcknowledgeAlert(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  params?: Record<string, string>
): Promise<void> {
  const alertId = params?.['$1'] || 'unknown';
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ success: true, id: alertId }));
}

/**
 * GET /v1/monitor/logs — 日志查询
 */
export async function handleMonitorLogs(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const host = req.headers.host || '127.0.0.1';
    const urlObj = new URL(req.url!, `http://${host}`);
    const input = Object.fromEntries(urlObj.searchParams.entries());
    const parsed = parseMonitorLogQuery(input, {
      defaultLimit: 50,
      maxLimit: 500,
    });
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: parsed.message,
      });
      return;
    }

    const allEntries = await loadMonitorLogEntries();
    const filtered = filterLogEntries(allEntries, parsed.query);
    const page = paginateLogEntries(filtered, parsed.query);
    const logs = page.logs.map(toApiLogEntry);

    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      JSON.stringify({
        logs,
        total: filtered.length,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'query_logs',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '查询日志失败',
    });
  }
}

function csvCell(value: string): string {
  const escaped = value.replace(/"/g, '""');
  // 防 CSV 公式注入：以 = + - @ 或制表/回车开头的单元格前置单引号
  const formulaSafe = /^[=+\-@\t\r]/.test(value.trimStart())
    ? `'${escaped}`
    : escaped;
  return `"${formulaSafe}"`;
}

/**
 * GET /v1/monitor/logs/stream — 实时日志流（SSE）
 *
 * 订阅进程内 Logger handler，按查询筛选与请求身份过滤后推送脱敏后的日志条目。
 */
export async function handleMonitorLogsStream(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let cleanupStream: (() => void) | null = null;
  try {
    const host = req.headers.host || '127.0.0.1';
    const urlObj = new URL(req.url!, `http://${host}`);
    const input = Object.fromEntries(urlObj.searchParams.entries());
    const parsed = parseMonitorLogQuery(input, {
      defaultLimit: 50,
      maxLimit: 500,
    });
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: parsed.message,
      });
      return;
    }

    const principal = getRequestPrincipal();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('event: connected\ndata: {}\n\n');

    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      cleanupStream?.();
    };

    const unsubscribe = addLogHandler((entry) => {
      if (closed) return;
      if (filterLogEntries([entry], parsed.query, principal).length === 0) {
        return;
      }
      try {
        res.write(
          `event: log\ndata: ${JSON.stringify(toApiLogEntry(entry))}\n\n`
        );
      } catch {
        cleanup();
      }
    });
    cleanupStream = unsubscribe;

    heartbeat = setInterval(() => {
      if (closed) return;
      try {
        res.write(': keep-alive\n\n');
      } catch (error) {
        logger.warn('monitor logs stream keep-alive failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        cleanup();
      }
    }, 15000);
    heartbeat.unref?.();

    req.on('close', cleanup);
    res.on('close', cleanup);
  } catch (error) {
    cleanupStream?.();
    if (heartbeat) clearInterval(heartbeat);
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'stream_logs',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '实时日志流失败',
    });
  }
}

/**
 * GET /v1/monitor/logs/diagnostics — 日志留存/健康诊断
 */
export async function handleMonitorLogDiagnostics(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const logsDir = resolveLogsDir();
    const appLogPath = join(logsDir, 'app.log');
    const diagnostic = await logDiagnostic.diagnose(appLogPath);

    const files: Array<{ name: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    try {
      const dirents = await fsPromises.readdir(logsDir, {
        withFileTypes: true,
      });
      for (const dirent of dirents) {
        if (!dirent.isFile()) continue;
        if (!dirent.name.endsWith('.log') && !dirent.name.includes('.log.')) {
          continue;
        }
        try {
          const stat = await fsPromises.stat(join(logsDir, dirent.name));
          files.push({
            name: dirent.name,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
          totalBytes += stat.size;
        } catch {
          // 单个文件 stat 失败跳过
        }
      }
    } catch {
      // 日志目录不存在 ⇒ 空清单
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      JSON.stringify({
        logsDir,
        files,
        totalBytes,
        rotatedCount: files.filter((file) => file.name.startsWith('app.log.'))
          .length,
        retention: {
          maxRotatedLogs: LOG_RETENTION_POLICY.maxRotatedFiles,
          maxFileSizeBytes: LOG_RETENTION_POLICY.maxFileSizeBytes,
          maxTotalBytes: LOG_RETENTION_POLICY.maxTotalBytes,
          rotationIntervalMs: LOG_RETENTION_POLICY.rotationIntervalMs,
          retentionDays: LOG_RETENTION_POLICY.retentionDays,
        },
        diagnostic,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'log_diagnostics',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取日志诊断失败',
    });
  }
}

const ROTATED_LOG_FILE_RE =
  /\.log\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

/**
 * POST /v1/monitor/logs/cleanup — 清理超过保留期的轮转日志并写审计回执
 */
export async function handleCleanupRotatedLogs(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const logsDir = resolveLogsDir();
    const cutoffMs =
      Date.now() - LOG_RETENTION_POLICY.retentionDays * 24 * 60 * 60 * 1000;
    let names: string[] = [];
    try {
      names = await fsPromises.readdir(logsDir);
    } catch {
      names = [];
    }

    const deleted: string[] = [];
    let bytesFreed = 0;
    for (const name of names) {
      if (!ROTATED_LOG_FILE_RE.test(name)) continue;
      const filePath = join(logsDir, name);
      try {
        const stat = await fsPromises.stat(filePath);
        if (stat.mtimeMs <= cutoffMs) {
          await fsPromises.unlink(filePath);
          deleted.push(name);
          bytesFreed += stat.size;
        }
      } catch {
        // 单个文件 stat/unlink 失败跳过
      }
    }
    deleted.sort();

    const principal = getRequestPrincipal();
    getLogger('audit:logs-cleanup').info('logs cleanup completed', {
      deleted: deleted.length,
      files: deleted,
      bytesFreed,
      retentionDays: LOG_RETENTION_POLICY.retentionDays,
      requester: principal.userId,
      tenantId: principal.tenantId,
    });

    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      JSON.stringify({
        deleted: deleted.length,
        files: deleted,
        bytesFreed,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'cleanup_logs',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '清理过期日志失败',
    });
  }
}

/**
 * GET /v1/monitor/run-logs — Agent 循环运行日志查询（脱敏）
 */
export async function handleMonitorRunLogs(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const host = req.headers.host || '127.0.0.1';
    const urlObj = new URL(req.url!, `http://${host}`);
    const date =
      urlObj.searchParams.get('date')?.trim() || formatApplicationDateKey();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: 'date 必须是 YYYY-MM-DD',
      });
      return;
    }
    const sessionId = urlObj.searchParams.get('sessionId')?.trim() || undefined;
    const limitRaw = urlObj.searchParams.get('limit');
    let limit = 100;
    if (limitRaw !== null && limitRaw !== '') {
      if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_request_error',
          message: 'limit 必须是正整数',
        });
        return;
      }
      limit = Math.min(Number(limitRaw), 1000);
    }
    const offsetRaw = urlObj.searchParams.get('offset');
    let offset = 0;
    if (offsetRaw !== null && offsetRaw !== '') {
      if (!/^\d+$/.test(offsetRaw)) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_request_error',
          message: 'offset 必须是非负整数',
        });
        return;
      }
      offset = Number(offsetRaw);
    }

    const result = await readRunLogEntries({ date, sessionId, limit, offset });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(result));
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'run_logs',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '查询运行日志失败',
    });
  }
}

/**
 * POST /v1/monitor/logs/export — 日志导出
 */
export async function handleExportLogs(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, 64 * 1024);
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: '请求体过大或无法读取',
      });
      return;
    }

    let params: Record<string, unknown>;
    try {
      const parsedBody: unknown = JSON.parse(rawBody || '{}');
      if (
        !parsedBody ||
        typeof parsedBody !== 'object' ||
        Array.isArray(parsedBody)
      ) {
        throw new Error('body must be an object');
      }
      params = parsedBody as Record<string, unknown>;
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: '请求体必须是 JSON 对象',
      });
      return;
    }

    const rawFormat = params.format === undefined ? 'json' : params.format;
    if (rawFormat !== 'json' && rawFormat !== 'csv') {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: 'format 仅支持 json 或 csv',
      });
      return;
    }
    const format = rawFormat;

    const rawExport = params.raw === true;
    if (rawExport && params.confirmRaw !== true) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: 'raw 导出需要 confirmRaw: true 二次确认',
      });
      return;
    }

    const parsedQuery = parseMonitorLogQuery(params, {
      defaultLimit: 5000,
      maxLimit: 5000,
    });
    if (!parsedQuery.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request_error',
        message: parsedQuery.message,
      });
      return;
    }

    const allEntries = await loadMonitorLogEntries();
    const filtered = filterLogEntries(allEntries, parsedQuery.query);
    const page = paginateLogEntries(filtered, parsedQuery.query);
    const exportEntries = page.logs.map(toExportedLogEntry);
    const principal = getRequestPrincipal();
    const exportTime = new Date().toISOString();
    const sha256 = createHash('sha256')
      .update(JSON.stringify(exportEntries))
      .digest('hex');
    const manifest = {
      generatedAt: exportTime,
      count: exportEntries.length,
      sha256,
      redacted: true,
      rawRequested: rawExport,
      filters: parsedQuery.query.filters,
    };

    getLogger('audit:logs-export').info(
      rawExport ? 'logs export completed (raw)' : 'logs export completed',
      {
      format,
      filters: parsedQuery.query.filters,
      count: exportEntries.length,
      offset: parsedQuery.query.offset,
      raw: rawExport,
      sha256,
        requester: principal.userId,
        tenantId: principal.tenantId,
      }
    );

    const timestamp = exportTime.replace(/[:.]/g, '-');
    const filename = `logs-${timestamp}`;

    if (format === 'csv') {
      const csvHeader =
        'timestamp,level,module,source,message,data,traceId,spanId,error\n';
      const csvRows = exportEntries.map((entry) =>
        [
          csvCell(entry.timestamp),
          csvCell(entry.level),
          csvCell(entry.module || ''),
          csvCell(entry.source || ''),
          csvCell(entry.message),
          csvCell(entry.data ? JSON.stringify(entry.data) : ''),
          csvCell(entry.traceId || ''),
          csvCell(entry.spanId || ''),
          csvCell(entry.error?.message || ''),
        ].join(',')
      );
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}.csv"`,
        'Cache-Control': 'no-store',
        'X-Log-Export-Count': String(exportEntries.length),
        'X-Log-Export-Sha256': sha256,
        'X-Log-Export-Redacted': 'true',
      });
      res.end(`\uFEFF${csvHeader}${csvRows.join('\n')}`);
    } else {
      const exportData = {
        exportTime,
        total: exportEntries.length,
        filters: parsedQuery.query.filters,
        manifest,
        logs: exportEntries,
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}.json"`,
        'Cache-Control': 'no-store',
        'X-Log-Export-Count': String(exportEntries.length),
        'X-Log-Export-Sha256': sha256,
        'X-Log-Export-Redacted': 'true',
      });
      res.end(JSON.stringify(exportData, null, 2));
    }
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'export_logs',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '导出日志失败',
    });
  }
}

/**
 * GET /v1/monitor/sessions — LLM 会话列表
 */
export async function handleMonitorSessions(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const urlObj = new URL(req.url!, `http://${req.headers.host}`);
    const limitRaw = urlObj.searchParams.get('limit');
    let limit = 20;
    if (limitRaw !== null && limitRaw !== '') {
      if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_request_error',
          message: 'limit 必须是正整数',
        });
        return;
      }
      limit = Math.min(Number(limitRaw), 1000);
    }
    const offsetRaw = urlObj.searchParams.get('offset');
    let offset = 0;
    if (offsetRaw !== null && offsetRaw !== '') {
      if (!/^\d+$/.test(offsetRaw)) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_request_error',
          message: 'offset 必须是非负整数',
        });
        return;
      }
      offset = Number(offsetRaw);
    }
    const { getLLMTracker } =
      await import('@openliri/infra/monitoring/llm/getLLMTracker');
    const llmTracker = getLLMTracker();
    const search = (urlObj.searchParams.get('search') || '')
      .trim()
      .toLowerCase();
    const allSessions = llmTracker.getAllSessions();
    const sessions = search
      ? allSessions.filter((session) => {
          const title = (session.title || '').toLowerCase();
          const models = (session.models || []).join(' ').toLowerCase();
          return (
            session.sessionId.toLowerCase().includes(search) ||
            title.includes(search) ||
            models.includes(search)
          );
        })
      : allSessions;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        sessions: sessions.slice(offset, offset + limit),
        total: sessions.length,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'sessions',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取会话列表失败',
    });
  }
}

/**
 * GET /v1/monitor/sessions/:sessionId — LLM 会话详情
 */
export async function handleMonitorSessionDetail(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  params?: Record<string, string>
): Promise<void> {
  try {
    const sessionId = params?.['$1'] || '';
    const { getLLMTracker } =
      await import('@openliri/infra/monitoring/llm/getLLMTracker');
    const sessionDetail = getLLMTracker().getSessionDetail(sessionId);
    if (!sessionDetail) {
      sendApiError(res, {
        status: 404,
        code: 'not_found',
        message: '会话不存在',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(sessionDetail));
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'session_detail',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取会话详情失败',
    });
  }
}

/**
 * GET /v1/monitor/sessions/summary — LLM 会话全局汇总
 */
export async function handleSessionsSummary(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getLLMTracker } =
      await import('@openliri/infra/monitoring/llm/getLLMTracker');
    const summary = getLLMTracker().getGlobalSummary();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(summary));
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'sessions_summary',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取会话汇总失败',
    });
  }
}

/**
 * GET /v1/monitor/otel/metrics — OTel 指标快照
 */
export async function handleOTelMetrics(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getOTelMetrics } =
      await import('@openliri/infra/monitoring/otel/OTelMetrics');
    const oTelMetrics = getOTelMetrics();

    // OTel Metrics 是 Push 模型，无法直接查询值。
    // 通过读取内部缓存快照获取关键指标。
    const snapshot: Record<string, unknown> = {};

    // 提取计数器缓存
    if (oTelMetrics && typeof oTelMetrics === 'object') {
      const descriptors = Object.getOwnPropertyDescriptors(oTelMetrics);
      for (const [key, desc] of Object.entries(descriptors)) {
        if (desc.value && typeof desc.value === 'object') {
          const val = desc.value as Record<string, unknown>;
          // 暴露 MeterProvider 配置状态
          if (key === 'enabled' || key === 'config') {
            snapshot[key] = val;
          }
        }
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        enabled:
          (
            oTelMetrics as unknown as {
              enabled?: boolean;
              config?: { serviceName?: string };
            }
          )?.enabled ?? false,
        serviceName: (
          oTelMetrics as unknown as {
            enabled?: boolean;
            config?: { serviceName?: string };
          }
        )?.config?.serviceName,
        snapshot,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'otel_metrics',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取 OTel 指标失败',
    });
  }
}

/**
 * GET /v1/monitor/orchestration — 编排链路指标快照（P50/P95）
 *
 * U-13 / H-2（2026-10-18）：`OrchestrationMetrics` 是**进程内**指标（事件日志不持久化
 * `COUNCIL_*` / `SWARM_*` / `PLAN_*`），此前**无任何查询面** ⇒ 口径文档里的 P50/P95
 * 无法在真实编排流量下采样。本端点是只读观测面：样本仅覆盖**当前进程存活期**，
 * 重启即清零 —— 响应中如实标注 `processLifetimeOnly`，不伪造历史数据。
 */
export async function handleOrchestrationMetrics(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getOrchestrationMetrics } =
      await import('@openliri/kernel/events/OrchestrationMetrics');
    const snapshot = getOrchestrationMetrics().getStats();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        source: 'in-process',
        processLifetimeOnly: true,
        note: '样本仅覆盖当前进程存活期；进程重启后清零',
        ...snapshot,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'orchestration_metrics',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取编排指标失败',
    });
  }
}

/**
 * GET /v1/infrastructure/status — 基础设施聚合状态
 *
 * 聚合 SystemHealthChecker + infraHealthChecker(Provider/EventLoop) + 通道健康
 */
export async function handleInfrastructureStatus(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { infraHealthChecker } =
      await import('@openliri/infra/diagnostics/infrastructure-diagnostics');
    const { getLLMTracker } =
      await import('@openliri/infra/monitoring/llm/getLLMTracker');
    const { getOTelMetrics } =
      await import('@openliri/infra/monitoring/otel/OTelMetrics');
    const { getHealthMonitor } =
      await import('@openliri/infra/monitoring/HealthMonitor');

    const [healthResult, llmSummary] = await Promise.allSettled([
      infraHealthChecker.runAllChecks(),
      Promise.resolve(getLLMTracker().getGlobalSummary()),
    ]);

    // 复用「同一请求内刚产出的系统健康报告」的最大年龄（ms）。
    // 阈值只需覆盖"上面的 runAllChecks 完成 → 此处读取"的同请求窗口。
    const HEALTH_REPORT_REUSE_MS = 5_000;
    // 系统健康检查（独立于 HealthChecker）
    //
    // 2026-09-28 去重：上方 `infraHealthChecker.runAllChecks()` 已包含注册项 `system-health`
    // （`infrastructure-diagnostics.ts` 注册），它刚刚执行过 `systemHealthChecker.performFullCheck()`
    // —— 实测单次全量检查含命令探测 + 磁盘查询 ≈ 1.2s（原磁盘走 PowerShell 时更长）。
    // 原实现在此处**再跑一次**，使单请求的成本与子进程数直接翻倍（实测端点 3.7s → 去重后 ~1.2s）。
    // 现在优先复用刚产出的报告，仅当报告缺失或过期（`runAllChecks` 失败/被短路）时才重跑。
    let sysHealth = null;
    try {
      const { systemHealthChecker } =
        await import('@openliri/infra/diagnostics/SystemHealthChecker');
      const cached = systemHealthChecker.getLastReport();
      sysHealth =
        cached && Date.now() - cached.timestamp < HEALTH_REPORT_REUSE_MS
          ? cached
          : await systemHealthChecker.performFullCheck();
    } catch (_err) {
      sysHealth = null;
    }

    // 通道健康状态
    let channelStatuses: unknown[] = [];
    try {
      const healthMonitor = getHealthMonitor();
      channelStatuses = healthMonitor.getAllHealthStatuses();
    } catch (_err) {
      channelStatuses = [];
    }

    // OTel 启用状态
    let otelEnabled = false;
    try {
      otelEnabled =
        (getOTelMetrics() as unknown as { enabled?: boolean })?.enabled ??
        false;
    } catch (_err) {
      // 默认 false
    }

    const checks =
      healthResult.status === 'fulfilled' ? healthResult.value : null;
    const llm = llmSummary.status === 'fulfilled' ? llmSummary.value : null;

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        timestamp: Date.now(),
        health: checks
          ? {
              overall: checks.overall,
              summary: checks.summary,
              checks: checks.checks.map((c) => ({
                name: c.name,
                status: c.status,
                latency: c.latency,
                error: c.error,
              })),
            }
          : null,
        system: sysHealth
          ? {
              overallStatus: sysHealth.overallStatus,
              resourceUsage: sysHealth.resourceUsage,
              recommendations: sysHealth.recommendations,
            }
          : null,
        channels: channelStatuses,
        llm: llm
          ? {
              totalSessions: llm.totalSessions,
              totalRequests: llm.totalRequests,
              totalInputTokens: llm.totalInputTokens,
              totalOutputTokens: llm.totalOutputTokens,
              totalCostUsd: llm.totalCostUsd,
            }
          : null,
        otel: { enabled: otelEnabled },
        eventLoop: { monitoring: true },
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'infra_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取基础设施状态失败',
    });
  }
}

// ── 路径幻觉守卫指标（P2 可观测性） ──────────────────────────────────

/**
 * GET /v1/metrics/path-guard
 * 返回 PathGuardService 的累计指标
 */
export async function handlePathGuardMetrics(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 2026-09-30（台账 D-85，C1「口径 C」）：改经 CoreAPI 门面，消除 service → app 跨层引用
    const metrics = await getCoreAPI().getPathGuardMetrics();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify(metrics));
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'path_guard_metrics',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取路径守卫指标失败',
    });
  }
}

/**
 * POST /v1/metrics/path-guard/reset
 * 重置 PathGuardService 的累计指标
 */
export async function handlePathGuardMetricsReset(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 2026-09-30（台账 D-85，C1「口径 C」）：改经 CoreAPI 门面
    await getCoreAPI().resetPathGuardMetrics();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ ok: true }));
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'path_guard_reset',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '重置路径守卫指标失败',
    });
  }
}

// ── 跨会话资源治理读数（O2 出口）────────────────────

/**
 * GET /v1/diagnostics/resource-governor
 *
 * 触发条件登记表 §2-#4 判据①的**取数口**：`observedPeakInflight`（峰值）与
 * `observedLimitHits`（撞限次数）**与 `RESOURCE_GOVERNOR` 开关无关**（治理器内始终维护）
 * ⇒ 默认关时也可读；`inflightCount` 仅开关开时有意义（关时恒 0）⇒ 一并带出 `enabled` 供判读。
 *
 * 分层纪律：治理器归 **app 层**，与 `daily-budget-handlers` 同构 —— 端点命中时才**动态导入**
 * （避免 service → app 静态依赖，也避免把治理面拉进启动图）。
 */
export async function handleResourceGovernorSnapshot(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getResourceGovernor } = await import('@modules/resourceGovernor');
    const governor = getResourceGovernor();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        enabled: governor.enabled,
        limit: governor.limit,
        inflightCount: governor.count(),
        observedPeakInflight: governor.observedPeakInflight,
        observedLimitHits: governor.observedLimitHits,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:monitoring',
      action: 'resource_governor_snapshot',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取资源治理读数失败',
    });
  }
}

// ── 启动错误日志查询 ──────────────────────────────────

/**
 * GET /v1/diagnostics/startup-error
 * 返回上次启动失败的日志（供客户端在启动失败后展示）
 */
export async function handleStartupError(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { readFileSync, existsSync } = await import('fs');
    const { join } = await import('path');
    const { resolveLogsDir } = await import('@openliri/infra/environment');
    const logPath = join(resolveLogsDir(), 'startup-error.log');

    if (!existsSync(logPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: null, source: 'no-error-file' }));
      return;
    }

    const content = readFileSync(logPath, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: content, source: 'startup-error.log' }));
  } catch (err) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(err),
      cause: err,
    });
  }
}
