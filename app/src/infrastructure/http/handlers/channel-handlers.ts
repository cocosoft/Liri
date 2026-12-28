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

import type http from 'http';
import { sendError, readRequestBody } from './handler-utils';
import { getLogger } from '@openliri/infra/monitoring';
import { messageTraceBuffer, getMessageTraceStore } from '@modules/channels';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
export {
  buildUnregisteredChannelEntry,
  describeChannelToggleFailure,
  handleListChannels,
  handleGetChannel,
  handleToggleChannel,
  handleDeleteChannel,
  handleUpdateChannel,
  handleApplyChannelConfig,
} from './channelManagementHandlers';
export {
  handleWechatCliStatus,
  handleMobileInboundMessage,
  handleMobilePairingStart,
  handleMobilePairingVerify,
  handleChannelSchema,
  handleChannelHealth,
  handleChannelMetrics,
} from './channelMobileHealthHandlers';

const logger = getLogger('infrastructure:http:handlers:channel-handlers');

/**
 * 获取渠道解密后的配置（P0-4：DB 中敏感字段为密文，回显/恢复/合并前统一解密）
 */
interface ChannelRealtimeMonitorLike {
  start(): void;
  getStatusAll(): Array<Record<string, unknown>>;
  subscribeChannelEvents(
    callback: (event: Record<string, unknown>) => void
  ): () => void;
  forceReconnect(channelId: string): Promise<{
    recovered: boolean;
    error?: string;
  }>;
}

let _realtimeMonitorPromise: Promise<ChannelRealtimeMonitorLike> | null = null;

/** 获取全局 ChannelRealtimeMonitor 实例（懒加载单例，首次访问即启动探测循环） */
async function getRealtimeMonitor(): Promise<ChannelRealtimeMonitorLike> {
  if (!_realtimeMonitorPromise) {
    _realtimeMonitorPromise = (async () => {
      const { getChannelRealtimeMonitor } =
        await import('@modules/channels/monitoring/ChannelRealtimeMonitor');
      const monitor = getChannelRealtimeMonitor();
      monitor.start();
      return monitor as unknown as ChannelRealtimeMonitorLike;
    })();
  }
  return _realtimeMonitorPromise;
}

/**
 * 全部渠道实时状态快照（五态机 + 探测结果 + 重连计数 + 错误快照）
 * GET /v1/channels/monitor/status
 */
export async function handleChannelMonitorStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/monitor/status 请求开始', {
    url: req.url,
    timestamp: Date.now(),
  });
  try {
    const monitor = await getRealtimeMonitor();
    const channels = monitor.getStatusAll();
    logger.info('[TRACE] GET /v1/channels/monitor/status 快照获取成功', {
      channelCount: channels.length,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        channels,
        updatedAt: Date.now(),
      })
    );
  } catch (err) {
    logger.warning('[TRACE] GET /v1/channels/monitor/status 快照获取失败', {
      error: String(err),
      stack: err instanceof Error ? err.stack : undefined,
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 渠道实时事件流（SSE）
 * GET /v1/channels/monitor/stream
 *
 * 连接即推全量快照（event: snapshot），之后增量推送
 * status_change / reconnecting / recovered / probe_failed，15s 心跳保活。
 */
export async function handleChannelMonitorStream(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const monitor = await getRealtimeMonitor();
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/monitor/stream SSE 连接建立', {
    url: req.url,
    timestamp: Date.now(),
  });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  // flushHeaders 确保浏览器 EventSource onopen 立即触发（不必等首个心跳）
  res.flushHeaders();

  // 初始快照
  try {
    const snapshotChannels = monitor.getStatusAll();
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        channels: snapshotChannels,
        ts: Date.now(),
      })}\n\n`
    );
    logger.info('[TRACE] GET /v1/channels/monitor/stream 初始快照已推送', {
      channelCount: snapshotChannels.length,
    });
  } catch {
    // 客户端连接即断开，直接放弃
    logger.warning(
      '[TRACE] GET /v1/channels/monitor/stream 初始快照写入失败（客户端已断开）'
    );
    return;
  }

  const unsubscribe = monitor.subscribeChannelEvents((event) => {
    try {
      res.write(
        `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`
      );
      logger.debug('[TRACE] 渠道监控 SSE 事件已推送', {
        type: event.type,
        channelId: event.channelId,
      });
    } catch {
      logger.warning('[TRACE] 渠道监控 SSE 事件推送失败，取消订阅', {
        type: event.type,
      });
      unsubscribe();
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
      logger.debug('渠道监控 SSE 心跳已发送');
    } catch {
      // 写失败由 req close 统一清理
      logger.warn('渠道监控 SSE 心跳发送失败，等待 close 清理');
    }
  }, 15000);
  heartbeat.unref?.();

  req.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
    logger.info('[TRACE] GET /v1/channels/monitor/stream SSE 客户端已断开', {
      elapsedMs: Date.now() - t0,
    });
  });
}

/**
 * 入站事件流（入站监视 G4，2026-11-21）
 * GET /v1/channels/inbound/stream
 *
 * - 连接即推 `event: snapshot`（最近 20 条链路**元数据**）
 * - 之后按 `begin` / `stage` / `finish` 增量推 `event: trace`
 * - 15s 心跳保活；断开即退订（对齐 `/monitor/stream` 的写法）
 *
 * ⚠️ 隐私边界：帧内**不含消息正文**（`contentPreview` 恒为空串），
 * 只含 traceId / channel / messageId / status / stages / 耗时。
 */
export async function handleChannelInboundStream(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/inbound/stream SSE 连接建立', {
    url: req.url,
    timestamp: Date.now(),
  });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();

  try {
    const snapshot = messageTraceBuffer
      .recent(20)
      .map((trace) => ({ ...trace, contentPreview: '' }));
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        traces: snapshot,
        ts: Date.now(),
      })}\n\n`
    );
    logger.info('[TRACE] GET /v1/channels/inbound/stream 初始快照已推送', {
      traceCount: snapshot.length,
    });
  } catch {
    // 客户端连接即断开，直接放弃
    logger.warning(
      '[TRACE] GET /v1/channels/inbound/stream 初始快照写入失败（客户端已断开）'
    );
    return;
  }

  const unsubscribe = messageTraceBuffer.subscribe((event) => {
    try {
      res.write(`event: trace\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      logger.warning('[TRACE] 入站 SSE 事件推送失败，取消订阅', {
        kind: event.kind,
        traceId: event.trace.traceId,
      });
      unsubscribe();
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      // 写失败由 req close 统一清理
      logger.warn('入站 SSE 心跳发送失败，等待 close 清理');
    }
  }, 15000);
  heartbeat.unref?.();

  req.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
    logger.info('[TRACE] GET /v1/channels/inbound/stream SSE 客户端已断开', {
      elapsedMs: Date.now() - t0,
    });
  });
}

/**
 * 强制重连兜底（对齐 llama.cpp forceKill 模式：断开 → 释放 → 重连 → 探测验证）
 * POST /v1/channels/monitor/force-reconnect  body: { channelId }
 */
export async function handleChannelMonitorForceReconnect(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  try {
    const body = JSON.parse(await readRequestBody(req));
    const channelId = String(body?.channelId ?? '');
    if (!channelId) {
      logger.warning(
        '[TRACE] POST /v1/channels/monitor/force-reconnect 缺少 channelId',
        {
          body,
        }
      );
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'channelId is required' } }));
      return;
    }

    logger.info('[TRACE] POST /v1/channels/monitor/force-reconnect 请求开始', {
      channelId,
    });
    const monitor = await getRealtimeMonitor();
    const result = await monitor.forceReconnect(channelId);
    logger.info('[TRACE] POST /v1/channels/monitor/force-reconnect 执行完成', {
      channelId,
      recovered: result.recovered,
      error: result.error ?? null,
      elapsedMs: Date.now() - t0,
    });

    res.writeHead(
      result.recovered ? 200 : result.error === 'Channel not found' ? 404 : 502,
      { 'Content-Type': 'application/json' }
    );
    res.end(JSON.stringify({ channelId, ...result }));
  } catch (err) {
    logger.warning(
      '[TRACE] POST /v1/channels/monitor/force-reconnect 执行异常',
      {
        error: String(err),
        stack: err instanceof Error ? err.stack : undefined,
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}

/**
 * 最近消息链路列表（方案 A：消息级全链路追踪）
 * GET /v1/channels/messages/trace?limit=50&channel=qq
 */
export async function handleChannelMessageTraces(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/messages/trace 请求开始', {
    url: req.url,
  });
  try {
    const parsed = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const limit = Math.min(
      Math.max(Number(parsed.searchParams.get('limit')) || 50, 1),
      200
    );
    const channel = parsed.searchParams.get('channel') || undefined;
    const traces = messageTraceBuffer.recent(limit, channel);
    logger.info('[TRACE] GET /v1/channels/messages/trace 查询成功', {
      count: traces.length,
      channel: channel ?? 'all',
      bufferSize: messageTraceBuffer.size,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        traces,
        total: messageTraceBuffer.size,
        updatedAt: Date.now(),
      })
    );
  } catch (err) {
    logger.warning('[TRACE] GET /v1/channels/messages/trace 查询失败', {
      error: String(err),
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 历史消息链路（入站监视 G2，2026-11-21）
 * GET /v1/channels/messages/trace/history?channel&status&from&to&limit&cursor
 *
 * - 只返回**终态**行（ok / fail / rejected）；`inflight` 只在内存缓冲里，不进历史
 * - `from` / `to` 为 epoch ms（含边界）；`cursor` 为 `${startedAtMs}:${traceId}`
 * - 数据源：`channel_message_traces`（7 天 / 5000 行保留，见方案 §5.2）
 */
export async function handleChannelMessageTraceHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/messages/trace/history 请求开始', {
    url: req.url,
  });
  try {
    const parsed = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const invalid: string[] = [];
    const parseTs = (name: 'from' | 'to'): number | undefined => {
      const raw = parsed.searchParams.get(name);
      if (!raw) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        invalid.push(name);
        return undefined;
      }
      return value;
    };
    const fromMs = parseTs('from');
    const toMs = parseTs('to');

    const rawStatus = parsed.searchParams.get('status');
    const status =
      rawStatus === 'ok' || rawStatus === 'fail' || rawStatus === 'rejected'
        ? rawStatus
        : undefined;
    if (rawStatus && !status) invalid.push('status');

    if (invalid.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `invalid query params: ${invalid.join(',')}` },
        })
      );
      return;
    }

    const limit = Math.min(
      Math.max(Number(parsed.searchParams.get('limit')) || 100, 1),
      500
    );
    const page = await getMessageTraceStore().history({
      channel: parsed.searchParams.get('channel') || undefined,
      status,
      fromMs,
      toMs,
      limit,
      cursor: parsed.searchParams.get('cursor') || undefined,
    });
    logger.info('[TRACE] GET /v1/channels/messages/trace/history 查询成功', {
      count: page.traces.length,
      total: page.total,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...page, updatedAt: Date.now() }));
  } catch (err) {
    logger.warning('[TRACE] GET /v1/channels/messages/trace/history 查询失败', {
      error: String(err),
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 单条消息全链路详情（方案 A）
 * GET /v1/channels/messages/trace/:traceId
 */
export async function handleChannelMessageTrace(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  traceId: string
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/messages/trace/:traceId 请求开始', {
    traceId,
  });
  try {
    const trace = messageTraceBuffer.get(traceId);
    if (!trace) {
      logger.warning(
        '[TRACE] GET /v1/channels/messages/trace/:traceId 未找到（可能已淘汰）',
        { traceId }
      );
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'trace not found (may have been evicted)' },
        })
      );
      return;
    }
    logger.info('[TRACE] GET /v1/channels/messages/trace/:traceId 查询成功', {
      traceId,
      stageCount: trace.stages.length,
      status: trace.status,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(trace));
  } catch (err) {
    logger.warning(
      '[TRACE] GET /v1/channels/messages/trace/:traceId 查询失败',
      {
        traceId,
        error: String(err),
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}
