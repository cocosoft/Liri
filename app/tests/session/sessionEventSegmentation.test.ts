import { describe, expect, test } from 'bun:test';
import {
  generateLegalSessionEvents,
  verifyGeneratedSessionEvents,
} from '@modules/session/kernel/SessionEventGenerator';
import {
  computeCanonicalSessionDigest,
  type CanonicalSessionDigest,
} from '@modules/session/kernel/SessionCanonicalDigest';
import {
  bisectFirstDivergentEventSegment,
  segmentSessionEvents,
  summarizeSessionEventSegments,
  type SegmentableEvent,
} from '@modules/session/kernel/SessionEventSegmentation';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';

function digestFor(
  events: readonly SegmentableEvent[]
): CanonicalSessionDigest {
  const messages = deriveSessionSurface(events as never).messages;
  const lastSeq = events.length ? events[events.length - 1]!.seq : 0;
  return computeCanonicalSessionDigest({
    sessionId: 'seg-session',
    generation: 1,
    lastSeq,
    eventCount: events.length,
    messages: messages as unknown as Array<{ role: string }>,
  });
}

describe('Phase C 事件分段与回合前缀二分', () => {
  test('分段覆盖 turn/compaction；按段前缀二分定位首个分歧回合', () => {
    const left = generateLegalSessionEvents({
      seed: 3,
      turns: 6,
      includeCompaction: false,
    }) as unknown as SegmentableEvent[];
    expect(verifyGeneratedSessionEvents(left as never).ok).toBe(true);
    const segments = segmentSessionEvents(left);
    expect(segments.filter((s) => s.kind === 'turn').length).toBe(6);
    const compactionEvents = generateLegalSessionEvents({
      seed: 3,
      turns: 2,
      includeCompaction: true,
    });
    expect(compactionEvents.some((e) => e.type === 'context/compaction')).toBe(
      true
    );
    expect(verifyGeneratedSessionEvents(compactionEvents).ok).toBe(true);
    expect(segments.reduce((sum, s) => sum + s.eventCount, 0)).toBe(
      left.length
    );
    const standalone = segmentSessionEvents([
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'turn/end', seq: 2, data: { finishReason: 'stop' } },
      { type: 'context/compaction', seq: 3, data: { phase: 'done' } },
    ]);
    expect(standalone.map((s) => s.kind)).toEqual(['turn', 'compaction']);
    const forked = segmentSessionEvents(
      [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'turn/end', seq: 2, data: { finishReason: 'stop' } },
        { type: 'user/message', seq: 3, data: { content: 'forked' } },
        { type: 'assistant/text', seq: 4, data: { content: 'child' } },
      ],
      { forkBoundarySeqs: [3] }
    );
    expect(forked.map((s) => s.kind)).toEqual(['turn', 'fork']);
    expect(forked[1]).toMatchObject({ fromSeq: 3, toSeq: 4, eventCount: 2 });

    // 修改第 4 轮 assistant/text 内容，制造确定分歧
    const right = JSON.parse(JSON.stringify(left)) as SegmentableEvent[];
    let turn = 0;
    for (const ev of right) {
      if (ev.type === 'turn/start') turn += 1;
      if (turn === 4 && ev.type === 'assistant/text') {
        const data = { ...(ev.data ?? {}) };
        data.content = 'changed turn 4';
        ev.data = data;
      }
    }
    const result = bisectFirstDivergentEventSegment({
      leftEvents: left,
      rightEvents: right,
      deriveDigest: digestFor,
    });
    expect(result.firstDivergentSegmentIndex).toBe(3);
    expect(result.leftSegment?.turn).toBe(4);
    expect(result.comparisons).toBeLessThanOrEqual(3);
    expect(result.report?.firstDivergence?.kind).toBe('content-mismatch');

    const summaries = summarizeSessionEventSegments(left, {
      deriveDigest: digestFor,
      reference: digestFor(right),
    });
    expect(summaries).toHaveLength(segments.length);
    expect(summaries[0]).toMatchObject({
      kind: 'turn',
      turn: 1,
      fromSeq: segments[0]!.fromSeq,
      toSeq: segments[0]!.toSeq,
    });
    // 第 4 轮摘要开始分歧
    expect(summaries[3]?.equalTo).toBe(false);
    expect(summaries[0]?.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  test('完全一致的事件流不返回分歧段', () => {
    const events = generateLegalSessionEvents({
      seed: 8,
      turns: 3,
    }) as unknown as SegmentableEvent[];
    const result = bisectFirstDivergentEventSegment({
      leftEvents: events,
      rightEvents: events,
      deriveDigest: digestFor,
    });
    expect(result.firstDivergentSegmentIndex).toBeUndefined();
    expect(result.report).toBeUndefined();
  });
});
