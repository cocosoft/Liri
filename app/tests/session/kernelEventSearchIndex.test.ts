/**
 * 阶段 P2：事件重建文本索引测试。
 */
import { describe, expect, test } from 'bun:test';
import {
  SessionEventSearchIndex,
  tokenizeSessionText,
} from '@modules/session/kernel/SessionEventSearchIndex';
import { SessionFormatUnsupportedError } from '@modules/session/contracts/sessionPersistenceContract';
import type { LiriEvent } from '@modules/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-index'
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

const events: LiriEvent[] = [
  ev(1, 'turn/start', { turn: 1 }),
  ev(2, 'user/message', {
    content: 'Alpha needle question',
    messageId: 'u1',
  }),
  ev(3, 'assistant/text', {
    content: 'Beta needle needle answer',
    messageId: 'a1',
  }),
  ev(4, 'context/steering', { text: 'needle steering', source: 'user' }),
  ev(5, 'turn/end', { turn: 1, finishReason: 'stop' }),
];

describe('事件重建文本索引（P2）', () => {
  test('分词：大小写归一、标点切分、支持 Unicode', () => {
    expect(tokenizeSessionText('Alpha, BETA_1 中文!')).toEqual([
      'alpha',
      'beta_1',
      '中文',
    ]);
    expect(tokenizeSessionText('   ')).toEqual([]);
  });

  test('AND 查询、评分排序、limit 与仅索引消息面', () => {
    const index = new SessionEventSearchIndex(events);
    const hits = index.search('needle');
    expect(hits.map((h) => [h.id, h.score])).toEqual([
      ['a1', 2],
      ['u1', 1],
    ]);
    expect(index.search('needle', { limit: 1 }).map((h) => h.id)).toEqual([
      'a1',
    ]);
    expect(index.search('alpha needle').map((h) => h.id)).toEqual(['u1']);
    expect(index.search('needle alpha beta')).toEqual([]);
    // steering 仅 log-only，不进入消息面索引
    expect(index.search('steering')).toEqual([]);
    expect(index.search('   ')).toEqual([]);
  });

  test('append 后缓存失效重建，结果与全量重载等价', () => {
    const index = new SessionEventSearchIndex(events.slice(0, 2));
    expect(index.search('answer')).toEqual([]);
    index.append(events[2]);
    index.append(events[3]);
    index.append(events[4]);
    index.append(ev(6, 'turn/start', { turn: 2 }, 's-index'));
    index.append(
      ev(7, 'assistant/text', {
        content: 'Gamma answer needle',
        messageId: 'a2',
      })
    );
    index.invalidate();
    const fromCache = index.search('needle answer');
    expect(fromCache.map((h) => h.id)).toEqual(['a1', 'a2']);

    const full = new SessionEventSearchIndex(index.getEvents());
    expect(full.search('needle answer')).toEqual(fromCache);
    expect(index.lastSeq).toBe(7);
    expect(full.lastSeq).toBe(7);
  });

  test('load 非单调 seq fail-closed；外部数组隔离', () => {
    expect(() => new SessionEventSearchIndex([events[1], events[0]])).toThrow(
      SessionFormatUnsupportedError
    );
    const source = events.slice(0, 2);
    const index = new SessionEventSearchIndex(source);
    source.push(events[2]);
    expect(index.eventCount).toBe(2);
    expect(() => index.append(events[1])).toThrow(
      SessionFormatUnsupportedError
    );
  });
});
