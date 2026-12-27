import { describe, expect, it } from 'bun:test';

import { SessionSpanTracer } from '../src/core/SessionSpanTracer';

describe('SessionSpanTracer 环形上限与活跃表一致性', () => {
  it('裁剪最旧 Span 时同步从 activeSpans 移除', () => {
    const tracer = new SessionSpanTracer(2);
    const oldest = tracer.startSpan('a');
    tracer.startSpan('b');
    tracer.startSpan('c');

    expect(tracer.getAllSpans().map((s) => s.name)).toEqual(['b', 'c']);
    expect(tracer.getActiveSpans().map((s) => s.name)).toEqual(['b', 'c']);
    expect(tracer.getStats()).toMatchObject({ total: 2, active: 2 });
    expect(
      tracer
        .getActiveSpans()
        .some((s) => s.context.spanId === oldest.spanId)
    ).toBe(false);
  });

  it('被裁剪旧 Span 的 endSpan 无害，剩余活跃 Span 仍可正常结束', () => {
    const tracer = new SessionSpanTracer(2);
    const oldest = tracer.startSpan('a');
    tracer.startSpan('b');
    const newest = tracer.startSpan('c');

    tracer.endSpan(oldest);
    expect(tracer.getActiveSpans().map((s) => s.name)).toEqual(['b', 'c']);

    tracer.endSpan(newest);
    expect(tracer.getActiveSpans().map((s) => s.name)).toEqual(['b']);
    const ended = tracer
      .getAllSpans()
      .find((s) => s.context.spanId === newest.spanId);
    expect(ended?.endTime).not.toBeNull();
  });

  it('maxSpans=0 时不保留任何记录', () => {
    const tracer = new SessionSpanTracer(0);
    tracer.startSpan('x');

    expect(tracer.getAllSpans()).toEqual([]);
    expect(tracer.getActiveSpans()).toEqual([]);
    expect(tracer.getStats()).toMatchObject({ total: 0, active: 0 });
  });
});
