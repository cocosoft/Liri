/**
 * DeliveryRouter 消息投递路由器
 * 对标 Hermes gateway/ 的 DeliveryRouter
 * 支持 origin/local/指定平台 三种路由模式
 *
 * 统一出站路径：富文本支持 + 自动降级 + per-channel 串行化 + OTel 追踪
 */
import { DeliveryTarget } from './DeliveryTarget';
import { ChannelRegistry, channelRegistry } from './registry/ChannelRegistry';
import type { ChannelInterface } from './registry/ChannelRegistry';
import type { ChannelId } from './types/IChannel';

import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import {
  recordDeliverySend,
  recordDeliverySendLatency,
  recordBroadcast,
} from './monitoring/ChannelMetrics.js';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import {
  withRetry,
  RetryableError,
  type RetryConfig,
} from '@openliri/infra/utils/withRetry';
import {
  interactiveToMarkdown,
  markdownToText,
  resolveDeliveryFallbacks,
  type DeliveryFormatName,
  type DeliveryFormatSupport,
} from './deliveryFormatters';
import type { InteractiveCard } from './types/IChannel';
import { classifyOutboundError } from './routing/channelErrorClass';
import {
  DELIVERY_TRACE_STATUS,
  persistDeliveryTrace,
  type DeliveryPayload,
} from './monitoring/DeliveryTraceStore';

const logger = getLogger('channels:DeliveryRouter');

// ─── 类型定义 ──────────────────────────────────────────

/** 投递模式 */
export type DeliveryMode = 'origin' | 'local' | 'targeted';

/** 消息格式 */
export type DeliveryFormat = 'text' | 'markdown' | 'interactive' | 'none';

/**
 * 交互卡片数据 —— 全仓**唯一**形状 `InteractiveCard`（`channels/types/IChannel.ts`）。
 *
 * 2026-10-20（W-1）：原 `DeliveryInteractiveCard`（`title/color/options`）与
 * `InteractiveCard`（`title/content/buttons/color`）两种形状已收敛为后者；
 * `options[{label,value}]` 语义等价于 `buttons[{text,value}]`。
 */
export type { InteractiveCard } from './types/IChannel';

/** 投递内容（可辨识联合） */
export type DeliveryContent =
  | { format: 'text'; content: string }
  | { format: 'markdown'; content: string }
  | {
      format: 'interactive';
      card: InteractiveCard;
      fallbackText: string;
    };

/** 租户实例的最小出站端口（未注册进 registry，只能按实例注入） */
export interface TenantDeliveryOutbound {
  sendText(target: string, text: string): Promise<boolean>;
}

/** 租户实例投递入参（2026-12-09：补齐绕过 DeliveryRouter 的观测盲区） */
export interface TenantDeliveryInput {
  /** 实例键（同时作为指标/span 的 channel 名） */
  channelName: string;
  target: string;
  content: DeliveryContent;
  outbound: TenantDeliveryOutbound;
  /** 租户标识；用于 per-instance 串行化，避免不同租户互相排队 */
  ownerKey?: string;
}

/** 投递任务 */
export interface DeliveryTask {
  target: DeliveryTarget;
  content: DeliveryContent;
  mode: DeliveryMode;
  priority: number;
}

/** 投递结果 */
export interface DeliveryResult {
  success: boolean;
  actualFormat: DeliveryFormat;
  error?: string;
  /** 不确定态（可能已送达）：禁止自动重试/人工重投，避免重复发送 */
  ambiguous?: boolean;
  durationMs: number;
  fallbackSteps: DeliveryFormat[];
}

/** 批量投递结果 */
export interface BatchDeliveryResult {
  results: Array<{ channelId: string } & DeliveryResult>;
  totalSuccess: number;
  totalFailed: number;
}

// ─── 通道重连退避（阶段 1.4）───────────────────────────

/** 通道重连的退避重试参数（有界：最多 2 次重试，150ms 起、上限 1s；jitter 由 `withRetry` 内置） */
export const CHANNEL_RECONNECT_RETRY: Partial<RetryConfig> = {
  maxRetries: 2,
  initialDelayMs: 150,
  maxDelayMs: 1000,
};

/**
 * 带**指数退避 + jitter** 的通道重连（阶段 1.4）。
 *
 * 复用项目**标准重试实现** `utils/withRetry`（其 `calculateBackoffDelay` 已含 0–30% jitter，
 * CS01：不另写一套退避）；`connect()` 返回 `false` 视为**可重试失败**（抛 `RetryableError`
 * 触发重试），重试耗尽后抛出 ⇒ 调用方转成 `DeliveryResult{success:false}` ⇒
 * **失败只影响本次投递**，不回退主任务状态。
 */
export async function reconnectWithBackoff(
  connect: () => Promise<boolean>,
  config: Partial<RetryConfig> = CHANNEL_RECONNECT_RETRY
): Promise<boolean> {
  return withRetry(async () => {
    const ok = await connect();
    if (!ok) throw new RetryableError('通道重连返回失败');
    return true;
  }, config);
}

// ─── DeliveryRouter ────────────────────────────────────

/** DeliveryContent → JSON 安全快照（仅失败投递落盘，供人工重投） */
function toDeliveryPayload(content: DeliveryContent): DeliveryPayload {
  if (content.format === 'interactive') {
    return {
      format: 'interactive',
      card: content.card as unknown as Record<string, unknown>,
      fallbackText: content.fallbackText,
    };
  }
  return { format: content.format, content: content.content };
}

export class DeliveryRouter {
  private registry: ChannelRegistry;
  private localOutputFn:
    | ((content: string, target?: DeliveryTarget) => void)
    | null;
  /** Per-channel 串行化锁 */
  private channelLocks = new Map<string, Promise<void>>();

  constructor(registry?: ChannelRegistry) {
    this.registry = registry || channelRegistry;
    this.localOutputFn = null;
  }

  setLocalOutput(fn: (content: string, target?: DeliveryTarget) => void): void {
    this.localOutputFn = fn;
  }

  // ── 公共方法 ──────────────────────────────────────────

  async deliverToOrigin(
    platform: ChannelId,
    conversationId: string,
    content: DeliveryContent
  ): Promise<DeliveryResult> {
    const channel = this.registry.get(platform);
    const target = DeliveryTarget.fromOrigin(platform, conversationId);
    const startedAtMs = Date.now();

    const result = await this._withChannelLock(platform, async () => {
      const check = await this._prepareChannel(channel);
      if (check) return check;

      const otel = getOTelTracing();
      const span = otel.startSpanSafe('delivery.send', {
        'delivery.platform': String(platform),
        'delivery.chatId': target.chatId,
        'delivery.format': content.format,
        'delivery.content_length':
          content.format === 'interactive'
            ? content.fallbackText.length
            : content.content.length,
      });

      const startTime = Date.now();
      try {
        const result = await this._sendWithFallback(
          channel!,
          target.chatId,
          content
        );
        span?.setAttributes({
          'delivery.actualFormat': result.actualFormat,
          'delivery.fallbackSteps': JSON.stringify(result.fallbackSteps),
          'delivery.success': result.success,
          'delivery.durationMs': result.durationMs,
        });
        otel.endSpanSafe(
          span,
          result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR
        );
        recordDeliverySend(String(platform), result.success);
        recordDeliverySendLatency(String(platform), Date.now() - startTime);
        return { ...result, durationMs: Date.now() - startTime };
      } catch (err) {
        otel.recordError(
          span,
          err instanceof Error ? err : new Error(String(err))
        );
        otel.endSpanSafe(span, SpanStatusCode.ERROR);
        recordDeliverySend(String(platform), false);
        recordDeliverySendLatency(String(platform), Date.now() - startTime);
        return {
          success: false,
          actualFormat: 'none',
          error: String(err),
          durationMs: Date.now() - startTime,
          fallbackSteps: [],
        };
      }
    });

    this._traceDelivery(
      String(platform),
      { chatId: target.chatId },
      content,
      result,
      startedAtMs
    );
    return result;
  }

  /**
   * 投递到通道的“主页通道”（2026-12-09，BroadcastTool 统一出站）。
   *
   * 与 `deliverToOrigin` 共用同一投递链（per-channel 锁 / 降级 / OTel / 指标），
   * 仅目标 chatId 取 `channel.homeChannelId`（缺省空串，与旧 `sendToHomeChannel` 同义）。
   */
  async deliverToHome(
    platform: ChannelId,
    content: DeliveryContent
  ): Promise<DeliveryResult> {
    const chatId = this.registry.get(platform)?.homeChannelId ?? '';
    return this.deliverToTarget(new DeliveryTarget(platform, chatId), content);
  }

  /**
   * 话题回复（2026-12-09，BroadcastTool 统一出站）。
   *
   * 文本经 `channel.sendThreadMessage` 发送；不支持话题的通道返回可判定的失败结果。
   * 与其它投递共用 per-channel 锁、OTel span 与投递指标。
   */
  async deliverToThread(
    platform: ChannelId,
    threadId: string,
    content: DeliveryContent
  ): Promise<DeliveryResult> {
    const channel = this.registry.get(platform);
    const startedAtMs = Date.now();
    const result = await this._withChannelLock(platform, async () => {
      const check = await this._prepareChannel(channel);
      if (check) return check;
      if (!channel || !channel.sendThreadMessage) {
        return {
          success: false,
          actualFormat: 'none',
          error: '通道不支持话题回复',
          durationMs: 0,
          fallbackSteps: [],
        };
      }

      const otel = getOTelTracing();
      const span = otel.startSpanSafe('delivery.send', {
        'delivery.platform': String(platform),
        'delivery.threadId': threadId,
        'delivery.format': content.format,
      });
      const startTime = Date.now();
      try {
        const text =
          content.format === 'interactive'
            ? content.fallbackText
            : content.content;
        const ok = await channel.sendThreadMessage(
          channel.homeChannelId || '',
          threadId,
          text
        );
        span?.setAttributes({ 'delivery.success': ok });
        otel.endSpanSafe(span, ok ? SpanStatusCode.OK : SpanStatusCode.ERROR);
        recordDeliverySend(String(platform), ok);
        recordDeliverySendLatency(String(platform), Date.now() - startTime);
        return {
          success: ok,
          actualFormat:
            content.format === 'interactive' ? 'text' : content.format,
          durationMs: Date.now() - startTime,
          fallbackSteps: [],
        };
      } catch (err) {
        otel.recordError(
          span,
          err instanceof Error ? err : new Error(String(err))
        );
        otel.endSpanSafe(span, SpanStatusCode.ERROR);
        recordDeliverySend(String(platform), false);
        recordDeliverySendLatency(String(platform), Date.now() - startTime);
        return {
          success: false,
          actualFormat: 'none',
          error: String(err),
          durationMs: Date.now() - startTime,
          fallbackSteps: [],
        };
      }
    });

    this._traceDelivery(
      String(platform),
      { threadId },
      content,
      result,
      startedAtMs
    );
    return result;
  }

  /**
   * 租户实例投递（2026-12-09）。
   *
   * 租户实例不进 registry（按 name 反查会串租户），因此不能走 `deliverToOrigin`；
   * 本方法按**注入的 outbound** 发送，但补齐与主链路一致的观测与隔离：
   * per-instance 串行化（ownerKey + channelName）、OTel span、投递指标。
   * 仅支持文本（租户路径原本就是 `sendText`）。
   */
  async deliverTenant(input: TenantDeliveryInput): Promise<DeliveryResult> {
    const lockKey = input.ownerKey
      ? `${input.ownerKey}:${input.channelName}`
      : input.channelName;
    const startedAtMs = Date.now();
    const result = await this._withChannelLock(lockKey, async () => {
      const otel = getOTelTracing();
      const span = otel.startSpanSafe('delivery.send', {
        'delivery.platform': input.channelName,
        'delivery.chatId': input.target,
        'delivery.format': input.content.format,
        'delivery.tenant': 'true',
      });
      const startTime = Date.now();
      try {
        const text =
          input.content.format === 'interactive'
            ? input.content.fallbackText
            : input.content.content;
        const ok = await input.outbound.sendText(input.target, text);
        span?.setAttributes({ 'delivery.success': ok });
        otel.endSpanSafe(span, ok ? SpanStatusCode.OK : SpanStatusCode.ERROR);
        recordDeliverySend(input.channelName, ok);
        recordDeliverySendLatency(input.channelName, Date.now() - startTime);
        return {
          success: ok,
          actualFormat:
            input.content.format === 'interactive'
              ? 'text'
              : input.content.format,
          durationMs: Date.now() - startTime,
          fallbackSteps: [],
        };
      } catch (err) {
        otel.recordError(
          span,
          err instanceof Error ? err : new Error(String(err))
        );
        otel.endSpanSafe(span, SpanStatusCode.ERROR);
        recordDeliverySend(input.channelName, false);
        recordDeliverySendLatency(input.channelName, Date.now() - startTime);
        return {
          success: false,
          actualFormat: 'none',
          error: String(err),
          durationMs: Date.now() - startTime,
          fallbackSteps: [],
        };
      }
    });

    this._traceDelivery(
      input.channelName,
      { chatId: input.target, ownerKey: input.ownerKey },
      input.content,
      result,
      startedAtMs
    );
    return result;
  }

  async deliverLocal(content: DeliveryContent): Promise<DeliveryResult> {
    const text =
      content.format === 'interactive' ? content.fallbackText : content.content;

    if (this.localOutputFn) {
      this.localOutputFn(text);
    } else {
      logger.info(`[LOCAL] ${text}`);
    }

    return {
      success: true,
      actualFormat: content.format === 'interactive' ? 'text' : content.format,
      durationMs: 0,
      fallbackSteps: [],
    };
  }

  async deliverToTarget(
    target: DeliveryTarget,
    content: DeliveryContent
  ): Promise<DeliveryResult> {
    const channel = this.registry.get(target.platform);
    const startedAtMs = Date.now();

    const result = await this._withChannelLock(target.platform, async () => {
      const check = await this._prepareChannel(channel);
      if (check) return check;

      const otel = getOTelTracing();
      const span = otel.startSpanSafe('delivery.send', {
        'delivery.platform': String(target.platform),
        'delivery.chatId': target.chatId,
        'delivery.format': content.format,
      });
      const startTime = Date.now();

      try {
        const result = await this._sendWithFallback(
          channel!,
          target.chatId,
          content
        );
        // 2026-12-09：durationMs 原样透传 `_sendWithFallback` 的 0 ⇒ span/轨迹/统计恒为 0。
        // 与 deliverToOrigin 同口径，按本次投递实际耗时覆盖。
        const durationMs = Date.now() - startTime;
        span?.setAttributes({
          'delivery.actualFormat': result.actualFormat,
          'delivery.fallbackSteps': JSON.stringify(result.fallbackSteps),
          'delivery.success': result.success,
          'delivery.durationMs': durationMs,
        });
        otel.endSpanSafe(
          span,
          result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR
        );
        recordDeliverySend(String(target.platform), result.success);
        recordDeliverySendLatency(String(target.platform), durationMs);
        return { ...result, durationMs };
      } catch (err) {
        const durationMs = Date.now() - startTime;
        otel.recordError(
          span,
          err instanceof Error ? err : new Error(String(err))
        );
        otel.endSpanSafe(span, SpanStatusCode.ERROR);
        recordDeliverySend(String(target.platform), false);
        recordDeliverySendLatency(String(target.platform), durationMs);
        return {
          success: false,
          actualFormat: 'none',
          error: String(err),
          durationMs,
          fallbackSteps: [],
        };
      }
    });

    this._traceDelivery(
      String(target.platform),
      { chatId: target.chatId },
      content,
      result,
      startedAtMs
    );
    return result;
  }

  async broadcast(content: DeliveryContent): Promise<BatchDeliveryResult> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('delivery.broadcast', {
      'delivery.format': content.format,
    });

    const enabledChannels = this.registry.getEnabled();
    const results: BatchDeliveryResult['results'] = [];
    let totalSuccess = 0;
    let totalFailed = 0;

    for (const ch of enabledChannels) {
      // 2026-12-09：与旧 `ChannelRegistry.broadcast()` 同义 —— 目标 chatId 为空串
      // （各通道按“主页/默认频道”解释），而不是字面量 'broadcast'。
      const target = new DeliveryTarget(ch.name as ChannelId, '');
      const result = await this.deliverToTarget(target, content);
      results.push({ channelId: ch.name, ...result });
      if (result.success) totalSuccess++;
      else totalFailed++;
    }

    span?.setAttributes({
      'delivery.channelCount': enabledChannels.length,
      'delivery.totalSuccess': totalSuccess,
      'delivery.totalFailed': totalFailed,
    });
    recordBroadcast();
    otel.endSpanSafe(span, SpanStatusCode.OK);

    return { results, totalSuccess, totalFailed };
  }

  async deliverBatch(tasks: DeliveryTask[]): Promise<BatchDeliveryResult> {
    const sortedTasks = [...tasks].sort((a, b) => b.priority - a.priority);
    const results: BatchDeliveryResult['results'] = [];
    let totalSuccess = 0;
    let totalFailed = 0;

    for (const task of sortedTasks) {
      if (task.mode === 'local') {
        const result = await this.deliverLocal(task.content);
        results.push({ channelId: 'local', ...result });
        if (result.success) totalSuccess++;
        else totalFailed++;
      } else {
        const result = await this.deliverToTarget(task.target, task.content);
        results.push({
          channelId: String(task.target.platform),
          ...result,
        });
        if (result.success) totalSuccess++;
        else totalFailed++;
      }
    }

    return { results, totalSuccess, totalFailed };
  }

  async route(
    platform: ChannelId,
    conversationId: string,
    content: DeliveryContent,
    explicitTarget?: DeliveryTarget
  ): Promise<DeliveryResult> {
    if (explicitTarget) {
      return this.deliverToTarget(explicitTarget, content);
    }
    return this.deliverToOrigin(platform, conversationId, content);
  }

  isPlatformAvailable(platform: ChannelId): boolean {
    const channel = this.registry.get(platform);
    return !!channel && channel.enabled;
  }

  getAvailablePlatforms(): ChannelId[] {
    return this.registry.getEnabled().map((ch) => ch.name as ChannelId);
  }

  // ── 私有方法 ──────────────────────────────────────────

  /** 前置检查：channel enabled + connected */
  private _checkChannel(
    channel: ChannelInterface | undefined
  ): DeliveryResult | null {
    if (!channel) {
      return {
        success: false,
        actualFormat: 'none',
        error: '通道未注册',
        durationMs: 0,
        fallbackSteps: [],
      };
    }
    if (!channel.enabled) {
      return {
        success: false,
        actualFormat: 'none',
        error: '通道已禁用',
        durationMs: 0,
        fallbackSteps: [],
      };
    }
    if (!channel.connected) {
      return {
        success: false,
        actualFormat: 'none',
        error: '通道未连接',
        durationMs: 0,
        fallbackSteps: [],
      };
    }
    return null;
  }

  /**
   * 投递前准备：检查 + 自动重连（P2-4 / 4.13；阶段 1.4 加**退避重试**）
   * 未连接通道尝试重连，成功则继续投递，避免"未连接即失败丢消息"。
   */
  private async _prepareChannel(
    channel: ChannelInterface | undefined
  ): Promise<DeliveryResult | null> {
    const check = this._checkChannel(channel);
    if (!check) return null; // 检查通过

    if (check.error === '通道未连接' && channel) {
      // 2026-12-09：自动重连此前无 span（只有失败结果），补 umbrella span 观察退避重试整体耗时
      const otel = getOTelTracing();
      const span = otel.startSpanSafe('channel.reconnect', {
        'channel.name': String(channel.name),
      });
      try {
        await reconnectWithBackoff(() => channel.connect());
        otel.endSpanSafe(span, SpanStatusCode.OK);
        return null; // 重连成功，继续投递
      } catch (err) {
        otel.endSpanSafe(
          span,
          SpanStatusCode.ERROR,
          err instanceof Error ? err.message : String(err)
        );
        return {
          ...check,
          error: `自动重连失败（已按退避重试）: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    return check;
  }

  /**
   * 终态投递轨迹（P2，2026-12-09）：成功/失败都落盘，失败同时落死信。
   *
   * fire-and-forget（`persistDeliveryTrace` 内部只 `logger.warn`），
   * **不得**改变投递返回结果，也不得阻塞主流程。
   */
  private _traceDelivery(
    channel: string,
    target: { chatId?: string; threadId?: string; ownerKey?: string },
    content: DeliveryContent,
    result: DeliveryResult,
    startedAtMs: number
  ): void {
    persistDeliveryTrace({
      channel,
      chatId: target.chatId,
      threadId: target.threadId,
      ownerKey: target.ownerKey,
      format: content.format,
      actualFormat: result.actualFormat,
      status: result.success
        ? DELIVERY_TRACE_STATUS.success
        : DELIVERY_TRACE_STATUS.failed,
      error: result.error,
      ambiguous: result.ambiguous,
      durationMs: result.durationMs,
      fallbackSteps: result.fallbackSteps,
      startedAtMs,
      finishedAtMs: Date.now(),
      contentPreview:
        content.format === 'interactive'
          ? content.fallbackText
          : content.content,
      payload: result.success ? undefined : toDeliveryPayload(content),
    });
  }

  /** Per-channel 串行化：确保同一 channel 的消息按序发送 */
  private async _withChannelLock(
    channelId: string,
    fn: () => Promise<DeliveryResult>
  ): Promise<DeliveryResult> {
    const prev = (this.channelLocks.get(channelId) ?? Promise.resolve()).catch(
      () => {}
    );
    let releaseLock!: () => void;
    const nextLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const task = prev.then(fn).finally(releaseLock);
    this.channelLocks.set(channelId, nextLock);

    return task;
  }

  /** 递归降级发送 */
  private async _sendWithFallback(
    channel: ChannelInterface,
    target: string,
    content: DeliveryContent,
    fallbackSteps: DeliveryFormat[] = [],
    support?: DeliveryFormatSupport
  ): Promise<DeliveryResult> {
    // 阶段 1.2：降级链**声明驱动** —— 支持位从通道声明派生一次（缺省 true ⇒ 行为不变）
    const sup = support ?? this._formatSupport(channel);
    const result = await this._trySendFormat(
      channel,
      target,
      content,
      fallbackSteps
    );
    if (result) return result;

    const nextFormat = this._nextLowerFormat(content.format, sup);
    if (!nextFormat) {
      return {
        success: false,
        actualFormat: content.format,
        durationMs: 0,
        fallbackSteps,
      };
    }

    this._emitFallbackEvent(content.format, nextFormat);
    const converted = this._convertToFormat(content, nextFormat);
    return this._sendWithFallback(
      channel,
      target,
      converted,
      [...fallbackSteps, nextFormat],
      sup
    );
  }

  /**
   * 从通道**声明**推导降级支持（阶段 1.2）。
   *
   * 缺省 **true** ⇒ 保留既有"逐级尝试、失败再降级"语义（**零行为变更**，防回归）；
   * 仅当通道**明确声明不支持**时才跳级：
   * - `interactive` ← `channel.capabilities.interactive`
   * - `markdown`    ← `channel.meta.markdownCapable`
   *
   * B-2（2026-10-18）：只读**顶层投影字段**（`ChannelInterface.capabilities/meta`），
   * 不再穿透 `plugin.capabilities/meta`（消除第二处需同步维护的位置）。
   */
  private _formatSupport(channel: ChannelInterface): DeliveryFormatSupport {
    return {
      interactive: channel.capabilities?.interactive !== false,
      markdown: channel.meta?.markdownCapable !== false,
    };
  }

  /** 尝试当前格式发送，成功返回结果，不支持/失败返回 null */
  private async _trySendFormat(
    channel: ChannelInterface,
    target: string,
    content: DeliveryContent,
    steps: DeliveryFormat[]
  ): Promise<DeliveryResult | null> {
    // DEEP-8：每个格式分支都用 try/catch 包裹，发送方法抛异常时降级而非冒泡
    switch (content.format) {
      case 'interactive': {
        if (typeof channel.plugin?.outbound?.sendInteractive !== 'function')
          return null;
        try {
          const ok = await channel.plugin.outbound.sendInteractive(
            target,
            content.fallbackText,
            content.card as unknown as Record<string, unknown>
          );
          if (!ok) return null;
          return {
            success: true,
            actualFormat: 'interactive',
            durationMs: 0,
            fallbackSteps: steps,
          };
        } catch (err) {
          // N10：不确定态（超时/重置）可能已送达 ⇒ 停止降级，避免换格式再发一遍
          const cls = classifyOutboundError(err);
          logger.warning('interactive 发送异常', {
            channel: channel.name,
            target,
            errorKind: cls.kind,
            errorCode: cls.code,
            error: String(err),
          });
          if (cls.kind === 'ambiguous') {
            return {
              success: false,
              actualFormat: 'interactive',
              ambiguous: true,
              error: `消息可能已送达（${cls.code ?? cls.kind}），已停止降级以避免重复发送`,
              durationMs: 0,
              fallbackSteps: steps,
            };
          }
          return null;
        }
      }
      case 'markdown': {
        if (typeof channel.plugin?.outbound?.sendMarkdown !== 'function')
          return null;
        try {
          const ok = await channel.plugin.outbound.sendMarkdown(
            target,
            content.content
          );
          if (!ok) return null;
          return {
            success: true,
            actualFormat: 'markdown',
            durationMs: 0,
            fallbackSteps: steps,
          };
        } catch (err) {
          // N10：同 interactive —— 不确定态停止降级
          const cls = classifyOutboundError(err);
          logger.warning('markdown 发送异常', {
            channel: channel.name,
            target,
            errorKind: cls.kind,
            errorCode: cls.code,
            error: String(err),
          });
          if (cls.kind === 'ambiguous') {
            return {
              success: false,
              actualFormat: 'markdown',
              ambiguous: true,
              error: `消息可能已送达（${cls.code ?? cls.kind}），已停止降级以避免重复发送`,
              durationMs: 0,
              fallbackSteps: steps,
            };
          }
          return null;
        }
      }
      case 'text': {
        if (typeof channel.plugin?.outbound?.sendText !== 'function')
          return null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const ok = await channel.plugin.outbound.sendText(
              target,
              content.content
            );
            if (ok)
              return {
                success: true,
                actualFormat: 'text',
                durationMs: 0,
                fallbackSteps: steps,
              };
          } catch (err) {
            // N10（2026-10-19）：不确定态（超时/连接重置）**不得自动重试** ——
            // 请求可能已被服务端接收，重试会把同一条消息发两遍。
            const cls = classifyOutboundError(err);
            logger.warning('text 发送异常', {
              channel: channel.name,
              target,
              attempt,
              errorKind: cls.kind,
              errorCode: cls.code,
              error: String(err),
            });
            if (!cls.retryable) {
              return {
                success: false,
                actualFormat: 'text',
                ambiguous: true,
                error: `消息可能已送达（${cls.code ?? cls.kind}），已停止重试以避免重复发送`,
                durationMs: 0,
                fallbackSteps: steps,
              };
            }
          }
          if (attempt === 0) await new Promise((r) => setTimeout(r, 100));
        }
        return null;
      }
      default: {
        // TypeScript exhaustive check：确保所有 DeliveryFormat 成员都有处理
        const _exhaustive: never = content;
        throw new Error(`Unexpected format: ${String(_exhaustive)}`);
      }
    }
  }

  private _nextLowerFormat(
    f: DeliveryFormat,
    support?: DeliveryFormatSupport
  ): DeliveryFormat | null {
    // 阶段 1.2：跳过通道**声明不支持**的格式（`support` 缺省 = 全支持 ⇒ 与既有逐级尝试等价）
    const candidates = resolveDeliveryFallbacks(
      f as DeliveryFormatName,
      support ?? { interactive: true, markdown: true }
    );
    return (candidates[0] as DeliveryFormat | undefined) ?? null;
  }

  private _convertToFormat(
    content: DeliveryContent,
    targetFmt: DeliveryFormat
  ): DeliveryContent {
    if (content.format === 'interactive') {
      switch (targetFmt) {
        case 'markdown':
          return {
            format: 'markdown',
            content: interactiveToMarkdown(content.card, content.fallbackText),
          };
        case 'text':
          return { format: 'text', content: content.fallbackText };
        default:
          throw new Error(
            `Unsupported target format for interactive: ${targetFmt}`
          );
      }
    }
    if (content.format === 'markdown' && targetFmt === 'text') {
      return { format: 'text', content: markdownToText(content.content) };
    }
    return content;
  }

  private _emitFallbackEvent(
    fromFormat: DeliveryFormat,
    toFormat: DeliveryFormat
  ): void {
    try {
      const otel = getOTelTracing();
      const span = otel.getActiveSpan();
      span?.addEvent('fallback', {
        from: fromFormat,
        to: toFormat,
      });
    } catch {
      // OTel 不可用时静默跳过
    }
  }
}

// ─── 全局实例 ──────────────────────────────────────────

let globalDeliveryRouter: DeliveryRouter | null = null;

export function getDeliveryRouter(registry?: ChannelRegistry): DeliveryRouter {
  if (!globalDeliveryRouter) {
    globalDeliveryRouter = new DeliveryRouter(registry);
  }
  return globalDeliveryRouter;
}

export function resetDeliveryRouter(): void {
  globalDeliveryRouter = null;
}
