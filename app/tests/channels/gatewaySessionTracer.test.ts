// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GatewaySessionTracer 的 OTel 桥接契约
 *
 * 覆盖（2026-12-09 修复项）：
 * - 入站 span 是**真实 OTel span**（创建后进入活跃表），`endInboundTrace` 后结束；
 * - 错误收尾把记录标记为 error；
 * - `traceAgentPhase` / `traceToolPhase` 不再新建悬空子 span（只返回父上下文）。
 */
import { describe, expect, it } from 'bun:test';
import { GatewaySessionTracer } from '@modules/channels';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import type {
  ChannelId,
  MessageContext,
} from '@modules/channels/types/IChannel';

function makeMessage(channelId: ChannelId): MessageContext {
  return {
    channelId,
    senderId: 'sender-1',
    conversationId: 'room-1',
    messageId: `msg-${Date.now()}`,
    messageType: 'text',
    content: 'hello',
    timestamp: Date.now(),
    isDirectMessage: true,
    rawPayload: {},
  };
}

describe('GatewaySessionTracer → OTel', () => {
  it('入站 span 真实创建并可结束', () => {
    const tracer = new GatewaySessionTracer();
    const { spanContext } = tracer.traceInbound(makeMessage('webhook'), 5);

    expect(spanContext.isSampled).toBe(true);
    const active = getOTelTracing().getActiveSpans();
    expect(active.has(spanContext.spanId)).toBe(true);

    tracer.endInboundTrace(spanContext);

    expect(getOTelTracing().getActiveSpans().has(spanContext.spanId)).toBe(
      false
    );
    const record = tracer
      .getRecords()
      .find((r) => r.spanId === spanContext.spanId);
    expect(record?.endTime).not.toBeNull();
    expect(record?.status).toBe('ok');
  });

  it('错误收尾标记 error', () => {
    const tracer = new GatewaySessionTracer();
    const { spanContext } = tracer.traceInbound(makeMessage('webhook'), 5);

    tracer.endInboundTrace(spanContext, 'boom');

    const record = tracer
      .getRecords()
      .find((r) => r.spanId === spanContext.spanId);
    expect(record?.status).toBe('error');
    expect(record?.error).toBe('boom');
    expect(getOTelTracing().getActiveSpans().has(spanContext.spanId)).toBe(
      false
    );
  });

  it('agent/tool 阶段不再产生悬空 span', () => {
    const tracer = new GatewaySessionTracer();
    const { spanContext } = tracer.traceInbound(makeMessage('webhook'), 5);
    const before = getOTelTracing().getActiveSpans().size;

    expect(tracer.traceAgentPhase(spanContext, 'm-1')).toBe(spanContext);
    expect(tracer.traceToolPhase(spanContext, 'read')).toBe(spanContext);
    expect(getOTelTracing().getActiveSpans().size).toBe(before);

    tracer.endInboundTrace(spanContext);
  });

  it('出站阶段记录 outbound（挂到入站 span 下）', () => {
    const tracer = new GatewaySessionTracer();
    const { spanContext } = tracer.traceInbound(makeMessage('webhook'), 5);

    tracer.traceOutbound(spanContext, 'webhook', 12);

    const outbound = tracer
      .getRecords()
      .find((r) => r.phase === 'outbound' && r.traceId === spanContext.traceId);
    expect(outbound?.contentLength).toBe(12);
    expect(outbound?.status).toBe('ok');

    tracer.endInboundTrace(spanContext);
  });
});
