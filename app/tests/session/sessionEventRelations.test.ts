import { describe, expect, it } from 'bun:test';
import { buildSessionEventTrace } from '../../../packages/service/src/session/kernel/SessionEventRelations';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(
  seq: number,
  type: string,
  data: unknown,
  sourceEventSeqs?: number[]
): LiriEvent {
  return {
    type,
    seq,
    time: seq,
    sessionId: 's',
    data,
    ...(sourceEventSeqs ? { sourceEventSeqs } : {}),
  } as LiriEvent;
}

describe('会话事件关系追踪（SessionEventTrace）', () => {
  const events: LiriEvent[] = [
    ev(1, 'user/message', { content: 'hello', messageId: 'u1' }),
    ev(2, 'assistant/text', { content: 'world', messageId: 'a1' }, [1]),
    ev(3, 'context/compaction', {
      phase: 'done',
      compactedRange: { startSeq: 1, endSeq: 2 },
      summary: 'summary',
    }),
    ev(4, 'assistant/text', { content: 'continued', messageId: 'a2' }, [3]),
  ];

  it('计算正向/反向引用、压缩覆盖与替换链', () => {
    expect(buildSessionEventTrace(events, 1)).toEqual({
      seq: 1,
      type: 'user/message',
      sourceEventSeqs: [],
      derivedEventSeqs: [2],
      shadowedBy: [3],
      replacedEventSeqs: [],
      replacedBy: 3,
      replacementChain: [3, 4],
    });
    expect(buildSessionEventTrace(events, 2)).toEqual({
      seq: 2,
      type: 'assistant/text',
      sourceEventSeqs: [1],
      derivedEventSeqs: [],
      shadowedBy: [3],
      replacedEventSeqs: [],
      replacedBy: 3,
      replacementChain: [3, 4],
    });
    expect(buildSessionEventTrace(events, 3)).toEqual({
      seq: 3,
      type: 'context/compaction',
      sourceEventSeqs: [],
      derivedEventSeqs: [4],
      shadowedBy: [],
      replacedEventSeqs: [1, 2],
      replacedBy: 4,
      replacementChain: [4],
    });
    expect(buildSessionEventTrace(events, 4)).toEqual({
      seq: 4,
      type: 'assistant/text',
      sourceEventSeqs: [3],
      derivedEventSeqs: [],
      shadowedBy: [],
      replacedEventSeqs: [],
      replacementChain: [],
    });
  });

  it('缺失/非法 seq 返回 null；循环引用链终止不死循环', () => {
    expect(buildSessionEventTrace(events, 999)).toBeNull();
    expect(buildSessionEventTrace(events, 0)).toBeNull();
    const cyclic: LiriEvent[] = [
      ev(10, 'user/message', { content: 'a' }, [11]),
      ev(11, 'assistant/text', { content: 'b' }, [10]),
    ];
    const trace = buildSessionEventTrace(cyclic, 10);
    expect(trace).not.toBeNull();
    expect(trace!.derivedEventSeqs).toEqual([11]);
    expect(trace!.replacementChain).toEqual([11]);
    expect(trace!.replacementChain.length).toBeLessThanOrEqual(32);
  });
});
