/**
 * 微信/移动端/通道健康与指标 HTTP 处理器（P2 切片 54 / issue #1809 自 channel-handlers.ts 抽出）
 */
import type http from 'http';
import { randomUUID } from 'crypto';
import { sendError, readRequestBody, type HandlerCtx } from './handler-utils';
import { getMetricsService } from '@openliri/infra/monitoring';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { feature as buildFeature } from 'bun:bundle';
import { getLogger } from '@openliri/infra/monitoring';
import { getPreChatAutoReplyHook } from './channelManagementHandlers';

const logger = getLogger('infrastructure:http:handlers:channel-handlers');

export async function handleWechatCliStatus(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 2026-10-20（P2）：`DROP_CHANNELS_ALL` 构建（core）不含任何通道 ⇒ 该端点不存在。
    // ⚠️ 必须写成**三元**而非 `if (...) return;` —— `bun:bundle` 的 DCE 只清理
    // **静态不可达分支**里的动态 import；写成前置 return 的话 import 仍会进产物
    // （实测：core bundle 残留 `src/channels/wechat/cli-manager`）。
    const wechat = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/wechat/cli-manager');

    if (!wechat) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'WeChat CLI channel is not included in this build',
          },
        })
      );
      return;
    }

    const status = wechat.WeixinCliManager.getInstance().getStatus();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: status }));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 移动端入站消息（P2.5，2026-10-20）
 * POST /v1/channels/mobile/messages
 *
 * 分工（方案 §2.6）：
 * - **入站两形态（互斥）**：文本 `{deviceId, text}` ⇒ 聊天路由；
 *   卡片动作 `{deviceId, action}` ⇒ 审批动作（G6，2026-11-14，直接复用
 *   `resolveInboxApproval`，不经过聊天路由）。
 * - **传输**：本端点挂在 `LocalHTTPService` 上 ⇒ 复用统一鉴权（Bearer / api-key / 登录 token）；
 * - **语义**：`mobile` 通道只做身份与规矩（`channelId='mobile'` ⇒ `CHANNEL_TOOL_POLICY` 自动按
 *   `messaging` 面裁剪，不含执行类）；
 * - **路由**：与其它通道共用 `routeChannelMessage` 单管线（帧验证 / 去重 / DM 策略 / Inbox 桥接）。
 *
 * ⚠️ 设备级短期 token 与入站审计**尚未接入**（后续批次）；当前边界 = LocalHTTPService 鉴权。
 */
export async function handleMobileInboundMessage(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // `DROP_CHANNELS_ALL`（core）不含任何通道 ⇒ 该端点不存在。
    // ⚠️ 与 wechat 同口径：动态 import 必须写在 `feature()` 的三元分支**内部**，否则 DCE 不清理。
    const mobile = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/mobile');

    if (!mobile) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Mobile channel is not included in this build' },
        })
      );
      return;
    }

    // 设备凭据（短期 token）：缺省直接 401，不把请求体解析当作鉴权前置
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      await mobile.recordMobileAudit({
        kind: 'auth_denied',
        deviceId: 'unauthenticated',
        reason: 'missing device token',
      });
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'MOBILE_DEVICE_TOKEN_REQUIRED',
            message:
              'device token required (pair first: POST /v1/channels/mobile/pairing/verify)',
          },
        })
      );
      return;
    }

    const raw = await readRequestBody(req);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }

    // G6（2026-11-14）：卡片按钮动作（同意 / 拒绝）—— 复用 `resolveInboxApproval`
    // 单一实现，不新增审批真源。带 `action` 的请求**不进入聊天路由**（与文本形态互斥）。
    const approvalAction = mobile.parseMobileApprovalActionBody(body);
    if (approvalAction) {
      if (!approvalAction.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: approvalAction.error } }));
        return;
      }

      const actionAuth = mobile.authorizeMobileRequest(
        authHeader,
        approvalAction.value.deviceId
      );
      if (!actionAuth.ok) {
        await mobile.recordMobileAudit({
          kind: 'auth_denied',
          deviceId: approvalAction.value.deviceId,
          reason: actionAuth.message,
        });
        res.writeHead(actionAuth.status, {
          'Content-Type': 'application/json',
        });
        res.end(
          JSON.stringify({
            error: {
              code: 'MOBILE_DEVICE_TOKEN_INVALID',
              message: actionAuth.message,
            },
          })
        );
        return;
      }

      const resolved = await mobile.resolveMobileApprovalAction(
        approvalAction.value.action
      );
      await mobile.recordMobileAudit({
        kind: 'approval_action',
        deviceId: actionAuth.deviceId,
        inboxItemId: approvalAction.value.action.i,
        decision: approvalAction.value.action.d,
        outcome: resolved.kind,
        success: resolved.ok,
      });

      const status = resolved.ok
        ? 200
        : resolved.kind === 'not_found'
          ? 404
          : resolved.kind === mobile.MOBILE_APPROVAL_RESOLVE_FAILED
            ? 500
            : 409;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: resolved.ok,
          inboxItemId: approvalAction.value.action.i,
          outcome: resolved.kind,
        })
      );
      return;
    }

    const parsed = mobile.parseMobileInboundBody(body);
    if (!parsed.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: parsed.error } }));
      return;
    }

    const auth = mobile.authorizeMobileRequest(
      authHeader,
      parsed.value.deviceId
    );
    if (!auth.ok) {
      await mobile.recordMobileAudit({
        kind: 'auth_denied',
        deviceId: parsed.value.deviceId,
        reason: auth.message,
      });
      res.writeHead(auth.status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'MOBILE_DEVICE_TOKEN_INVALID', message: auth.message },
        })
      );
      return;
    }

    const message = mobile.buildMobileMessageContext({
      // 身份以 **token** 为准（请求体 deviceId 仅用于一致性校验，防止串号）
      deviceId: auth.deviceId,
      conversationId: parsed.value.conversationId,
      text: parsed.value.text,
      messageId: parsed.value.messageId ?? randomUUID(),
    });

    const [{ routeChannelMessage }, { mobileChannelPlugin }] =
      await Promise.all([
        import('@modules/channels/routing/messageRouter'),
        import('@modules/channels/mobile'),
      ]);

    const result = await routeChannelMessage(message, {
      coreAPI: getCoreAPI(),
      channelName: 'mobile',
      enableTracing: true,
      preChatHook: await getPreChatAutoReplyHook(),
      // 移动端是「某人的 Liri」的接入端：设备信任由传输层 + 后续配对 token 承担
      dmPolicy: { policy: 'open', allowFrom: [] },
      onOutbound: async (content, target) => {
        // 出站统一走通道的 SSE sink（`event: mobile:message`）
        await mobileChannelPlugin.outbound.sendMarkdown(target, content);
      },
    });

    // 审计（旁路）：入站消息按 `data_access` 落盘，带 channel + deviceId
    await mobile.recordMobileAudit({
      kind: 'message_received',
      deviceId: auth.deviceId,
      conversationId: parsed.value.conversationId,
      messageId: message.messageId,
      textLength: parsed.value.text.length,
      success: result.valid,
      ...(result.errorCode ? { reason: result.errorCode } : {}),
    });

    if (!result.valid) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: result.errorCode,
            message: result.errorMessage,
          },
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, messageId: message.messageId }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 移动端配对：生成配对码（**桌面端**调用）
 * POST /v1/channels/mobile/pairing/code
 *
 * 配对码是"出示即授权"的短期凭据（6 位 / 5 分钟 / 最多 5 次尝试）；
 * 手机端首次配对可用现有 api-key 引导，换取短期设备 token 后**不再长期持有 api-key**。
 */
export async function handleMobilePairingStart(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mobile = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/mobile');

    if (!mobile) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Mobile channel is not included in this build' },
        })
      );
      return;
    }

    const raw = await readRequestBody(req);
    let userId = 'desktop';
    if (raw.trim()) {
      try {
        const body = JSON.parse(raw) as { userId?: unknown };
        if (typeof body.userId === 'string' && body.userId.trim()) {
          userId = body.userId.trim();
        }
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
        return;
      }
    }

    const { code } = mobile.startMobilePairing(userId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, code }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 移动端配对：校验配对码并签发**短期设备 token**（**手机端**调用）
 * POST /v1/channels/mobile/pairing/verify
 */
export async function handleMobilePairingVerify(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mobile = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/mobile');

    if (!mobile) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Mobile channel is not included in this build' },
        })
      );
      return;
    }

    const raw = await readRequestBody(req);
    let body: { code?: unknown; deviceId?: unknown; deviceName?: unknown };
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }

    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const deviceId =
      typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const deviceName =
      typeof body.deviceName === 'string' ? body.deviceName.trim() : deviceId;

    if (!code || !deviceId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'code and deviceId are required' },
        })
      );
      return;
    }

    const result = mobile.completeMobilePairing({
      code,
      deviceId,
      deviceName,
    });

    if (!result.ok) {
      await mobile.recordMobileAudit({
        kind: 'pairing',
        deviceId,
        success: false,
        reason: result.message,
      });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: result.message } }));
      return;
    }

    await mobile.recordMobileAudit({
      kind: 'pairing',
      deviceId,
      success: true,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        deviceId: result.deviceId,
        token: result.token,
        expiresAt: result.expiresAt,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

// ========== Channel Health（4.12 / P2-6）==========
/**
 * 获取所有通道字段渲染元数据（4.1 / P0-1）
 * GET /v1/channels/schema — 前端表单渲染依据，替代前端硬编码 PLATFORM_FIELDS
 */
export async function handleChannelSchema(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { buildChannelSchema } =
      await import('@modules/channels/config-metadata');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(buildChannelSchema()));
  } catch (err) {
    sendError(res, err);
  }
}

let _healthMonitorPromise: Promise<unknown> | null = null;

/**
 * 获取全局 ChannelHealthMonitor 实例（懒加载单例，避免每请求重复注册检查项）
 */
export async function getChannelHealthMonitor(): Promise<ChannelHealthMonitorLike> {
  if (!_healthMonitorPromise) {
    _healthMonitorPromise = (async () => {
      const { channelRegistry } = await import('@modules/channels');
      const { ChannelHealthMonitor } =
        await import('@modules/channels/monitoring/ChannelHealthMonitor');
      const monitor = new ChannelHealthMonitor(channelRegistry, {
        autoStart: false,
      });
      monitor.registerAllChannels();
      return monitor;
    })();
  }
  return _healthMonitorPromise as Promise<ChannelHealthMonitorLike>;
}

/** ChannelHealthMonitor 最小接口（避免静态 import 违反模块边界 lint） */
interface ChannelHealthMonitorLike {
  getReport(): Promise<
    Array<{
      channelId: string;
      healthy: boolean;
      connected: boolean;
      latencyMs: number;
      status: string;
      error?: string;
    }>
  >;
  getStats(): Promise<{
    total: number;
    healthy: number;
    unhealthy: number;
    overallStatus: string;
  }>;
}

/**
 * 获取所有通道健康状态聚合（P2-6 / 4.12）
 * GET /v1/channels/health
 */
export async function handleChannelHealth(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const monitor = await getChannelHealthMonitor();
    const [channels, stats] = await Promise.all([
      monitor.getReport(),
      monitor.getStats(),
    ]);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ channels, stats }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 获取渠道模块可观测性指标（消息收发计数/拒绝原因/处理耗时/发送耗时）
 * GET /v1/channels/metrics
 *
 * 数据来源：ChannelMetrics 经 MetricsService 记录的 channels.* 系列指标。
 * 输出结构化 JSON（key 含 labels，count/sum/buckets/quantiles 视指标类型而定），
 * 供前端监控面板直接渲染。
 */
export async function handleChannelMetrics(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  logger.info('[TRACE] GET /v1/channels/metrics 请求开始', {
    method: req.method,
    url: req.url,
    timestamp: Date.now(),
  });

  try {
    const allMetrics = getMetricsService().getAllMetrics();
    const metrics: Array<Record<string, unknown>> = [];
    let counterGaugeCount = 0;
    let histogramCount = 0;

    for (const [key, metric] of allMetrics) {
      if (!key.startsWith('channels.')) continue;
      const entry: Record<string, unknown> = { key };
      const value = metric.get();
      if (typeof value === 'number') {
        entry.value = value;
        counterGaugeCount += 1;
      } else if (value && typeof value === 'object') {
        if (value.count !== undefined) entry.count = value.count;
        if (value.sum !== undefined) entry.sum = value.sum;
        if (value.buckets) entry.buckets = value.buckets;
        if (value.quantiles) entry.quantiles = value.quantiles;
        histogramCount += 1;
      }
      metrics.push(entry);
    }

    logger.info('[TRACE] GET /v1/channels/metrics 指标获取成功', {
      totalMetricsInStore: allMetrics.size,
      channelsMetrics: metrics.length,
      counterGaugeCount,
      histogramCount,
      metricKeys: metrics.map((m) => m.key),
      timestamp: Date.now(),
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ metrics, updatedAt: Date.now() }));
  } catch (err) {
    // sendError 内部会经 handleError 统一记录（Logger + ErrorTracker）
    logger.warning('[TRACE] GET /v1/channels/metrics 指标获取失败', {
      method: req.method,
      url: req.url,
      error: String(err),
      stack: err instanceof Error ? err.stack : undefined,
      timestamp: Date.now(),
    });
    sendError(res, err);
  }
}

// ========== Channel Realtime Monitor（渠道实时监控） ==========

/** ChannelRealtimeMonitor 最小接口（避免静态 import 违反模块边界 lint） */
