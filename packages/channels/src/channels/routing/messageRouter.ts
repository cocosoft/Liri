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
 * 统一消息路由入口
 *
 * 整合原有的两条消息路由路径（ChannelManager.routeMessage + lazyConnectChannels 内联），
 * 提供统一的帧验证、去重、会话管理、错误处理管线。
 *
 * 路由管线：
 *   [0] 端到端追踪开始 (GatewaySessionTracer.traceInbound)
 *   → ① 帧验证 → ② 去重检查 → ③ 共享会话写入
 *   → ④ 会话创建/复用 → ⑤ CoreAPI.chatStream()（流式并轨 2026-08-20）→ ⑥ 出站回调 + 追踪完成
 */

import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
// 2026-12-09：入站 → 出站 span 父子关系（此前 `delivery.send` 是 root，trace 断链）
import { runWithActiveSpan } from '@openliri/infra/monitoring/tracing/traceContextInjector';
import { messageTraceBuffer } from '../monitoring/MessageTraceBuffer';
import {
  recordInboundMessage,
  recordMessageProcessing,
  recordMessageRejected,
} from '../monitoring/ChannelMetrics.js';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error/handleError';
// C1（2026-10-09）：traceId 熵源改用 crypto（统一 ID 工具）
import { randomIdSuffix, sleep } from '@openliri/infra/utils/common';
import {
  claimMessage,
  releaseProcessing,
  finalizeMessage,
  rejectMessage,
} from '../dedup/index';
// T1-9（2026-10-13）：入站 PREPARED 只读接缝（四原语投影；复用既有 `state` 出口）
import { publishStateProjection } from '@openliri/infra/state/engine/projectionBroker';
import type { MessageContext } from '../types/IChannel';
// 运行中被预算挂起 ⇒ 追加「就地放行」卡片（Spec `channel-budget-inline-relief.md` §D2）
import { sendBudgetReliefCard } from '../bridge/budgetReliefCard';
// 2026-10-01 D-206（子批 D，`channels -> ai` 倒挂收口，2 条边之一）：类型位改**相对直连
// core 模块根**（`SessionSpanContext` 已随实现下沉 core；app 层原址转出）。
import type { SessionSpanContext } from '@openliri/kernel/SessionSpanTracer.js';
// 2026-12-09：网关 span 改为真实 OTel（由 GatewaySessionTracer 内部桥接），
// 入站 span 的创建/收尾收敛到 `routeChannelMessage`（覆盖整条路由，含各提前返回分支）。
import {
  getGatewaySessionTracer,
  type GatewaySessionTracer,
} from '../GatewaySessionTracer';
import { channelSessionManager } from '../session/ChannelSessionManager';
import { isBridgeEnabled } from '../bridgeEnabled';
// G-2（2026-10-18）：通道来源 → 默认任务面（远程通道最小权限；开关默认关 ⇒ 零变更）
import {
  isUntrustedChannelOrigin,
  resolveChannelTaskTypeOverride,
} from '../toolPolicy';
// 2026-08-06 接入（P0-2）：DM 策略授权引擎（pairing/allowlist/open）
import { DmPolicyEngine } from '../policy/DmPolicy';
// 2026-08-06 接入（P1-5）：渠道入站限流（按渠道+sender 令牌桶）
import { checkRateLimit } from './rateLimiter';
// U-05b（2026-10-17）：渠道交互提问的“下一条消息即答案”注册表
import {
  buildQuestionKey,
  peekPendingQuestion,
  registerPendingQuestion,
  removePendingQuestion,
} from './pendingQuestions';
// U-26（2026-10-17）：入站附件 MIME 分类 + 单附件/条数上限
import { applyAttachmentPolicy } from './attachmentPolicy';
// 2026-08-20 流式并轨：渠道消息改走 chatStream 流式轨道（与 client 同管线）
// PR1（2026-10-09）：Execution 生命周期（ownership + generation fencing；详见 spec）
// PR2（2026-10-09）：类型化中止原因（替代 error.message 文案匹配；CS02）
import { isExecutionAbortedError } from '@openliri/infra/error/executionAborted';
import type { OwnershipDecision } from '@shared/types/ownership';
import { resolveMessageOwnership, waitForOwnership } from '@shared/ownership';
import { getChannelServicePorts } from '../servicePorts';
// PR2（2026-10-09）：两段式取消灰度开关（默认关 = 保留既有"超时即释放"行为）
import { feature } from '@openliri/kernel';
// ── C3-S3（2026-10-09）：自本文件迁出的契约 / 助手 / 帧验证 / 内容去重 / 出站 / 流式消费 ──
import {
  CANCEL_GRACE_MS,
  ADMISSION_POLL_MS,
  resolveLlmFailure,
  resolveSuspendedOutboundContent,
  CHANNEL_DELIVERY_CONTRACT,
  CHANNEL_READONLY_TOOLS_CONTRACT,
} from './messageRouterContract';
import type {
  RouteResult,
  FrameValidationResult,
  RouteMessageOptions,
} from './messageRouterContract';
import {
  sanitizeSessionId,
  resolveAdmissionWaitMs,
  registerArrivalSlot,
  waitForEarlierArrivals,
  releaseArrivalSlot,
} from './messageRouterSerialization';
import type { ArrivalSlot } from './messageRouterSerialization';
import { classifyRouterError } from './channelErrorClass';
import { claimContentDedup } from './contentDedup';
import { tryHandleTextApproval } from './textApproval';
import { deliverChannelOutbound } from './channelOutbound';
import { consumeStreamChunks } from './streamConsumption';
import { validateInboundFrame } from './messageFrameValidation';

// 对外 API 重导出（`routing/messageRouter` 仍是对外唯一入口；R03-002）
export type { RouteResult, FrameValidationResult, RouteMessageOptions };
export { validateInboundFrame };

const logger = getLogger('channels:routing');

// ── C3-S3（2026-10-09）：契约 / 常量 / 助手 / 帧验证已迁出 ──
// 见 `.trae/specs/message-router-split.md`。`routeChannelMessage` 仍**定义于本文件**
// （R03-004 渠道入站唯一入口，门禁依赖其路径/函数名）。常量为**值导入**（供下方使用），
// 对外类型与 `validateInboundFrame` 经 `export` 重导出以保持 API 不变。

// 路由/帧验证/选项类型已迁至 `./messageRouterContract`（经下方 export 重导出）。

// 串行队列 / runSerialized → `./messageRouterSerialization`
// validateInboundFrame → `./messageFrameValidation`（已在上方重导出）

/**
 * 统一消息路由函数
 *
 * 替代 ChannelManager.routeMessage() 和 lazyConnectChannels 中的内联消息处理。
 * 新通道和旧通道均通过此函数路由入站消息，确保行为一致。
 *
 * @param message 入站消息上下文
 * @param options 路由选项
 * @returns 路由结果
 */
export async function routeChannelMessage(
  message: MessageContext,
  options: RouteMessageOptions
): Promise<RouteResult> {
  // DEEP-6 根因修复（2026-10-19）：到达序必须在**第一个 await 之前**同步登记。
  // 渠道适配器对每个事件并发调用本函数；若等到前置步骤（DM 授权 / 共享会话落盘 /
  // 审批预检）完成后再排队，排队顺序会变成"前置步骤完成顺序"，快速连发时回复乱序。
  const channelName = options.channelName ?? 'unknown';
  // 与内层 sessionKey 同一口径（群聊按 senderId 隔离；见下方 DEEP-12）
  const sessionKey = message.isDirectMessage
    ? (message.conversationId ?? message.senderId)
    : `${message.conversationId ?? message.senderId}:${message.senderId}`;
  const arrival = registerArrivalSlot(`${channelName}:${sessionKey}`);
  // [0.5] 端到端追踪开始：入站 span 覆盖整个路由生命周期（含所有提前返回）。
  // 2026-12-09：改用全局单例（原先每次 `new` 一个实例 ⇒ 记录不可见、span 永不结束）。
  let gatewayTracer: GatewaySessionTracer | null = null;
  let traceSpanContext: SessionSpanContext | null = null;
  if (options.enableTracing) {
    try {
      gatewayTracer = getGatewaySessionTracer();
      traceSpanContext = gatewayTracer.traceInbound(
        message,
        message.content?.length || 0
      ).spanContext;
    } catch (err) {
      // @ignore-catch — 追踪不可用，静默降级（非关键路径）
      logger.debug('GatewaySessionTracer inbound trace skipped', {
        error: String(err),
      });
    }
  }

  let failure: string | undefined;
  try {
    const result = await routeChannelMessageInner(
      message,
      options,
      arrival,
      traceSpanContext,
      gatewayTracer
    );
    if (!result.valid) {
      failure = result.errorCode ?? result.errorMessage ?? 'invalid';
    }
    return result;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    if (gatewayTracer && traceSpanContext) {
      gatewayTracer.endInboundTrace(traceSpanContext, failure);
    }
    releaseArrivalSlot(arrival);
  }
}

async function routeChannelMessageInner(
  message: MessageContext,
  options: RouteMessageOptions,
  arrival: ArrivalSlot,
  traceSpanContext: SessionSpanContext | null,
  gatewayTracer: GatewaySessionTracer | null
): Promise<RouteResult> {
  const {
    coreAPI,
    onOutbound,
    onOutboundFile,
    channelName = 'unknown',
  } = options;

  const questionKey = buildQuestionKey(
    channelName,
    message.senderId,
    message.conversationId
  );

  const otel = getOTelTracing();
  const routeSpan = otel.startSpanOrNoop('channel.routeMessage', {
    'channel.name': channelName,
    'message.id': message.messageId,
  });

  // 可观测性（指标）：入站计数 + 处理耗时起点（按渠道分维）
  const processingStartMs = Date.now();
  recordInboundMessage(channelName);

  // [0] 生成全链路 traceId（先于入口日志生成，后续所有阶段日志均携带，grep traceId 即可串联全链路）
  const traceId = `ch_trc_${channelName}_${Date.now()}_${randomIdSuffix(4)}`;

  logger.info(`[TRACE] ${traceId} 消息路由入口`, {
    channelName,
    messageId: message.messageId,
    senderId: message.senderId,
    conversationId: message.conversationId,
    contentLength: message.content?.length || 0,
    hasOnOutbound: !!onOutbound,
  });

  // 方案 B：业务 traceId 写入 OTel span 属性，Jaeger/Tempo 可按业务 ID 检索消息链路
  // （OTel span 自身 traceId 与业务 traceId 独立，不打通则外部后端无法按业务检索）
  routeSpan.setAttribute('channel.trace_id', traceId);

  // 消息级链路追踪（方案 A）：入站即登记，各阶段追加，终态收敛
  messageTraceBuffer.begin({
    traceId,
    channelName,
    messageId: message.messageId,
    senderId: message.senderId,
    contentPreview: message.content?.slice(0, 50),
  });

  // ① 帧验证
  const validation = validateInboundFrame(message);
  if (!validation.valid) {
    logger.warning(`[TRACE] ${traceId} 阶段失败: frame_check`, {
      channelName,
      messageId: message.messageId,
      errors: validation.errors,
    });
    recordMessageRejected(validation.errorCode || 'INVALID_FRAME', channelName);
    messageTraceBuffer.addStage(
      traceId,
      'frame_check',
      'fail',
      validation.errors?.join('; ')
    );
    messageTraceBuffer.finish(
      traceId,
      'rejected',
      validation.errorCode || 'INVALID_FRAME'
    );
    routeSpan.setAttribute('channel.outcome', 'rejected');
    otel.endSpan(routeSpan, SpanStatusCode.ERROR);
    return {
      valid: false,
      errorCode: validation.errorCode || 'INVALID_FRAME',
      errorMessage: validation.errors?.join('; ') || '消息格式无效',
    };
  }
  messageTraceBuffer.addStage(traceId, 'frame_check', 'ok');
  logger.info(`[TRACE] ${traceId} 阶段通过: frame_check`, {
    messageId: message.messageId,
  });

  // ①-② DM 策略授权（2026-08-06 接入，P0-2）：
  // 各渠道 security.dmPolicy（pairing/allowlist/open）由调用方经 options.dmPolicy 传入，
  // 未授权消息在进入去重/会话/LLM 链路前即被拦截。
  if (options.dmPolicy) {
    const dmEngine = new DmPolicyEngine(options.dmPolicy);
    const authResult = await dmEngine.authorize(message);
    if (!authResult.allowed) {
      logger.warning(`[TRACE] ${traceId} 阶段失败: dm_auth`, {
        channelName,
        senderId: message.senderId,
        reason: authResult.reason,
      });
      recordMessageRejected('UNAUTHORIZED', channelName);
      messageTraceBuffer.addStage(
        traceId,
        'dm_auth',
        'fail',
        authResult.reason
      );
      messageTraceBuffer.finish(traceId, 'rejected', 'UNAUTHORIZED');
      routeSpan.setAttribute('channel.outcome', 'rejected');
      otel.endSpan(routeSpan, SpanStatusCode.ERROR);
      return {
        valid: false,
        errorCode: 'UNAUTHORIZED',
        errorMessage: authResult.reason || '发送者未获授权',
      };
    }
    messageTraceBuffer.addStage(traceId, 'dm_auth', 'ok');
    logger.info(`[TRACE] ${traceId} 阶段通过: dm_auth`, {
      senderId: message.senderId,
    });
  }

  // ② 去重检查（**作用域 = 渠道 : 发送者 : messageId**）—— 先于限流，避免重复事件浪费限流额度（BUG-4）
  // R4（2026-10-09，第九轮 §3.1-A）：原键**仅 messageId** ⇒ 不同账号/通道使用**相同 ID** 会被
  // 误判为重复（跨账号误去重）⇒ 收敛为**作用域键**：同渠道同账号同 ID 的重传**仍去重**，
  // 跨账号/跨通道**不再误伤**。键作用域与内容级去重（渠道:会话:发送者:内容）同源同径。
  const dedupKey = `${message.channelId || channelName}:${message.senderId}:${message.messageId}`;
  const claimResult = claimMessage(dedupKey);
  if (claimResult === 'duplicate') {
    logger.info(`[TRACE] ${traceId} 阶段跳过: dedup(duplicate)`, {
      channelName,
      messageId: message.messageId,
    });
    recordMessageRejected('duplicate', channelName);
    messageTraceBuffer.addStage(traceId, 'dedup', 'skip', 'duplicate');
    messageTraceBuffer.finish(traceId, 'rejected', 'duplicate');
    // 去重/在飞属于**正常跳过**，不应标 ERROR（否则 OTel 错误率失真）
    routeSpan.setAttribute('channel.outcome', 'skipped');
    otel.endSpan(routeSpan);
    return { valid: true, response: 'duplicate_skipped' };
  }
  if (claimResult === 'inflight') {
    logger.info(`[TRACE] ${traceId} 阶段跳过: dedup(inflight)`, {
      channelName,
      messageId: message.messageId,
    });
    recordMessageRejected('inflight', channelName);
    messageTraceBuffer.addStage(traceId, 'dedup', 'skip', 'inflight');
    messageTraceBuffer.finish(traceId, 'rejected', 'inflight');
    routeSpan.setAttribute('channel.outcome', 'skipped');
    otel.endSpan(routeSpan);
    return { valid: true, response: 'inflight_skipped' };
  }
  if (claimResult === 'invalid') {
    recordMessageRejected('INVALID_ID', channelName);
    messageTraceBuffer.addStage(traceId, 'dedup', 'skip', 'invalid');
    messageTraceBuffer.finish(traceId, 'rejected', 'INVALID_ID');
    routeSpan.setAttribute('channel.outcome', 'skipped');
    otel.endSpan(routeSpan);
    return { valid: false, errorCode: 'INVALID_ID' };
  }
  messageTraceBuffer.addStage(traceId, 'dedup', 'ok');
  logger.info(`[TRACE] ${traceId} 阶段通过: dedup`, {
    messageId: message.messageId,
  });

  // ②-② 内容级去重检查（兜底：不同 messageId 但内容相同的重复事件）
  if (message.content) {
    // C3-S3（2026-10-09）：去重维度与缓存已内聚到 `./contentDedup`（语义逐字不变）。
    // 维度 = 渠道 : 会话 : 发送者 : 内容（DEEP-7 补 senderId；PR4 补 conversationId）。
    const { duplicate, contentKey, ageMs } = claimContentDedup(
      message,
      channelName
    );
    if (duplicate) {
      logger.info(`[TRACE] ${traceId} 阶段跳过: dedup(content_dedup)`, {
        channelName,
        contentKey: contentKey.slice(0, 100),
        ageMs,
      });
      // 也释放 messageId 级别的锁
      releaseProcessing(dedupKey);
      recordMessageRejected('content_dedup', channelName);
      messageTraceBuffer.addStage(traceId, 'dedup', 'skip', 'content_dedup');
      messageTraceBuffer.finish(traceId, 'rejected', 'content_dedup');
      routeSpan.setAttribute('channel.outcome', 'skipped');
      otel.endSpan(routeSpan);
      return { valid: true, response: 'duplicate_skipped' };
    }
  }

  // ②-②b U-05b（2026-10-17）：若本会话存在待答问题，本条消息作为答案消费，
  // **不创建新回合/新 lease**；resolve 成功后由原流继续执行并出最终回复。
  if (options.supportsQuestionAnswer === true) {
    const pending = peekPendingQuestion(questionKey);
    if (pending) {
      let resolved = false;
      try {
        resolved = coreAPI.resolveInteraction
          ? await coreAPI.resolveInteraction(
              pending.questionId,
              [message.content ?? ''],
              pending.sessionId
            )
          : false;
      } catch (e) {
        await handleError(e, {
          module: 'channels:routing',
          action: 'resolveQuestionAnswer',
          context: {
            traceId,
            questionId: pending.questionId,
            sessionId: pending.sessionId,
          },
        });
      }

      releaseProcessing(dedupKey);
      recordMessageProcessing(channelName, Date.now() - processingStartMs);

      if (!resolved) {
        messageTraceBuffer.addStage(
          traceId,
          'question_answer',
          'fail',
          'resolve_failed'
        );
        messageTraceBuffer.finish(traceId, 'fail', 'QUESTION_RESOLVE_FAILED');
        routeSpan.setAttribute('channel.outcome', 'failed');
        otel.endSpan(routeSpan, SpanStatusCode.ERROR);
        return {
          valid: false,
          errorCode: 'QUESTION_RESOLVE_FAILED',
          errorMessage: '回答提交失败，请重试（问题仍保持待答）',
        };
      }

      removePendingQuestion(questionKey);
      try {
        await onOutbound?.(
          '✅ 已收到回答，正在继续执行…',
          message.conversationId ?? message.senderId
        );
      } catch (ackErr) {
        await handleError(ackErr, {
          module: 'channels:routing',
          action: 'questionAnswerAck',
          context: { traceId, questionId: pending.questionId },
        });
      }
      messageTraceBuffer.addStage(traceId, 'question_answer', 'ok');
      messageTraceBuffer.finish(traceId, 'ok');
      otel.endSpan(routeSpan);
      return { valid: true, response: 'question_answered' };
    }
  }

  // ②-③ 入站限流（2026-08-06 接入，P1-5）：按渠道+sender 令牌桶，
  // 超限直接拒绝（不触发 LLM 调用），防止 open 渠道被刷爆成本
  if (!checkRateLimit(channelName, message.senderId)) {
    logger.warning(`[TRACE] ${traceId} 阶段失败: rate_limit`, {
      channelName,
      senderId: message.senderId,
    });
    // P1-1：claimMessage 已持锁，限流拒绝路径必须释放锁，
    // 否则该 messageId 永久残留 inflight 集合，渠道重传被无限拦截
    releaseProcessing(dedupKey);
    recordMessageRejected('RATE_LIMITED', channelName);
    messageTraceBuffer.addStage(traceId, 'rate_limit', 'fail', 'RATE_LIMITED');
    messageTraceBuffer.finish(traceId, 'rejected', 'RATE_LIMITED');
    routeSpan.setAttribute('channel.outcome', 'rejected');
    otel.endSpan(routeSpan, SpanStatusCode.ERROR);
    return {
      valid: false,
      errorCode: 'RATE_LIMITED',
      errorMessage: '发送过于频繁，请稍后再试',
    };
  }
  messageTraceBuffer.addStage(traceId, 'rate_limit', 'ok');
  logger.info(`[TRACE] ${traceId} 阶段通过: rate_limit`, {
    senderId: message.senderId,
  });

  // ②-④ IngestFunnel（#1，2026-11-18）：默认关；`INGEST_FUNNEL_SHADOW` ⇒ 只记账不丢
  // （`pass` / `drop` 都记，用于反推 R1 名单）；`INGEST_FUNNEL` ⇒ 真过滤（S2）。
  // 判定只看结构化字段（sender/conversation/eventType）。
  try {
    const funnel = await import('./ingestFunnel');
    if (
      funnel.isIngestFunnelShadowEnabled() ||
      funnel.isIngestFunnelEnabled()
    ) {
      const shadow = funnel.isIngestFunnelShadowEnabled();
      const eventType = message.rawPayload?.['eventType'];
      const funnelInput = {
        channelId: message.channelId || channelName,
        ...(message.conversationId
          ? { conversationId: message.conversationId }
          : {}),
        senderId: message.senderId,
        ...(typeof eventType === 'string' ? { eventType } : {}),
      };
      const decision = funnel.evaluateIngestFunnel(
        funnelInput,
        funnel.readIngestFunnelRules()
      );
      if (decision.action === 'drop' && !shadow) {
        releaseProcessing(dedupKey);
        recordMessageRejected('INGEST_FUNNEL', channelName);
        messageTraceBuffer.addStage(
          traceId,
          'ingest_funnel',
          'skip',
          decision.reason
        );
        messageTraceBuffer.finish(traceId, 'rejected', 'INGEST_FUNNEL');
        routeSpan.setAttribute('channel.outcome', 'rejected');
        otel.endSpan(routeSpan, SpanStatusCode.ERROR);
        return { valid: true, response: 'filtered_by_funnel' };
      }
      if (shadow) {
        // 影子：fire-and-forget（内部已 catch），不拖慢入站主链路
        void funnel.recordIngestFunnelShadow(
          decision.action === 'drop'
            ? { ...funnelInput, decision: 'drop', reason: decision.reason }
            : { ...funnelInput, decision: 'pass' }
        );
      }
    }
  } catch (funnelErr) {
    // @ignore-catch — 漏斗异常不得阻断入站（fail-open），仅留痕
    await handleError(funnelErr, {
      module: 'channels:routing',
      action: 'ingestFunnel',
      context: { traceId, channelName },
    });
  }

  // ②-⑤ 自动回复预处理（M1，2026-12-06）：去重 / DM 授权 / 限流 / 漏斗之后，
  // 写共享会话与创建会话之前（方案 `.trae/specs/auto-reply-channel-integration.md` D1/D3）。
  // 命中 ⇒ 经 onOutbound 直接回复并短路（不建会话、零模型成本）；未命中 / 异常 ⇒ fail-open 继续对话（D4）。
  if (options.preChatHook) {
    let hookResult: { handled: boolean; response?: string } | null = null;
    try {
      hookResult = await options.preChatHook({
        channel: channelName,
        senderId: message.senderId,
        content: message.content,
        messageId: message.messageId,
        metadata: {
          conversationId: message.conversationId,
          isDirectMessage: message.isDirectMessage,
        },
      });
    } catch (hookErr) {
      // @ignore-catch — 自动回复是增强能力，失败必须放行到对话链路（D4 fail-open）
      await handleError(hookErr, {
        module: 'channels:routing',
        action: 'preChatHook',
        context: { traceId, channelName },
      });
    }
    if (hookResult?.handled && hookResult.response && onOutbound) {
      try {
        await onOutbound(
          hookResult.response,
          message.conversationId ?? message.senderId
        );
      } catch (outboundErr) {
        await handleError(outboundErr, {
          module: 'channels:routing',
          action: 'preChatAutoReplyOutbound',
          context: { traceId, channelName },
        });
      }
      finalizeMessage(dedupKey, true);
      recordMessageProcessing(channelName, Date.now() - processingStartMs);
      messageTraceBuffer.addStage(traceId, 'auto_reply', 'ok');
      messageTraceBuffer.finish(traceId, 'ok', 'auto_reply_handled');
      otel.endSpan(routeSpan);
      logger.info(
        `[TRACE] ${traceId} 阶段通过: auto_reply（已短路，未建会话）`,
        {
          messageId: message.messageId,
        }
      );
      return { valid: true, response: 'auto_reply_handled' };
    }
    messageTraceBuffer.addStage(traceId, 'auto_reply', 'skip', 'no_match');
  }

  try {
    // ③ 共享会话写入
    try {
      const { getDIContainer } = await import('@openliri/kernel');
      const { MessageType, MessageRole } =
        await import('@shared/types/unified-message');
      const container = getDIContainer();
      if (container.has('combinedSessionGateway')) {
        const combinedGateway = container.resolve<{
          sendMessage: (
            sessionId: string,
            msg: Record<string, unknown>
          ) => Promise<void>;
        }>('combinedSessionGateway');
        if (typeof combinedGateway.sendMessage === 'function') {
          await combinedGateway.sendMessage('shared-context', {
            id: message.messageId,
            sessionId: 'shared-context',
            type: MessageType.USER,
            role: MessageRole.USER,
            content: message.content,
            timestamp: message.timestamp || Date.now(),
            metadata: {
              channel: channelName,
              sender: message.senderId,
            },
          });
          messageTraceBuffer.addStage(traceId, 'shared_session', 'ok');
          logger.info(`[TRACE] ${traceId} 阶段通过: shared_session`, {
            messageId: message.messageId,
          });
        }
      }
    } catch (sessionError) {
      // @ignore-catch: 非关键路径，写入失败不影响主路由流程
      logger.warning(`[TRACE] ${traceId} 阶段失败: shared_session`, {
        messageId: message.messageId,
        error: String(sessionError),
      });
      messageTraceBuffer.addStage(
        traceId,
        'shared_session',
        'fail',
        String(sessionError).slice(0, 200)
      );
    }

    // DEEP-12：群聊场景下 conversationId 是群 ID，所有用户共享会导致上下文互相污染
    // 非 DM 消息时在会话键中注入 senderId 区分不同用户
    const sessionKey = message.isDirectMessage
      ? (message.conversationId ?? message.senderId)
      : `${message.conversationId ?? message.senderId}:${message.senderId}`;

    // T1-9（通道治理 §2.4「**入站 PREPARED 接缝**」/ §7 状态机接缝，2026-10-13）：
    // 位置 = **去重 / 帧验证 / 限流全部通过后**、进入 LLM 链路（其内的 `preSendContextProtection`）**之前**。
    // 形态（与 `T2-8` 同裁定）：四原语**严格只读**、不承载裁决 ⇒ 原文「经中心控制器**显式转移** `PREPARED`」
    // 落为**只读上报**（方案该条的验收口径本就是「状态转移**可观测**」），**不**改变任何状态机。
    // 域取 `execution`（按 `sessionId` 键控，与随后 `ExecutionManager.acquire()` 的 choke point **同域同会话**）
    // —— **不新增第三个域**（CS03：不为单点接缝造词汇）。受 `STATE_PROJECTION_BROADCAST`（默认关）门控
    // ⇒ 关时**零发布、零行为变更**。
    publishStateProjection({
      domain: 'execution',
      primitive: 'PREPARED',
      sessionId: sessionKey,
    });

    // ④ 会话创建/复用 → ⑤ CoreAPI.chatStream()
    logger.info(
      `[TRACE] ${traceId} 阶段开始: llm (CoreAPI.chatStream 流式并轨)`,
      {
        messageId: message.messageId,
        sessionId: sessionKey,
        contentLength: message.content.length,
      }
    );

    // 创建/复用渠道会话，为 Inbox 桥接提供 channelSessionId
    const channelSession = isBridgeEnabled()
      ? channelSessionManager.getOrCreate(
          (message.channelId ||
            channelName) as import('../types/IChannel').ChannelId,
          message.conversationId ?? message.senderId,
          message.senderId,
          message.senderName
        )
      : null;

    // ── 纯文本审批前置检查（C3-S3：已内聚到 `./textApproval`，语义不变）──
    const approvalResult = await tryHandleTextApproval({
      message,
      channelSessionId: channelSession?.id ?? null,
      onOutbound,
      traceId,
      channelName,
      dedupKey,
    });
    if (approvalResult) {
      otel.endSpan(routeSpan);
      return approvalResult;
    }

    // DEEP-6：per-session 串行化，保证同会话回复顺序不乱
    // DEEP-12：串行 key 与 CoreAPI 会话键一致（群聊按用户隔离）
    // 2026-10-19：key 由入口（`routeChannelMessage`）在第一个 await 之前同步登记，
    // 此处直接复用 —— 保证等待集合就是"更早到达的消息"，而非"更早完成前置步骤的消息"。
    const serializedKey = arrival.key;
    // Windows 兼容（根因修复 2026-08-20）：sessionKey 含 ':'（如 QQ 的 "c2c:{openid}"），
    // 直接作为持久化目录名导致 mkdir ENOTDIR → createSession 失败 → chat 报错 → 渠道无回复。
    // 确定性映射保证同一会话每次生成相同 ID，会话复用不受影响。
    const safeSessionId = sanitizeSessionId(sessionKey);
    messageTraceBuffer.addStage(traceId, 'session', 'ok', safeSessionId);
    logger.info(`[TRACE] ${traceId} 阶段通过: session`, {
      messageId: message.messageId,
      sessionKey,
      safeSessionId,
      serializedKey,
    });
    const llmStartMs = Date.now();
    // DEEP-6 根因修复（2026-10-19）：进入 LLM 前等待同会话中**所有更早到达**的消息
    // 处理完毕（含其出站），保证"回复顺序 = 消息到达顺序"。
    // 控制面消息（待答问题回答 / 文本审批）在本段之前已返回 ⇒ 不会等待本闸门，
    // 因此不会被"正在等待它们的长回合"死锁。
    await waitForEarlierArrivals(arrival);
    const response = await (async () => {
      // PR1（2026-10-09）：把本次 Agent 运行登记进 Execution 生命周期
      // （ownership + generation fencing）。**纯记账、默认零行为变更**：
      // 完成/失败经 `ExecutionManager` 的 fencing 判定，被顶替（STALE）时静默忽略，
      // 绝不改写新执行的 session 状态。
      const servicePorts = getChannelServicePorts();
      const executionManager = servicePorts.execution.getManager();
      // P36-b（2026-11-02）：入场时读"谁持有会话"（只读投影；灰度关 ⇒ 零开销/零行为）
      const ownershipOwner = feature('MESSAGE_OWNERSHIP')
        ? await servicePorts.execution.getSessionOwner(safeSessionId)
        : undefined;
      let lease = executionManager.acquire(
        safeSessionId,
        message.messageId,
        ownershipOwner?.ticketId
      );
      /** P36-b-4：本条消息的归属判定（无持有者信息 ⇒ undefined = 不参与行为判定） */
      let ownershipDecision: OwnershipDecision | undefined;
      if (ownershipOwner) {
        // `isCurrent()` 才是权威的"是否被占"：领取失败 ⇒ 本条以 QUEUED 排队（既有语义）
        ownershipDecision = resolveMessageOwnership({
          occupied: !lease.isCurrent(),
          ownerKind: ownershipOwner.kind,
        });
        servicePorts.execution.emitDecision({
          sessionId: safeSessionId,
          executionId: lease.executionId,
          decision: ownershipDecision,
          ownerKind: ownershipOwner.kind,
          ...(ownershipOwner.ticketId
            ? { ownerTicketId: ownershipOwner.ticketId }
            : {}),
          ...(message.messageId ? { messageId: message.messageId } : {}),
        });
      }
      // PR2 遗留-2（2026-10-09）：**Router 级准入** —— 本执行以 QUEUED 创建（会话仍被"未确认
      // 取消"的上一执行占用）⇒ 有界等待所有权；超时 ⇒ 放弃本次执行（不启动 LLM）。
      // 由 `EXECUTION_TWO_PHASE_CANCEL` 门控（默认关 ⇒ 行为不变）。
      // P36-b-4（2026-11-02）：归属判定为 `queue`（自主执行持有会话）时**同样**走该有界等待 ——
      // 让判定真正驱动行为（此前只落审计）。等待语义与两段式取消同源（`waitForOwnership`）。
      if (
        (feature('EXECUTION_TWO_PHASE_CANCEL') ||
          ownershipDecision?.action === 'queue') &&
        !lease.isCurrent()
      ) {
        const admissionWaitMs = resolveAdmissionWaitMs();
        const waited = await waitForOwnership(
          () =>
            executionManager.acquire(
              safeSessionId,
              message.messageId,
              ownershipOwner?.ticketId
            ),
          { waitMs: admissionWaitMs, pollMs: ADMISSION_POLL_MS },
          lease
        );
        lease = waited.lease;
        if (!waited.admitted) {
          lease.release();
          logger.warning(
            `[TRACE] ${traceId} 会话占用超等待上限，放弃本次执行（不启动 LLM）`,
            {
              messageId: message.messageId,
              channelName,
              sessionId: safeSessionId,
              waitMs: admissionWaitMs,
            }
          );
          recordMessageRejected('SESSION_BUSY', channelName);
          recordMessageProcessing(channelName, Date.now() - processingStartMs);
          messageTraceBuffer.addStage(
            traceId,
            'admission',
            'fail',
            'SESSION_BUSY'
          );
          return { content: '', finishReason: 'busy' };
        }
      }
      // PR3（2026-10-09）：登记到渠道会话，防 cleanIdle 在执行期间误回收会话。
      const channelSessionId = channelSession?.id;
      if (channelSessionId) {
        channelSessionManager.beginExecution(
          channelSessionId,
          lease.executionId
        );
      }
      const finishExecution = (ok: boolean, reason?: string): void => {
        try {
          if (ok) executionManager.complete(lease.executionId);
          else executionManager.fail(lease.executionId, reason ?? 'unknown');
        } catch {
          // @ignore-catch — fencing：执行已被顶替/已终结（STALE）⇒ 忽略，不改写新执行
        }
        if (channelSessionId) {
          channelSessionManager.endExecution(
            channelSessionId,
            lease.executionId
          );
        }
        lease.release();
      };
      // 流式并轨（2026-08-20）：渠道消息改走 chatStream 流式轨道（与 client
      // /v1/chat/stream 同管线）。内部消费流、聚合文本，对外仍发一条完整消息——
      // 工具循环/上下文压缩/Write-Ahead 持久化全部由 StreamPipeline 内联编排，
      // 替代原"非流式 chat → TAOR 委托"链路（P0-1/P0-2 之上的根治，双轨收敛）。
      // 超时语义同步从"绝对 2 分钟"改为 STREAM_IDLE_TIMEOUT_MS 活动心跳超时，
      // 长程任务只要在推进（持续产出 chunk）就不会被掐断。
      // PR2（2026-10-09）：本执行的外部取消信号（两段式取消 + 端到端贯通）。
      // 超时时 `abort()` 它 ⇒ 经 CoreAPI → ChatManager 中继到会话 controller ⇒
      // 底层 Provider fetch / 工具执行停止（复用既有内部取消链路）。
      const cancelController = new AbortController();
      // U-26（2026-10-17）：入站附件先过 MIME 分类 + 上限（条数 / 单附件字节）。
      // 超限项不进入预算预留，且**必须留痕**（不静默丢弃）。
      const attachmentPolicy = applyAttachmentPolicy(message.attachments);
      if (attachmentPolicy.rejected.length > 0) {
        logger.warn('channels:attachment_policy — 入站附件超限已忽略', {
          traceId,
          channel: message.channelId || channelName,
          rejected: attachmentPolicy.rejected,
        });
      }
      // G-2（2026-10-18）：远程通道默认最小工具面 —— 仅**注入缺省 taskType**，
      // 由 `filterToolsByTask` 同一条过滤链裁剪（开关默认关 ⇒ undefined ⇒ 与现状逐字一致）。
      // 2026-10-20：`mobile` 属**硬约束**通道（`ALWAYS_RESTRICTED_CHANNELS`）⇒ 不受开关门控。
      const channelTaskType = resolveChannelTaskTypeOverride(
        message.channelId || channelName
      );
      // T25-07（2026-10-25 用户裁定）：**渠道来源 Taint**（默认开）——
      // 通道入站一律视为不可信输入，随本轮 metadata 下传 ⇒ 会话打标 ⇒ 副作用类工具被拒。
      const channelKey = message.channelId || channelName;
      const untrustedOrigin = isUntrustedChannelOrigin(channelKey);
      const generator = coreAPI.chatStream({
        content: message.content,
        sessionId: safeSessionId,
        // U-07（2026-10-17）：透传入站 messageId —— 与 chat-handlers 对齐，
        // 让 ChatManager 复用写前落盘的用户消息 id（重投幂等/避免 id 漂移）。
        messageId: message.messageId,
        // PR1（2026-10-09）：执行标识外显（契约；消费者接线随 PR2/PR5 展开）
        executionId: lease.executionId,
        // T1-6（通道治理 §1.3 收口，2026-10-13）：**入站附件透传进 R16 预留口径** ——
        // 此前渠道入站不传任何附件信息 ⇒ 经通道发来的带附件消息**绕过日预算预留**（硬闸门缺口）。
        // 口径（用户 2026-10-13 裁定）：**不复用 `images`**（它是**多模态载体**，消费方读 `img.path`，
        // 见 `StreamPipeline.ts:166-184`；塞通道附件会污染模型输入），而走**专用预留入参**
        // `attachmentSizes`（预算侧只读 `size`，见 `query/attachmentBudget.ts:28-30`）。
        // ⚠️ 两个 `MessageAttachment` **同名不同物**（通道协议层 vs 会话领域层，`enums.ts:142-145`）
        // ⇒ 此处**显式适配**：只取 `size`，**不互换类型、不携带 url/data**。
        attachmentSizes: attachmentPolicy.accepted.map((a) => ({
          size: a.size,
        })),
        // PR2（2026-10-09）：ABORT 信号端到端贯通（Router → CoreAPI → ChatManager → ToolRunner）
        signal: cancelController.signal,
        // P26-1 §9.1（2026-10-07）：渠道入站**非人工实时对话** ⇒ 显式声明后台优先级
        // （供 resourceGovernor 在同会话外按优先级取舍；缺省本为 interactive）
        priority: 'background',
        // 2026-10-17：注入**通道投递契约**（按请求、不进历史）—— 模型看不到出站文件路由，
        // 曾两次在正文里臆断投递结果（"附件还没实际发出" / 编造 `broadcast send` 返回 false）。
        // 契约见 `messageRouterContract.CHANNEL_DELIVERY_CONTRACT`。
        // 2026-11-10：不可信来源（渠道入站）再叠加**工具限制契约** —— 副作用工具已在执行层被拒、
        // 也已移出披露面，但模型仍会凭历史记忆凭空调用（真机实证）⇒ 用系统提示显式声明「仅只读」。
        // 与执行层同门控（`CHANNEL_UNTRUSTED_TAINT`）：开关关时工具不被拒，故不宣称禁用。
        runtimeSystemNote:
          untrustedOrigin && feature('CHANNEL_UNTRUSTED_TAINT')
            ? `${CHANNEL_DELIVERY_CONTRACT}\n\n${CHANNEL_READONLY_TOOLS_CONTRACT}`
            : CHANNEL_DELIVERY_CONTRACT,
        metadata: {
          channel: channelKey,
          ...(untrustedOrigin ? { untrustedOrigin: true } : {}),
          ...(channelTaskType ? { taskType: channelTaskType } : {}),
          sender: message.senderId,
          messageType: message.messageType,
          isDirectMessage: message.isDirectMessage,
          traceId,
          channelSessionId: channelSession?.id,
          channelConversationId: channelSession?.conversationId,
          rawPayload: message.rawPayload,
        },
      });

      // C3-S3-S2（2026-10-09）：流式消费循环已内聚到 `./streamConsumption`（语义不变）。

      try {
        return await consumeStreamChunks({
          generator,
          cancelController,
          executionManager,
          lease,
          message,
          channelName,
          traceId,
          enableLongTaskPlaceholder: options.enableLongTaskPlaceholder === true,
          supportsQuestionAnswer: options.supportsQuestionAnswer === true,
          onQuestionAsked: (question) => {
            if (!question?.questionId) return;
            registerPendingQuestion(questionKey, {
              questionId: question.questionId,
              sessionId: safeSessionId,
              questionType: question.questionType,
            });
            logger.info(`[TRACE] ${traceId} 已登记待答问题`, {
              questionId: question.questionId,
              questionType: question.questionType,
            });
          },
          onOutbound,
          llmStartMs,
          finishExecution,
        });
      } catch (streamErr) {
        // 空转超时/消费异常：关闭 generator 释放底层会话互斥锁
        // （对齐 chat-handlers P2-10：否则 streamMessage 的 SimpleMutex 永不释放）。
        // PR2（2026-10-09）：`generator.return()` 为 **best-effort cleanup**，同时作为
        // 两段式取消的 **grace 窗口**（CANCEL_GRACE_MS）：窗口内 resolve ⇒ 确认底层已停止。
        // 注意 `settled` 经 `Promise.race` 的**返回值**赋值（非闭包副作用），避免 CFA 误窄化。
        const settled = await Promise.race([
          generator
            .return({ content: '', finishReason: 'error' })
            .then(() => true),
          new Promise<boolean>((r) =>
            setTimeout(() => r(false), CANCEL_GRACE_MS)
          ),
        ]).catch(() => false);

        const abortReason = isExecutionAbortedError(streamErr)
          ? streamErr.reason
          : undefined;

        if (
          feature('EXECUTION_TWO_PHASE_CANCEL') &&
          abortReason === 'INACTIVITY_TIMEOUT'
        ) {
          if (settled) {
            // 第二段确认：grace 内底层已停止 ⇒ CANCEL_REQUESTED → CANCELLED，释放所有权
            executionManager.confirmCancel(lease.executionId);
            if (channelSessionId) {
              channelSessionManager.endExecution(
                channelSessionId,
                lease.executionId
              );
            }
            lease.release();
            logger.warning(`[TRACE] ${traceId} 两段式取消已确认（CANCELLED）`, {
              messageId: message.messageId,
              channelName,
              executionId: lease.executionId,
            });
          } else {
            // 未确认 ⇒ **保留 lease**：不 finishExecution、不 release。
            // 执行停留 CANCEL_REQUESTED（占用中）⇒ 后续消息 acquire 排队 QUEUED，不启动下一次。
            logger.warning(
              `[TRACE] ${traceId} 两段式取消 grace 内未确认，保留 lease（CANCEL_REQUESTED）`,
              {
                messageId: message.messageId,
                channelName,
                executionId: lease.executionId,
                graceMs: CANCEL_GRACE_MS,
              }
            );
          }
        } else {
          finishExecution(false, String(streamErr));
        }
        throw streamErr;
      } finally {
        // U-05b：流结束/失败即清理待答登记（正常答完已被拦截路径移除，此处幂等）。
        if (options.supportsQuestionAnswer === true) {
          removePendingQuestion(questionKey);
        }
      }
    })();

    logger.info(`[TRACE] ${traceId} 阶段完成: llm`, {
      messageId: message.messageId,
      hasContent: !!response.content,
      responseLength: response.content?.length || 0,
      finishReason: response.finishReason,
      llmDurationMs: Date.now() - llmStartMs,
    });

    const finishReason = response.finishReason;

    // PR2 遗留-2（2026-10-09）：**会话占用（准入拒绝）** —— 未启动 LLM（见回调内 admission）。
    // 释放消息锁但**不标记已处理** ⇒ 允许渠道/用户稍后重试；同时给用户一条可见反馈。
    if (finishReason === 'busy') {
      logger.warning(
        `[TRACE] ${traceId} 阶段失败: admission（SESSION_BUSY），未启动 LLM，释放消息锁但不标记已处理`,
        { messageId: message.messageId, channelName }
      );
      releaseProcessing(dedupKey);
      recordMessageRejected('SESSION_BUSY', channelName);
      recordMessageProcessing(channelName, Date.now() - processingStartMs);
      messageTraceBuffer.finish(traceId, 'fail', 'SESSION_BUSY');
      routeSpan.setAttribute('channel.outcome', 'failed');
      otel.endSpan(routeSpan, SpanStatusCode.ERROR);
      if (onOutbound) {
        try {
          await onOutbound(
            '⚠️ 该会话上一条消息仍在处理中，本次未能执行，请稍后重发重试。',
            message.conversationId ?? message.senderId
          );
        } catch (busyErr) {
          await handleError(busyErr, {
            module: 'channels:routing',
            action: 'sessionBusyFallbackOutbound',
            context: { traceId, channelName },
          });
        }
      }
      return {
        valid: false,
        errorCode: 'SESSION_BUSY',
        errorMessage: '会话上一条消息仍在处理中，请稍后重试',
      };
    }

    // DEEP-5：CoreAPI 返回 error 时，消息不应标记为已处理（否则 LLM 错误后渠道重传同一消息被丢弃）
    messageTraceBuffer.addStage(
      traceId,
      'llm',
      finishReason === 'error' ? 'fail' : 'ok',
      `finishReason=${finishReason}`,
      Date.now() - llmStartMs
    );
    if (finishReason === 'error') {
      // G-2/C（Spec §5-D-1 C / Review Focus #4）：**透出原因与出路**。
      // 渠道用户看不到桌面端的限额卡片、也没有可点的按钮 ⇒ 撞限若沿用"消息处理失败"的
      // 通用兜底，用户既不知原因也不知如何放行（当前痛点）。此处按**真实业务码**分流：
      // 仅 `DAILY_BUDGET_EXCEEDED` 走限额专用文案，其余保持既有通用兜底（不回归）。
      // （`errorCode` 仅由流式消费结果可选携带 ⇒ 用 `in` 收窄，避免对联合类型取值报错。）
      const failure = resolveLlmFailure(
        'errorCode' in response ? response.errorCode : undefined
      );
      logger.warning(
        `[TRACE] ${traceId} 阶段失败: llm (finishReason=error)，释放消息锁但不标记已处理`,
        {
          messageId: message.messageId,
          channelName,
          errorCode: failure.errorCode,
        }
      );
      releaseProcessing(dedupKey);
      recordMessageRejected(failure.errorCode, channelName);
      recordMessageProcessing(channelName, Date.now() - processingStartMs);
      messageTraceBuffer.finish(traceId, 'fail', failure.errorCode);
      routeSpan.setAttribute('channel.outcome', 'failed');
      otel.endSpan(routeSpan, SpanStatusCode.ERROR);
      // 兜底出站（2026-08-20 QQ 空响应事故）：LLM 错误时用户侧不能沉默。
      // 此前仅返回 errorCode，上层（setupChannels）只记日志不出站 → 用户
      // 长时间无任何反馈。降级文案走被动回复通道，失败不掩盖原错误。
      if (onOutbound) {
        try {
          await onOutbound(
            failure.outbound,
            message.conversationId ?? message.senderId
          );
        } catch (fallbackErr) {
          await handleError(fallbackErr, {
            module: 'channels:routing',
            action: 'llmErrorFallbackOutbound',
            context: { traceId, channelName },
          });
        }
      }
      return {
        valid: false,
        errorCode: failure.errorCode,
        errorMessage: failure.errorMessage,
      };
    }

    // 2026-08-20 QQ 空响应事故：finishReason=stop 但内容为空（DeepSeek 对污染
    // 历史返回 chunkCount=0 的静默空响应）。与 error 分支同样必须让用户可见，
    // 且不标记已处理（清洗防御修复后重发可恢复）。
    if (!response.content || response.content.trim() === '') {
      logger.warning(
        `[TRACE] ${traceId} 阶段异常: llm 空响应（finishReason=${finishReason}，内容为空，疑似历史污染致 LLM 静默返回），释放消息锁但不标记已处理`,
        {
          messageId: message.messageId,
          channelName,
          finishReason,
        }
      );
      releaseProcessing(dedupKey);
      recordMessageRejected('EMPTY_LLM_RESPONSE', channelName);
      recordMessageProcessing(channelName, Date.now() - processingStartMs);
      messageTraceBuffer.finish(traceId, 'fail', 'EMPTY_LLM_RESPONSE');
      routeSpan.setAttribute('channel.outcome', 'failed');
      otel.endSpan(routeSpan, SpanStatusCode.ERROR);
      if (onOutbound) {
        try {
          await onOutbound(
            '⚠️ 本次未能生成回复（模型返回空响应），请重发消息重试。',
            message.conversationId ?? message.senderId
          );
        } catch (fallbackErr) {
          await handleError(fallbackErr, {
            module: 'channels:routing',
            action: 'emptyResponseFallbackOutbound',
            context: { traceId, channelName },
          });
        }
      }
      return {
        valid: false,
        errorCode: 'EMPTY_LLM_RESPONSE',
        errorMessage: '模型返回空响应，请重发重试',
      };
    }

    // ⑥ 运行中**被预算挂起** ⇒ **先**发「就地放行」卡片（Spec `channel-budget-inline-relief.md` §D2）
    // 判据用**结构化** `finishReason`（**非**正文匹配，守 CS02）；失败不阻塞主流程（卡片自己吞并留痕）。
    // 发卡成功 ⇒ 卡片已承载「已挂起 + 出路」全部信息，而正文里内核追加的 `⏸ …` 提示块是**重复的**
    //（真机 2026-10-17 09:56 实测：同一条信息发了两遍）⇒ 剥掉提示块，只留模型正文；空则不再发文本。
    const suspended = finishReason === 'budget_exhausted';
    let outboundContent: string | null = response.content;
    if (suspended) {
      const cardSent = await sendBudgetReliefCard({
        channelName,
        target: message.conversationId ?? message.senderId,
        sessionId: safeSessionId,
      });
      outboundContent = resolveSuspendedOutboundContent({
        cardSent,
        content: response.content,
      });
    }

    // ⑥b 出站回调 + 追踪完成（C3-S3：出站已内聚到 `./channelOutbound`，语义不变）
    // `runStartedAtMs` = 本轮起点 ⇒ 出站文件资格判定用它识别「本轮新产出」（2026-10-17 修订）
    if (outboundContent !== null) {
      const content = outboundContent;
      // 2026-12-09：把入站 `channel.routeMessage` 设为活动 span ⇒ 其内创建的
      // `delivery.send` / `delivery.sendFile` 自动成为子 span（同一 trace 可串联）。
      await runWithActiveSpan(routeSpan, () =>
        deliverChannelOutbound({
          responseContent: content,
          target: message.conversationId ?? message.senderId,
          traceId,
          messageId: message.messageId,
          runStartedAtMs: llmStartMs,
          onOutbound,
          onOutboundFile,
        })
      );
    } else {
      logger.info('[TRACE] 挂起卡片已送达且正文无额外内容 ⇒ 跳过重复文本投递', {
        messageId: message.messageId,
        channelName,
      });
    }

    if (gatewayTracer && traceSpanContext?.isSampled) {
      gatewayTracer.traceOutbound(
        traceSpanContext,
        message.channelId || channelName,
        response.content?.length || 0
      );
    }

    // 标记消息处理完成
    finalizeMessage(dedupKey, true);

    recordMessageProcessing(channelName, Date.now() - processingStartMs);
    messageTraceBuffer.finish(traceId, 'ok');
    logger.info(`[TRACE] ${traceId} 全链路完成`, {
      messageId: message.messageId,
      channelName,
      totalDurationMs: Date.now() - processingStartMs,
      responseLength: response.content?.length || 0,
    });
    otel.endSpan(routeSpan);
    return { valid: true, response: response.content };
  } catch (error) {
    // 释放消息锁
    releaseProcessing(dedupKey);
    messageTraceBuffer.finish(
      traceId,
      'fail',
      error instanceof Error ? error.message.slice(0, 300) : String(error)
    );
    const errClass = classifyRouterError(error);
    logger.error(`[TRACE] ${traceId} 全链路异常终止`, {
      messageId: message.messageId,
      channelName,
      totalDurationMs: Date.now() - processingStartMs,
      // N9：补稳定分类维度（仅观测，控制流仍由 abortReason / 既有分支决定）
      errorKind: errClass.kind,
      errorCode: errClass.code,
      error: error instanceof Error ? error.message : String(error),
    });

    const abortReason = isExecutionAbortedError(error)
      ? error.reason
      : undefined;
    if (abortReason === 'INACTIVITY_TIMEOUT') {
      // PR4（2026-10-09，`.trae/specs/dedup-message-state.md`）：空转超时 ⇒ 真实语义
      // **REJECTED**（已接收、未成功、TTL 窗口内阻断同 messageId 重传，防重复计费），
      // 取代原"伪造已处理"（`markMessageProcessed`）。E3 根修：Dedup 表达"是否已接收"
      // 而非"Agent 是否成功完成"。
      rejectMessage(dedupKey);
      logger.warning(
        `[TRACE] ${traceId} chatStream 空转超时（INACTIVITY_TIMEOUT），消息标记为 REJECTED（阻断重传；语义非"已完成"）`,
        {
          messageId: message.messageId,
          channelName,
        }
      );
    }

    otel.recordError(
      routeSpan,
      error instanceof Error ? error : new Error(String(error))
    );
    recordMessageProcessing(channelName, Date.now() - processingStartMs);
    routeSpan.setAttribute('channel.outcome', 'failed');
    otel.endSpan(routeSpan, SpanStatusCode.ERROR);
    await handleError(error, {
      module: 'channels:routing',
      action: 'routeChannelMessage',
      context: { channelName, messageId: message.messageId },
    });
    throw error;
  }
}
