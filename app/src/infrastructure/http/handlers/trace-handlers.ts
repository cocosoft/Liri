/**
 * Trace 统计 API Handler
 *
 * 暴露 AITracePlugin 的实时 token 消耗统计数据给前端。
 * Trace 是必选基础设施，记录真实 API token 消耗，
 * 前端监控点（用量中心、仪表板、Footer）通过此 API 获取真实数据。
 *
 * GET /v1/trace/stats  — Trace 统计快照
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { currentOwnerKey } from '@openliri/kernel/identity/requestScope.js';
import { sendApiError } from './handler-utils';

export async function handleTraceStats(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getAITracePlugin } =
      await import('@openliri/infra/trace-recording');
    const plugin = getAITracePlugin();
    if (!plugin) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'Trace 引擎未启动',
        // 原响应体的顶层 `data: null` 是「本端点无数据」的显式标记，收进 details 保持字段不丢
        details: { data: null },
      });
      return;
    }

    const engine = plugin.getEngine();
    // 多租户 P3：只回**当前身份**的统计桶（本地身份 ⇒ undefined ⇒ `''` 桶，
    // 桌面端与改造前一致；远端身份看不到别人的 token 消耗）
    const stats = engine ? engine.getStatsSnapshot(currentOwnerKey()) : null;
    const pluginStatus = plugin.getStatus();
    const writerStats = engine ? engine.getWriterStats() : null;

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        data: {
          status: pluginStatus,
          stats,
          writer: writerStats,
        },
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:trace',
      action: 'trace_stats',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取 Trace 统计失败',
      details: { data: null },
    });
  }
}
