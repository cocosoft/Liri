// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OTelTracing.withSpan 生命周期契约（P0-1，2026-12-09）
 *
 * 统一包装器必须：成功/异常都结束 span；异常原样重抛；不泄漏 activeSpans。
 */
import { describe, expect, it } from 'bun:test';
import { INVALID_SPAN_CONTEXT } from '@opentelemetry/api';
import {
  getOTelTracing,
  OTelTracing,
} from '@openliri/infra/monitoring/otel/OTelTracing';

describe('OTelTracing.withSpan', () => {
  it('成功路径：返回结果且 span 已结束', async () => {
    const otel = getOTelTracing();
    const before = otel.getActiveSpans().size;

    const value = await otel.withSpan(
      'test.withSpan.ok',
      { 'test.case': 'ok' },
      async (span) => {
        expect(span).toBeDefined();
        span?.setAttribute('test.attr', 1);
        return 42;
      }
    );

    expect(value).toBe(42);
    expect(otel.getActiveSpans().size).toBe(before);
  });

  it('异常路径：重抛且 span 已结束', async () => {
    const otel = getOTelTracing();
    const before = otel.getActiveSpans().size;

    await expect(
      otel.withSpan('test.withSpan.fail', undefined, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(otel.getActiveSpans().size).toBe(before);
  });
});

describe('OTelTracing activeSpans 容量与存活审计（P0-2）', () => {
  it('超过容量上限后不再登记（span 仍可正常结束）', () => {
    const tracing = new OTelTracing({
      serviceName: 'test-capacity',
      serviceVersion: '1',
      // 无 SDK 时 noop span 的 spanId 相同，故用上限 1 验证“只登记一个、其余拒绝”
      maxActiveSpans: 1,
      staleAuditIntervalMs: 0,
    });

    const spans = [tracing.startSpan('a'), tracing.startSpan('b')];
    expect(tracing.getActiveSpanCount()).toBe(1);

    for (const span of spans) tracing.endSpan(span);
    expect(tracing.getActiveSpanCount()).toBe(0);
  });

  it('存活超过阈值的 span 可被审计命中；结束后不再命中', () => {
    const tracing = new OTelTracing({
      serviceName: 'test-stale',
      serviceVersion: '1',
      staleSpanMs: 1000,
      staleAuditIntervalMs: 0,
    });

    const span = tracing.startSpan('slow-span');
    expect(tracing.auditStaleSpans(Date.now() + 2000)).toBe(1);

    tracing.endSpan(span);
    expect(tracing.auditStaleSpans(Date.now() + 2000)).toBe(0);
  });
});

describe('OTelTracing.startSpanOrNoop（结构性长生命周期 span）', () => {
  function makeTracing(): OTelTracing {
    return new OTelTracing({
      serviceName: 'test-or-noop',
      serviceVersion: '1',
      staleAuditIntervalMs: 0,
    });
  }

  it('正常路径：返回可安全结束的 span', () => {
    const tracing = makeTracing();
    const span = tracing.startSpanOrNoop('test.orNoop.ok');

    expect(span).toBeDefined();
    expect(() => span.end()).not.toThrow();
  });

  it('降级路径：startSpanSafe 返回 undefined ⇒ 返回非录制 span（全零 traceId）', () => {
    const tracing = makeTracing();
    tracing.startSpanSafe = () => undefined;

    const span = tracing.startSpanOrNoop('test.orNoop.fallback');

    expect(span).toBeDefined();
    expect(span.spanContext().traceId).toBe(INVALID_SPAN_CONTEXT.traceId);
    expect(() => span.end()).not.toThrow();
    expect(tracing.getActiveSpanCount()).toBe(0);
  });
});
