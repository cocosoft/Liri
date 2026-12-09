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
 * 出站投递查询/重投 HTTP 处理器（2026-12-09，从 `channel-handlers.ts` 拆出）
 *
 * 拆分理由：`channel-handlers.ts` 触及 R04-001 单文件 2000 行上限；
 * 本组接口只依赖 `DeliveryTraceStore` / `DeliveryRouter`，与渠道 CRUD 无耦合。
 */
import type http from 'http';
import { sendError } from './handler-utils';
import { getLogger } from '@openliri/infra/monitoring';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import {
  getDeliveryTraceStore,
  getDeliveryRouter,
  replayDeadLetter,
  DELIVERY_TRACE_STATUS,
} from '@modules/channels';
import type { DeliveryTraceStatus } from '@modules/channels';

const logger = getLogger(
  'infrastructure:http:handlers:channel-delivery-handlers'
);

/**
 * 历史出站投递轨迹（出站监视 P2，2026-12-09）
 * GET /v1/channels/deliveries/trace/history?channel&status&from&to&limit&cursor
 *
 * - 只返回**终态**行（success / failed）
 * - `from` / `to` 为 epoch ms（含边界）；`cursor` 为 `${startedAtMs}:${deliveryId}`
 * - 数据源：`channel_delivery_traces`（7 天 / 5000 行保留）
 */
export async function handleChannelDeliveryTraceHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[DELIVERY] GET /v1/channels/deliveries/trace/history 请求开始', {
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
      rawStatus === DELIVERY_TRACE_STATUS.success ||
      rawStatus === DELIVERY_TRACE_STATUS.failed
        ? (rawStatus as DeliveryTraceStatus)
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
    const page = await getDeliveryTraceStore().history({
      channel: parsed.searchParams.get('channel') || undefined,
      status,
      fromMs,
      toMs,
      limit,
      cursor: parsed.searchParams.get('cursor') || undefined,
    });
    logger.info(
      '[DELIVERY] GET /v1/channels/deliveries/trace/history 查询成功',
      {
        count: page.traces.length,
        total: page.total,
        elapsedMs: Date.now() - t0,
      }
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...page, updatedAt: Date.now() }));
  } catch (err) {
    logger.warning(
      '[DELIVERY] GET /v1/channels/deliveries/trace/history 查询失败',
      {
        error: String(err),
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}

/**
 * 出站失败死信列表（出站监视 P2，2026-12-09）
 * GET /v1/channels/deliveries/deadletters?channel&from&to&limit
 *
 * - 数据源：`channel_delivery_deadletter`（与轨迹同 `delivery_id`，便于关联排查）
 */
export async function handleChannelDeliveryDeadLetters(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[DELIVERY] GET /v1/channels/deliveries/deadletters 请求开始', {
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
    const deadLetters = await getDeliveryTraceStore().deadLetters({
      channel: parsed.searchParams.get('channel') || undefined,
      fromMs,
      toMs,
      limit,
    });
    logger.info('[DELIVERY] GET /v1/channels/deliveries/deadletters 查询成功', {
      count: deadLetters.length,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        deadLetters,
        total: deadLetters.length,
        updatedAt: Date.now(),
      })
    );
  } catch (err) {
    logger.warning(
      '[DELIVERY] GET /v1/channels/deliveries/deadletters 查询失败',
      {
        error: String(err),
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}

/**
 * 出站统计（按渠道聚合，只读；出站监视 P2，2026-12-09）
 * GET /v1/channels/deliveries/stats?channel&from&to
 *
 * 返回各渠道 `total/success/failed/failureRate/avgDurationMs/lastFailureAtMs/deadLetters`，
 * 供告警阈值校准与运维报表使用。
 */
export async function handleChannelDeliveryStats(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[DELIVERY] GET /v1/channels/deliveries/stats 请求开始', {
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

    if (invalid.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `invalid query params: ${invalid.join(',')}` },
        })
      );
      return;
    }

    const stats = await getDeliveryTraceStore().stats({
      channel: parsed.searchParams.get('channel') || undefined,
      fromMs,
      toMs,
    });
    logger.info('[DELIVERY] GET /v1/channels/deliveries/stats 查询成功', {
      channelCount: stats.channels.length,
      total: stats.total,
      failed: stats.failed,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...stats, updatedAt: Date.now() }));
  } catch (err) {
    logger.warning('[DELIVERY] GET /v1/channels/deliveries/stats 查询失败', {
      error: String(err),
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 死信重投（出站监视 P4，2026-12-09）
 * POST /v1/channels/deliveries/deadletters/:deliveryId/replay
 *
 * 安全边界由 `replayDeadLetter` 统一判定：无快照 / 不确定态 / 租户实例 / 已重投
 * 一律 409；发送失败 502（占位已释放，可再次尝试）。
 */
export async function handleChannelDeliveryReplay(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deliveryId: string
): Promise<void> {
  const t0 = Date.now();
  logger.info(
    '[DELIVERY] POST /v1/channels/deliveries/deadletters/:id/replay 请求开始',
    {
      deliveryId,
    }
  );
  try {
    const outcome = await replayDeadLetter(deliveryId, getDeliveryRouter());
    if (outcome.ok) {
      logger.info('[DELIVERY] 死信重投成功', {
        deliveryId,
        elapsedMs: Date.now() - t0,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ success: true, replayedAt: outcome.replayedAtMs })
      );
      return;
    }

    const status =
      outcome.code === 'not_found'
        ? 404
        : outcome.code === 'send_failed'
          ? 502
          : 409;
    logger.warning('[DELIVERY] 死信重投被拒绝', {
      deliveryId,
      code: outcome.code,
      message: outcome.message,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { code: outcome.code, message: outcome.message },
      })
    );
  } catch (err) {
    logger.warning('[DELIVERY] 死信重投异常', {
      deliveryId,
      error: String(err),
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}
