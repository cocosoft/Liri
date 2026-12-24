/**
 * 阶段 P2：投影缓存丢弃/重建与全量重放等价测试。
 */
import { describe, expect, test } from 'bun:test';
import { SessionProjectionCache } from '@modules/session/kernel/SessionProjectionCache';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import {
  projectSessionSummary,
  searchProjectedMessages,
} from '@modules/session/kernel/SessionQueryProjection';
import { deriveKernelCheckpointFromEvents } from '@modules/session/kernel/SessionCheckpointProjection';
import { SessionFormatUnsupportedError } from '@modules/session/contracts/sessionPersistenceContract';
import type { LiriEvent } from '@modules/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-cache'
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

const allEvents: LiriEvent[] = [
  ev(1, 'turn/start', { turn: 1 }),
  ev(2, 'user/message', { content: 'cache needle question', messageId: 'u1' }),
  ev(3, 'assistant/thinking', { content: 'hidden needle', messageId: 'a1' }),
  ev(4, 'assistant/text', { content: 'cache needle answer', messageId: 'a1' }),
  ev(5, 'session/title', { title: 'Cache Title', source: 'final' }),
  ev(6, 'context/steering', { text: 'needle steering', source: 'user' }),
  ev(7, 'turn/end', { turn: 1, finishReason: 'stop' }),
];

describe('会话投影缓存可丢弃可重建（P2）', () => {
  test('逐条 append 后的缓存快照 == 全量重放；invalidate/重建仍等价', () => {
    const cache = new SessionProjectionCache();
    for (const e of allEvents) cache.append(e);
    const snap = cache.getSnapshot();

    expect(snap.summary).toEqual(projectSessionSummary(allEvents));
    expect(snap.surface.messages.map((m) => m.id)).toEqual(
      deriveSessionSurface(allEvents).messages.map((m) => m.id)
    );
    expect(snap.surface.surfaceEvents.map((e) => e.type)).toEqual(
      deriveSessionSurface(allEvents).surfaceEvents.map((e) => e.type)
    );
    expect(snap.surface.logOnlyCount).toBe(2);

    const query = 'needle';
    expect(cache.search(query)).toEqual(
      searchProjectedMessages(allEvents, query)
    );
    expect(cache.search(query, { limit: 1 })).toEqual(
      searchProjectedMessages(allEvents, query, { limit: 1 })
    );

    const params = { checkpointId: 'cp-cache', createdAt: 42 };
    expect(cache.checkpoint(params)).toEqual(
      deriveKernelCheckpointFromEvents(allEvents, params)
    );

    cache.invalidate();
    expect(cache.getSummary()).toEqual(projectSessionSummary(allEvents));
    expect(cache.getSurface().messages.length).toBe(
      deriveSessionSurface(allEvents).messages.length
    );
    expect(cache.eventCount).toBe(allEvents.length);
    expect(cache.lastSeq).toBe(7);
  });

  test('load 初始化与事件副本隔离', () => {
    const source = allEvents.slice(0, 4);
    const cache = new SessionProjectionCache(source);
    source.push(ev(5, 'turn/end', { turn: 1, finishReason: 'stop' }));
    expect(cache.eventCount).toBe(4);
    expect(cache.lastSeq).toBe(4);
    const events = cache.getEvents();
    events.push(ev(99, 'turn/end', { turn: 1, finishReason: 'stop' }));
    expect(cache.eventCount).toBe(4);
  });

  test('非单调 seq 在 load/append 时 fail-closed', () => {
    expect(
      () => new SessionProjectionCache([allEvents[1], allEvents[0]])
    ).toThrow(SessionFormatUnsupportedError);
    const cache = new SessionProjectionCache([allEvents[0]]);
    expect(() => cache.append(allEvents[0])).toThrow(
      SessionFormatUnsupportedError
    );
  });
});
