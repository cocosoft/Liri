import { describe, expect, test } from 'bun:test';
import {
  generateLegalSessionEvents,
  verifyGeneratedSessionEvents,
} from '@modules/session/kernel/SessionEventGenerator';
import { computeCanonicalSessionDigest } from '@modules/session/kernel/SessionCanonicalDigest';
import {
  segmentSessionEvents,
  type SegmentableEvent,
} from '@modules/session/kernel/SessionEventSegmentation';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';

function digestOf(events: readonly unknown[], sessionId: string) {
  const messages = deriveSessionSurface(events as never).messages;
  return computeCanonicalSessionDigest({
    sessionId,
    generation: 1,
    lastSeq: events.length,
    eventCount: events.length,
    messages: messages as unknown as Array<{ role: string }>,
  }).digest;
}

describe('Phase P1 扩展 golden specimens（SessionStability 场景族）', () => {
  test('长会话（120 轮）：契约合法、digest 可重放、分段覆盖且耗时受限', () => {
    const started = performance.now();
    const events = generateLegalSessionEvents({
      seed: 120,
      turns: 120,
      includeCompaction: false,
      includeTitleRename: true,
      includeWorkspaceMeta: true,
    });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(3000);
    expect(verifyGeneratedSessionEvents(events).ok).toBe(true);
    const segments = segmentSessionEvents(
      events as unknown as SegmentableEvent[]
    );
    expect(segments.filter((s) => s.kind === 'turn').length).toBe(120);
    expect(segments.reduce((n, s) => n + s.eventCount, 0)).toBe(events.length);
    const digestA = digestOf(events, 'golden-long');
    const digestB = digestOf(events, 'golden-long');
    expect(digestA).toBe(digestB);
  });

  test('工具密集（40 轮 + 审批 + 工具失败）：契约合法且 digest 稳定', () => {
    const events = generateLegalSessionEvents({
      seed: 40,
      turns: 40,
      includeApproval: true,
      includeToolFailure: true,
      includeCompaction: false,
    });
    expect(verifyGeneratedSessionEvents(events).ok).toBe(true);
    const types = new Set(events.map((e) => e.type));
    expect(types.has('assistant/tool_call')).toBe(true);
    expect(types.has('tool/result')).toBe(true);
    expect(types.has('session/suspension')).toBe(true);
    expect(digestOf(events, 'golden-tool-dense')).toBe(
      digestOf(events, 'golden-tool-dense')
    );
  });

  test('多压缩/多 fork 分段边界 fixture', () => {
    const events: SegmentableEvent[] = [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'turn/end', seq: 2, data: { finishReason: 'stop' } },
      { type: 'context/compaction', seq: 3, data: { phase: 'done' } },
      { type: 'turn/start', seq: 4, data: { turn: 2 } },
      { type: 'turn/end', seq: 5, data: { finishReason: 'stop' } },
      { type: 'context/compaction', seq: 6, data: { phase: 'done' } },
      { type: 'user/message', seq: 7, data: { content: 'fork a' } },
      { type: 'assistant/text', seq: 8, data: { content: 'child a' } },
      { type: 'user/message', seq: 9, data: { content: 'fork b' } },
      { type: 'assistant/text', seq: 10, data: { content: 'child b' } },
    ];
    const segments = segmentSessionEvents(events, {
      forkBoundarySeqs: [7, 9],
    });
    expect(segments.map((s) => s.kind)).toEqual([
      'turn',
      'compaction',
      'turn',
      'compaction',
      'fork',
      'fork',
    ]);
    expect(segments.reduce((n, s) => n + s.eventCount, 0)).toBe(events.length);
  });
});
