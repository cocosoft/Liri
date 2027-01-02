/**
 * 监控日志 HTTP handlers（P2 切片 38 / issue #1772 自 monitoring-handlers.ts 抽出）
 */
import type http from 'http';
import { createHash } from 'crypto';
import { promises as fsPromises } from 'fs';
import { join } from 'path';
import type { HandlerCtx } from './handler-utils';
import { readRequestBody, sendApiError } from './handler-utils';
import {
  addLogHandler,
  getLogger,
  LOG_RETENTION_POLICY,
  logDiagnostic,
} from '@openliri/infra/monitoring';
import { resolveAppLogPath, resolveLogsDir } from '@openliri/infra/environment';
import { formatApplicationDateKey } from '@openliri/infra/config';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';
import {
  filterLogEntries,
  loadMonitorLogEntries,
  paginateLogEntries,
  parseMonitorLogQuery,
  readRunLogEntries,
  toApiLogEntry,
  toExportedLogEntry,
} from './monitoring-log-query';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('infra:handler:monitoring');

/**
 * GET /v1/monitor/logs — 日志查询
 */
export async function handleMonitorLogs(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const host = req.headers.host || LOCAL_HTTP_HOST;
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
    const host = req.headers.host || LOCAL_HTTP_HOST;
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
    const appLogPath = resolveAppLogPath();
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
    const host = req.headers.host || LOCAL_HTTP_HOST;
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
