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

describe('SessionSpanTracer 引用隔离', () => {
  it('外部修改入参 attributes / 返回 context / 读取记录不污染内部状态', () => {
    const tracer = new SessionSpanTracer();
    const attrs = { model: 'm1' };
    const ctx = tracer.startSpan('op', attrs);
    const originalSpanId = ctx.spanId;
    const originalTraceId = ctx.traceId;

    attrs.model = 'hacked';
    expect(tracer.getAllSpans()[0].attributes.model).toBe('m1');

    tracer.addEvent(ctx, 'evt', { a: 1 });
    const snap = tracer.getAllSpans()[0];
    snap.status = 'error';
    snap.attributes.model = 'mutated';
    snap.events[0]!.attributes!.a = 99;
    expect(tracer.getStats().error).toBe(0);
    expect(tracer.getAllSpans()[0].attributes.model).toBe('m1');
    expect(tracer.getAllSpans()[0].events[0]?.attributes?.a).toBe(1);

    const activeView = tracer.getActiveSpans()[0];
    activeView.name = 'mutated-active';
    expect(tracer.getAllSpans()[0].name).toBe('op');

    ctx.spanId = 'tampered';
    ctx.traceId = 'tampered-trace';
    expect(tracer.getAllSpans()[0].context.spanId).toBe(originalSpanId);
    expect(tracer.getAllSpans()[0].context.traceId).toBe(originalTraceId);

    tracer.endSpan(tracer.getAllSpans()[0].context);
    expect(tracer.getActiveSpans()).toHaveLength(0);
  });
});

describe('SessionSpanTracer maxSpans 边界', () => {
  it('NaN 和小数 maxSpans 被归一化，spans 与 activeSpans 同步裁剪', () => {
    const nanTracer = new SessionSpanTracer(Number.NaN);
    for (let i = 0; i < 5; i++) nanTracer.startSpan(`n${i}`);
    expect(nanTracer.getAllSpans()).toEqual([]);
    expect(nanTracer.getActiveSpans()).toEqual([]);
    expect(nanTracer.getStats()).toMatchObject({ total: 0, active: 0 });

    const fracTracer = new SessionSpanTracer(1.5);
    fracTracer.startSpan('a');
    fracTracer.startSpan('b');
    expect(fracTracer.getAllSpans().map((s) => s.name)).toEqual(['b']);
    expect(fracTracer.getActiveSpans().map((s) => s.name)).toEqual(['b']);
    expect(fracTracer.getStats()).toMatchObject({ total: 1, active: 1 });
  });
});
