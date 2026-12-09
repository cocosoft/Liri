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
 * 死信重投（出站监视 P4，2026-12-09）
 *
 * 安全边界（全部为硬拒绝，不"尽量尝试"）：
 * - **无内容快照**（历史死信）⇒ 不重投（只有 ≤200 字预览，重投等于发错内容）；
 * - **不确定态**（原投递可能已送达）⇒ 不重投（会重复发送）；
 * - **租户实例**（未进 registry，无法按实例重建 outbound）⇒ 不重投；
 * - **已重投/并发中** ⇒ 以 `channel_delivery_replays` 主键原子占位，拒绝第二次；
 * - 发送失败 ⇒ 释放占位，允许人工再次尝试。
 */
import { DeliveryRouter } from '../DeliveryRouter';
import type { DeliveryContent } from '../DeliveryRouter';
import { DeliveryTarget } from '../DeliveryTarget';
import type { ChannelId } from '../types/IChannel';
import type { InteractiveCard } from '../types/IChannel';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  getDeliveryTraceStore,
  resolveReplayability,
  type DeliveryPayload,
  type DeliveryTraceStore,
} from './DeliveryTraceStore';

export type DeliveryReplayErrorCode =
  | 'not_found'
  | 'no_payload'
  | 'ambiguous'
  | 'tenant_unsupported'
  | 'already_replayed'
  | 'in_progress'
  | 'send_failed';

export interface DeliveryReplayOutcome {
  ok: boolean;
  code?: DeliveryReplayErrorCode;
  message?: string;
  replayedAtMs?: number;
}

function failure(
  code: DeliveryReplayErrorCode,
  message: string
): DeliveryReplayOutcome {
  return { ok: false, code, message };
}

/** 将落盘快照还原为投递内容（交互卡片按同一形状还原） */
function toDeliveryContent(payload: DeliveryPayload): DeliveryContent {
  if (payload.format === 'interactive') {
    return {
      format: 'interactive',
      card: payload.card as unknown as InteractiveCard,
      fallbackText: payload.fallbackText,
    };
  }
  if (payload.format === 'markdown') {
    return { format: 'markdown', content: payload.content };
  }
  return { format: 'text', content: payload.content };
}

/**
 * 重投一条死信。
 *
 * @param deliveryId 原投递 ID（死信主键）
 * @param router 投递路由器（组合根注入，测试可传 fake）
 * @param store 轨迹存储（缺省单例）
 * @param now 时钟（测试注入）
 */
export async function replayDeadLetter(
  deliveryId: string,
  router: DeliveryRouter,
  store: DeliveryTraceStore = getDeliveryTraceStore(),
  now: () => number = () => Date.now()
): Promise<DeliveryReplayOutcome> {
  // 2026-12-09：重投是新写操作，补 OTel span（此前完全不可观测）。
  const otel = getOTelTracing();
  const span = otel.startSpan('delivery.replay', {
    'delivery.id': deliveryId,
  });
  const done = (
    status: SpanStatusCode,
    resultCode: string,
    message?: string
  ): void => {
    span.setAttribute('delivery.replay.result', resultCode);
    if (message) {
      span.setAttribute('delivery.replay.error', message.slice(0, 200));
    }
    otel.endSpan(span, status);
  };

  const trace = await store.findTrace(deliveryId);
  if (!trace) {
    done(SpanStatusCode.ERROR, 'not_found');
    return failure('not_found', '死信不存在（可能已按保留策略清理）');
  }
  span.setAttribute('delivery.channel', trace.channel);
  if (trace.ownerKey) {
    span.setAttribute('delivery.tenant', trace.ownerKey);
  }

  const replayedAtMs = await store.getReplayTime(deliveryId);
  const payloadInfo = await store.getPayload(deliveryId);
  const replayability = resolveReplayability({
    ownerKey: trace.ownerKey,
    replayedAtMs,
    hasPayload: payloadInfo !== undefined,
    ambiguous: payloadInfo?.ambiguous ?? false,
  });
  if (!replayability.replayable) {
    const reason = replayability.reason ?? 'no_payload';
    done(SpanStatusCode.OK, reason);
    switch (replayability.reason) {
      case 'already_replayed':
        return failure('already_replayed', '该死信已重投，请勿重复操作');
      case 'no_payload':
        return failure(
          'no_payload',
          '该死信没有内容快照（历史数据），无法重投'
        );
      case 'ambiguous':
        return failure('ambiguous', '消息可能已送达，禁止重投以避免重复发送');
      case 'tenant_unsupported':
        return failure('tenant_unsupported', '租户实例投递不支持重投');
      default:
        return failure('no_payload', '该死信当前不可重投');
    }
  }

  // 原子占位：并发/重复请求只有第一个能进入发送
  const claimedAtMs = now();
  if (!(await store.claimReplay(deliveryId, claimedAtMs))) {
    done(SpanStatusCode.OK, 'in_progress');
    return failure('in_progress', '该死信正在重投中或已重投');
  }

  const content = toDeliveryContent(payloadInfo!.payload);
  const platform = trace.channel as ChannelId;

  try {
    const result = trace.threadId
      ? await router.deliverToThread(platform, trace.threadId, content)
      : await router.deliverToTarget(
          new DeliveryTarget(platform, trace.chatId ?? ''),
          content
        );

    if (!result.success) {
      await store.releaseReplay(deliveryId);
      done(SpanStatusCode.ERROR, 'send_failed', result.error ?? undefined);
      return failure('send_failed', result.error ?? '重投发送失败');
    }

    const replayedAt = now();
    await store.completeReplay(deliveryId, replayedAt);
    span.setAttribute('delivery.replay.replayed_at', replayedAt);
    done(SpanStatusCode.OK, 'replayed');
    return { ok: true, replayedAtMs: replayedAt };
  } catch (err) {
    await store.releaseReplay(deliveryId);
    done(SpanStatusCode.ERROR, 'send_failed', String(err));
    return failure('send_failed', String(err));
  }
}
