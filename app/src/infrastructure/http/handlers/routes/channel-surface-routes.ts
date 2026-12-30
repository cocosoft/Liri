/**
 * channel-surface-routes.ts — 通道面路由（自 `cost-channel-routes.ts` 拆出，2026-10-20）
 *
 * ⚠️ **匹配顺序与拆分前逐字一致**（含既存的"`GET /v1/channels/plugins` 会被
 * `/v1/channels/(.+)` 通配先匹配"这一现状 —— 本次只做拆分，不改语义）。
 * 精确路径（mobile 配对 / schema / health / metrics / monitor / trace）必须排在通配之前。
 */
import type { RouteDispatchArgs } from './route-dispatch-types';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  handleApplyChannelConfig,
  handleChannelHealth,
  handleChannelInboundStream,
  handleChannelMetrics,
  handleChannelMonitorForceReconnect,
  handleChannelMonitorStatus,
  handleChannelMessageTrace,
  handleChannelMessageTraceHistory,
  handleChannelMessageTraces,
  handleChannelMonitorStream,
  handleChannelSchema,
  handleDeleteChannel,
  handleGetChannel,
  handleListChannels,
  handleMobileInboundMessage,
  handleMobilePairingStart,
  handleMobilePairingVerify,
  handleToggleChannel,
  handleUpdateChannel,
  handleWechatCliStatus,
} from '../channel-handlers';
import {
  handleChannelDeliveryTraceHistory,
  handleChannelDeliveryDeadLetters,
  handleChannelDeliveryStats,
  handleChannelDeliveryReplay,
} from '../channel-delivery-handlers';
import {
  handleInstallChannelPlugin,
  handleListChannelPlugins,
  handleUninstallChannelPlugin,
} from '../channel-plugin-handlers';

/** 通道面总入口（顺序即语义，勿调换） */
export async function dispatchChannelSurfaceRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { res, method, url } = args;
  // 2026-12-09：通道 HTTP 面此前无 span（webhook/CRUD/监视/投递查询/重投全不可观测）。
  // SSE 长连接（monitor/inbound stream）不建顶层 span：其生命周期由连接本身决定，
  // 建 span 会在客户端断开前长期悬挂。
  const isChannelPath =
    url.startsWith('/v1/channels') || url.startsWith('/v1/wechat/cli-status');
  const isSseStream =
    url.startsWith('/v1/channels/monitor/stream') ||
    url.startsWith('/v1/channels/inbound/stream');
  if (!isChannelPath || isSseStream) {
    return dispatchChannelSurfaceRoutesInner(args);
  }

  const otel = getOTelTracing();
  const span = otel.startSpanSafe('channel.http', {
    'http.method': method,
    'http.route': url.split('?')[0],
  });
  try {
    const handled = await dispatchChannelSurfaceRoutesInner(args);
    span?.setAttribute('http.handled', handled);
    span?.setAttribute('http.status_code', res.statusCode ?? 0);
    otel.endSpanSafe(span, SpanStatusCode.OK);
    return handled;
  } catch (err) {
    otel.endSpanSafe(
      span,
      SpanStatusCode.ERROR,
      err instanceof Error ? err.message : String(err)
    );
    throw err;
  }
}

async function dispatchChannelSurfaceRoutesInner(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { req, res, method, url, handlerCtx, broadcastEvent } = args;

  if (method === 'GET' && url === '/v1/channels') {
    await handleListChannels(req, res);
    return true;
  }
  if (await dispatchMobileRoutes(args)) return true;
  if (await dispatchChannelObservabilityRoutes(args)) return true;

  // #2161：渠道插件精确路由必须先于 /v1/channels/(.+) 通用 CRUD 通配
  if (await dispatchChannelPluginRoutes(args)) return true;

  // ---- 通道 CRUD（通配在前，精确 apply 在后：与原顺序一致）----
  const byId = url.match(/^\/v1\/channels\/(.+)$/);
  if (method === 'GET' && byId) {
    await handleGetChannel(req, res, byId[1]);
    return true;
  }
  const toggle = url.match(/^\/v1\/channels\/(.+)\/toggle$/);
  if (method === 'POST' && toggle) {
    await handleToggleChannel(req, res, toggle[1], (event, data) =>
      broadcastEvent(event, data)
    );
    return true;
  }
  if (method === 'DELETE' && byId) {
    await handleDeleteChannel(req, res, byId[1], (event, data) =>
      broadcastEvent(event, data)
    );
    return true;
  }
  if (method === 'PUT' && byId) {
    await handleUpdateChannel(req, res, byId[1], (event, data) =>
      broadcastEvent(event, data)
    );
    return true;
  }
  if (method === 'POST' && url === '/v1/channels/config/apply') {
    await handleApplyChannelConfig(req, res);
    return true;
  }

  // ---- WeChat CLI Status ----
  if (method === 'GET' && url === '/v1/wechat/cli-status') {
    await handleWechatCliStatus(handlerCtx, req, res);
    return true;
  }
  return false;
}

/** P2.5（2026-10-20）：移动端配对与入站（`DROP_CHANNELS_ALL` 构建下 handler 返回 404） */
async function dispatchMobileRoutes(args: RouteDispatchArgs): Promise<boolean> {
  const { req, res, method, url } = args;
  if (method !== 'POST') return false;

  if (url === '/v1/channels/mobile/pairing/code') {
    await handleMobilePairingStart(req, res);
    return true;
  }
  if (url === '/v1/channels/mobile/pairing/verify') {
    await handleMobilePairingVerify(req, res);
    return true;
  }
  if (url === '/v1/channels/mobile/messages') {
    await handleMobileInboundMessage(req, res);
    return true;
  }
  return false;
}

/** 通道可观测性：schema / 健康 / 指标 / 五态机监控 / 消息级追踪 / 强制重连 */
async function dispatchChannelObservabilityRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { req, res, method, url } = args;

  if (method === 'POST' && url === '/v1/channels/monitor/force-reconnect') {
    await handleChannelMonitorForceReconnect(req, res);
    return true;
  }
  // 出站监视 P4（2026-12-09）：死信重投（写操作，POST）
  const replay = url.match(
    /^\/v1\/channels\/deliveries\/deadletters\/([^/?]+)\/replay$/
  );
  if (method === 'POST' && replay) {
    await handleChannelDeliveryReplay(req, res, decodeURIComponent(replay[1]));
    return true;
  }
  if (method !== 'GET') return false;

  if (url === '/v1/channels/schema') {
    await handleChannelSchema(req, res);
    return true;
  }
  if (url === '/v1/channels/health') {
    await handleChannelHealth(req, res);
    return true;
  }
  if (url === '/v1/channels/metrics') {
    await handleChannelMetrics(req, res);
    return true;
  }
  if (url === '/v1/channels/monitor/status') {
    await handleChannelMonitorStatus(req, res);
    return true;
  }
  if (url === '/v1/channels/monitor/stream') {
    await handleChannelMonitorStream(req, res);
    return true;
  }
  // 入站监视 G4（2026-11-21）：入站链路事件流（snapshot + trace，15s 心跳）
  if (url === '/v1/channels/inbound/stream') {
    await handleChannelInboundStream(req, res);
    return true;
  }
  // 方案 A：消息级全链路追踪（精确路径先于 /v1/channels/(.+) 通配匹配）
  // 入站监视 G2（2026-11-21）：`/history` 必须先于 `/:traceId` 匹配（否则 traceId 会取到 "history"）
  if (
    url === '/v1/channels/messages/trace/history' ||
    url.startsWith('/v1/channels/messages/trace/history?')
  ) {
    await handleChannelMessageTraceHistory(req, res);
    return true;
  }
  if (url.startsWith('/v1/channels/messages/trace')) {
    const remainder = url.slice('/v1/channels/messages/trace'.length);
    if (remainder === '' || remainder.startsWith('?')) {
      await handleChannelMessageTraces(req, res);
    } else {
      await handleChannelMessageTrace(
        req,
        res,
        decodeURIComponent(remainder.replace(/^\//, '').split('?')[0])
      );
    }
    return true;
  }
  // 出站监视 P2（2026-12-09）：投递轨迹历史 / 失败死信（精确路径，先于通配）
  if (
    url === '/v1/channels/deliveries/trace/history' ||
    url.startsWith('/v1/channels/deliveries/trace/history?')
  ) {
    await handleChannelDeliveryTraceHistory(req, res);
    return true;
  }
  if (
    url === '/v1/channels/deliveries/deadletters' ||
    url.startsWith('/v1/channels/deliveries/deadletters?')
  ) {
    await handleChannelDeliveryDeadLetters(req, res);
    return true;
  }
  if (
    url === '/v1/channels/deliveries/stats' ||
    url.startsWith('/v1/channels/deliveries/stats?')
  ) {
    await handleChannelDeliveryStats(req, res);
    return true;
  }
  return false;
}

/** 通道插件（列表 / 安装 / 卸载） */
async function dispatchChannelPluginRoutes(
  args: RouteDispatchArgs
): Promise<boolean> {
  const { req, res, method, url } = args;

  if (method === 'GET' && url === '/v1/channels/plugins') {
    await handleListChannelPlugins(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/channels/plugins/install') {
    await handleInstallChannelPlugin(req, res);
    return true;
  }
  const uninstall = url.match(/^\/v1\/channels\/plugins\/(.+)$/);
  if (method === 'DELETE' && uninstall) {
    await handleUninstallChannelPlugin(req, res, uninstall[1]);
    return true;
  }
  return false;
}
