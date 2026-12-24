/**
 * Task 14：Follow 重连 opening 游标、到达序号截断、gap/resync 与 generation 更新。
 */
import { describe, expect, test } from 'bun:test';
import { SessionFollowBuffer } from '@modules/session/kernel/SessionFollow';
import type { LiriEvent } from '@modules/session/types/events';

function ev(seq: number, sessionId = 's-follow'): LiriEvent {
  return {
    type: 'assistant/text',
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    data: { content: `e${seq}`, messageId: 'a1' },
  } as LiriEvent;
}

describe('Task 14 SessionFollowBuffer', () => {
  test('opening 之前与边界重复事件丢弃，连续 seq 才 accepted', () => {
    const buffer = new SessionFollowBuffer(10, 1);
    expect(buffer.accept(ev(9))).toEqual({
      accepted: false,
      duplicate: false,
      stale: true,
      gap: false,
      needsResync: false,
    });
    expect(buffer.accept(ev(10))).toMatchObject({
      accepted: false,
      duplicate: true,
      stale: true,
    });
    expect(buffer.accept(ev(11))).toMatchObject({
      accepted: true,
      duplicate: false,
      stale: false,
      gap: false,
      needsResync: false,
    });
    expect(buffer.getCursorSeq()).toBe(11);
    expect(buffer.accept(ev(11))).toMatchObject({
      accepted: false,
      duplicate: true,
    });
    expect(buffer.drain().map((e) => e.seq)).toEqual([11]);
    expect(buffer.drain()).toEqual([]);
  });

  test('中间缺口不静默接受；markResync 后从新 opening 继续', () => {
    const buffer = new SessionFollowBuffer(10, 1);
    const gap = buffer.accept(ev(13));
    expect(gap).toEqual({
      accepted: false,
      duplicate: false,
      stale: false,
      gap: true,
      needsResync: true,
    });
    expect(buffer.getCursorSeq()).toBe(10);
    expect(buffer.drain()).toEqual([]);

    buffer.markResync(13, 2);
    expect(buffer.getCursorSeq()).toBe(13);
    expect(buffer.getGeneration()).toBe(2);
    expect(buffer.accept(ev(14), 2)).toMatchObject({
      accepted: true,
      gap: false,
      needsResync: false,
    });
    expect(buffer.drain().map((e) => e.seq)).toEqual([14]);
  });

  test('generation 不匹配要求重新拉 opening snapshot', () => {
    const buffer = new SessionFollowBuffer(10, 1);
    expect(buffer.accept(ev(11), 2)).toEqual({
      accepted: false,
      duplicate: false,
      stale: false,
      gap: false,
      needsResync: true,
    });
    expect(buffer.getCursorSeq()).toBe(10);
    expect(buffer.drain()).toEqual([]);
  });
});
