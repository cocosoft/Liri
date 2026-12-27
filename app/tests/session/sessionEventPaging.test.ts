import { describe, expect, test } from 'bun:test';
import {
  readEventsPaged,
  type EventReadQuery,
} from '@modules/session/kernel/SessionEventPaging';
import type { LiriEvent } from '@modules/session/types/events';

function ev(seq: number): LiriEvent {
  return {
    type: 'turn/start',
    seq,
    time: 1700000000000 + seq,
    sessionId: 's1',
    schemaVersion: 1,
    data: { turn: seq },
  } as LiriEvent;
}

describe('readEventsPaged（Issue #? 长会话事件分页）', () => {
  test('limit>pageSize 时按 fromSeq 递增分页并保留 toSeq/types', async () => {
    const queries: EventReadQuery[] = [];
    const read = async (query?: EventReadQuery) => {
      queries.push(query ?? {});
      const from = query?.fromSeq ?? 1;
      const limit = query?.limit ?? 1000;
      const available = [1, 2, 3, 4, 5].filter((s) => s >= from);
      return available.slice(0, limit).map(ev);
    };
    const events = await readEventsPaged(
      read,
      { limit: 10, toSeq: 5, types: ['turn/start'] },
      2
    );
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(queries).toEqual([
      { limit: 2, toSeq: 5, types: ['turn/start'], fromSeq: 1 },
      { limit: 2, toSeq: 5, types: ['turn/start'], fromSeq: 3 },
      { limit: 2, toSeq: 5, types: ['turn/start'], fromSeq: 5 },
    ]);
  });

  test('limit<=pageSize 直接单次读取；末页不足停止；空页停止', async () => {
    const calls: Array<EventReadQuery | undefined> = [];
    const single = await readEventsPaged(
      async (q) => {
        calls.push(q);
        return [ev(1)];
      },
      { limit: 1 }
    );
    expect(single.map((e) => e.seq)).toEqual([1]);
    expect(calls).toEqual([{ limit: 1 }]);

    const emptyCalls: Array<EventReadQuery | undefined> = [];
    const empty = await readEventsPaged(
      async (q) => {
        emptyCalls.push(q);
        return [];
      },
      { limit: 5 },
      2
    );
    expect(empty).toEqual([]);
    expect(emptyCalls).toHaveLength(1);
  });
});
