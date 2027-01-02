/**
 * 前端错误上报处理器
 *
 * 接收前端 handleClientError 上报的错误批次，
 * 写入 Logger 并记录到 OTEL。
 *
 * GET /v1/monitoring/errors — 返回后端错误统计（P3-2.11）
 */

import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { handleError } from '@openliri/infra/error/handleError';
import { getErrorStats } from '@openliri/infra/error/handleError';
import { sendApiError } from './handler-utils';

const logger = getLogger('http:error-report');

/** 前端 store 内存归因最新样本（接入 /v1/health/report） */
export interface ClientMemorySample {
  receivedAt: number;
  sessionCount: number;
  messageCount: number;
  sessionStoreBytes: number;
  messageStoreBytes: number;
  totalBytes: number;
}

let latestClientMemorySample: ClientMemorySample | null = null;

export function getClientMemorySample(): ClientMemorySample | null {
  return latestClientMemorySample ? { ...latestClientMemorySample } : null;
}

export function resetClientMemorySampleForTest(): void {
  latestClientMemorySample = null;
}

export async function handleClientMemoryReport(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = (await parseBody(req)) as {
      sessionCount?: unknown;
      messageCount?: unknown;
      sessionStoreBytes?: unknown;
      messageStoreBytes?: unknown;
      totalBytes?: unknown;
    } | null;
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
    const sessionCount = num(body?.sessionCount);
    const messageCount = num(body?.messageCount);
    const sessionStoreBytes = num(body?.sessionStoreBytes);
    const messageStoreBytes = num(body?.messageStoreBytes);
    if (
      sessionCount === null ||
      messageCount === null ||
      sessionStoreBytes === null ||
      messageStoreBytes === null
    ) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'invalid client memory sample',
      });
      return;
    }
    latestClientMemorySample = {
      receivedAt: Date.now(),
      sessionCount,
      messageCount,
      sessionStoreBytes,
      messageStoreBytes,
      totalBytes: sessionStoreBytes + messageStoreBytes,
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        totalBytes: latestClientMemorySample.totalBytes,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'http:error-report',
      action: 'handleClientMemoryReport',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'internal error',
    });
  }
}

interface ErrorBatchItem {
  message: string;
  category: string;
  severity: string;
  code?: string;
  module: string;
  action?: string;
  /** 请求 payload key 集合（根因 D：只记键名不记值） */
  payloadKeys?: string[];
  /** React 组件栈（根因 D：定位 UI 层出错组件） */
  componentStack?: string;
  timestamp: number;
  stack?: string;
}

async function parseBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      } catch {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

export async function handleClientErrorReport(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = (await parseBody(req)) as { errors: ErrorBatchItem[] } | null;
    if (!body?.errors || !Array.isArray(body.errors)) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'missing errors array',
      });
      return;
    }

    const count = body.errors.length;
    const severities = new Set(body.errors.map((e) => e.severity));
    const criticalCount = body.errors.filter(
      (e) => e.severity === 'critical' || e.severity === 'high'
    ).length;

    logger.info(`收到前端错误上报: ${count} 条`, {
      count,
      severities: [...severities],
      criticalCount,
      clientModules: [...new Set(body.errors.map((e) => e.module))],
    });

    // 记录每条到错误追踪
    for (const entry of body.errors) {
      logger.warn(`[前端错误] [${entry.module}] ${entry.message}`, {
        category: entry.category,
        severity: entry.severity,
        code: entry.code,
        action: entry.action,
        payloadKeys: entry.payloadKeys,
        componentStack: entry.componentStack,
      });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, received: count }));
  } catch (err) {
    await handleError(err, {
      module: 'http:error-report',
      action: 'handleClientErrorReport',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'internal error',
    });
  }
}

/**
 * P3-2.11: 返回后端错误统计
 * GET /v1/monitoring/errors
 */
export function handleGetErrorStats(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): void {
  try {
    const stats = getErrorStats();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stats));
  } catch (_err) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'failed to get error stats',
    });
  }
}
