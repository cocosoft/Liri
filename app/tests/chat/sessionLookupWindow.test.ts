/**
 * 2026-12-06 真机 `session_mxaxhbevc6e723c708`：`session_lookup` 用 `offset=10, limit=12`
 * 翻页时，旧实现先按 limit 读 12 条、再丢掉前 10 条 ⇒ 本页只剩 2 条且多为不可读事件，
 * 返回「区间内无可读内容」且无续页游标，模型误判历史已取完。
 *
 * 本文件锁住两点：读取窗口 = offset + limit；空页也必须给 nextFromSeq。
 */
import { describe, expect, it } from 'bun:test';
import {
  resolveSessionLookupCursor,
  resolveSessionLookupWindow,
} from '../../src/chat/manager/eventLogStore';

describe('session_lookup 读取窗口', () => {
  it('offset + limit ⇒ 读取窗口覆盖 offset 之后的本页', () => {
    expect(resolveSessionLookupWindow({ offset: 10, limit: 12 })).toEqual({
      from: 1,
      startIdx: 10,
      readLimit: 22,
    });
  });

  it('fromSeq 优先于 offset（续页走 nextFromSeq）', () => {
    expect(
      resolveSessionLookupWindow({ fromSeq: 100, offset: 10, limit: 12 })
    ).toEqual({ from: 100, startIdx: 0, readLimit: 12 });
  });

  it('无 limit 时使用默认上限（并叠加 offset）', () => {
    expect(resolveSessionLookupWindow({ offset: 10 }).readLimit).toBe(3010);
  });
});

describe('session_lookup 续页游标', () => {
  const events = Array.from({ length: 22 }, (_, i) => ({ seq: i + 1 }));

  it('按页容量截断 ⇒ 返回 breakAt 事件的 seq', () => {
    expect(
      resolveSessionLookupCursor({ events, breakAt: 15, readLimit: 22 })
    ).toBe(16);
  });

  it('本页有内容但读满读取窗口 ⇒ 仍给续页游标（首页不得静默截断）', () => {
    expect(
      resolveSessionLookupCursor({ events, breakAt: 22, readLimit: 22 })
    ).toBe(23);
  });

  it('空页且已读满窗口 ⇒ 返回最后事件 seq + 1（不得让模型误判已取完）', () => {
    expect(
      resolveSessionLookupCursor({ events, breakAt: 22, readLimit: 22 })
    ).toBe(23);
  });

  it('确实已读完（未读满窗口）⇒ 无续页游标', () => {
    expect(
      resolveSessionLookupCursor({
        events: events.slice(0, 5),
        breakAt: 5,
        readLimit: 22,
      })
    ).toBeUndefined();
  });

  it('有 toSeq 且已到界 ⇒ 无续页游标', () => {
    expect(
      resolveSessionLookupCursor({
        events,
        breakAt: 22,
        readLimit: 22,
        toSeq: 22,
      })
    ).toBeUndefined();
  });
});
