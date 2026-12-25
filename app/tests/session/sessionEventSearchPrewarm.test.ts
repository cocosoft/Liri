import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionLogPersistentCache } from '../../../packages/service/src/session/kernel/SessionLogPersistentCache';
import { SessionEventLogSearchIndex } from '../../../packages/service/src/session/kernel/SessionEventLogSearchIndex';
import { prewarmSessionEventSearchIndexes } from '../../../packages/service/src/session/kernel/SessionEventSearchPrewarm';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

function ev(seq: number, sessionId: string): LiriEvent {
  return {
    type: 'user/message',
    seq,
    time: seq,
    sessionId,
    data: { content: `hello ${seq}`, messageId: `m-${seq}` },
  } as LiriEvent;
}

describe('跨会话搜索索引后台预热', () => {
  it('预热活跃会话快照；跳过归档/空会话；二次调用命中缓存', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'search-prewarm-'));
    roots.push(dir);
    const cache = new SessionLogPersistentCache<
      ReturnType<SessionEventLogSearchIndex['toSnapshot']>
    >(dir);
    const eventsBySession: Record<string, LiriEvent[]> = {
      's-active': [ev(1, 's-active'), ev(2, 's-active')],
      's-empty': [],
    };
    const core = {
      async listSessions() {
        return [
          { id: 's-active', metadata: { moduleType: 'chat' } },
          { id: 's-empty', metadata: { moduleType: 'chat' } },
          {
            id: 's-archived',
            metadata: { moduleType: 'chat', archivedAt: '2026-12-01' },
          },
        ];
      },
      async getSessionObservation(id: string) {
        const events = eventsBySession[id] ?? [ev(1, id)];
        return {
          observation: {
            generation: 2,
            lastSeq: events.length ? events[events.length - 1].seq : 0,
            eventCount: events.length,
          },
        };
      },
      async getSessionEvents(id: string) {
        return { events: eventsBySession[id] ?? [] };
      },
    };
    const first = await prewarmSessionEventSearchIndexes(core, cache);
    expect(first).toEqual({
      candidates: 2,
      scanned: 1,
      alreadyCached: 0,
      warmed: 1,
      skippedEmpty: 1,
      failed: 0,
    });
    const second = await prewarmSessionEventSearchIndexes(core, cache);
    expect(second.alreadyCached).toBe(1);
    expect(second.warmed).toBe(0);
    const snapshot = await cache.get('event-search', {
      sessionId: 's-active',
      generation: 2,
      lastSeq: 2,
      eventCount: 2,
    });
    expect(snapshot).toBeDefined();
  });
});
