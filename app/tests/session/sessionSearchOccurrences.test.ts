import { describe, expect, it } from 'bun:test';
import { searchSessionOccurrences } from '../../../packages/service/src/session/kernel/SessionSearchOccurrences';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(
  seq: number,
  type: string,
  data: Record<string, unknown>
): LiriEvent {
  return { type, seq, time: seq, sessionId: 's', data } as LiriEvent;
}

describe('会话 occurrence 级查找（Codex searchOccurrences 对齐）', () => {
  const events: LiriEvent[] = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'user/message', {
      content: 'Please check Alpha and alpha again',
      messageId: 'u1',
    }),
    ev(3, 'assistant/text', {
      content: 'Alpha found in result; ' + 'x'.repeat(80) + ' end',
      messageId: 'a1',
    }),
    ev(4, 'context/steering', { message: 'Alpha injected' }),
    ev(5, 'turn/end', { turn: 1, finishReason: 'stop' }),
  ];

  it('返回每条出现、snippet 区间可切出匹配文本、带 turn/message 锚点', () => {
    const result = searchSessionOccurrences(events, 'alpha');
    expect(result.total).toBe(3);
    expect(result.occurrences).toHaveLength(3);
    expect(result.occurrences.map((o) => [o.seq, o.occurrenceIndex])).toEqual([
      [2, 0],
      [2, 1],
      [3, 0],
    ]);
    expect(result.occurrences[0]).toMatchObject({
      seq: 2,
      role: 'user',
      messageId: 'u1',
      turnId: '1',
    });
    for (const occurrence of result.occurrences) {
      const { start, end } = occurrence.snippetMatchRange;
      expect(occurrence.snippet.slice(start, end).toLowerCase()).toBe('alpha');
    }
    expect(result.occurrences.some((o) => o.seq === 4)).toBe(false);
  });

  it('caseSensitive 精确匹配；cursor 分页不重不漏；空 query 返回空', () => {
    const sensitive = searchSessionOccurrences(events, 'Alpha', {
      caseSensitive: true,
    });
    expect(sensitive.total).toBe(2);
    expect(
      sensitive.occurrences.every(
        (o) =>
          o.snippet.slice(
            o.snippetMatchRange.start,
            o.snippetMatchRange.end
          ) === 'Alpha'
      )
    ).toBe(true);

    const page1 = searchSessionOccurrences(events, 'alpha', { limit: 2 });
    expect(page1.occurrences).toHaveLength(2);
    expect(page1.nextCursor).toBeDefined();
    const page2 = searchSessionOccurrences(events, 'alpha', {
      limit: 2,
      cursor: page1.nextCursor,
    });
    expect(page2.occurrences).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();
    expect(page2.total).toBe(3);
    expect(
      [...page1.occurrences, ...page2.occurrences].map(
        (o) => `${o.seq}:${o.occurrenceIndex}`
      )
    ).toEqual(['2:0', '2:1', '3:0']);
    expect(searchSessionOccurrences(events, '   ')).toEqual({
      occurrences: [],
      total: 0,
      eventRevision: 'occurrence:5:5',
    });
  });

  it('被压缩区间 shadowed 或 log-only 的事件不被 occurrence 检索', () => {
    const compacted = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'alpha old', messageId: 'u1' }),
      ev(3, 'context/compaction', {
        phase: 'done',
        compactedRange: { startSeq: 2, endSeq: 2 },
        summary: '',
        summaryEmpty: true,
      }),
      ev(4, 'user/message', { content: 'alpha current', messageId: 'u2' }),
    ];
    const result = searchSessionOccurrences(compacted, 'alpha');
    expect(result.occurrences.map((o) => o.seq)).toEqual([4]);
  });
});
