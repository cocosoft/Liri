/**
 * #2901：会话事件全量读取的 revision 指纹缓存。
 *
 * trace / telemetry / occurrences / turn-revert 共用：按 observation 的
 * generation:lastSeq:eventCount 身份复用事件数组，仅版本变化时重新读取。
 */
import { SessionLogProjectionCache } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { registerMemoryAttributionProvider } from '@openliri/infra/monitoring/memProfile';

const rawEventsCache = new SessionLogProjectionCache<LiriEvent[]>(
  32,
  undefined,
  'rawEvents'
);

// #2919：会话事件全量缓存向内存归因注册轻量采样（entries/bytes/top sessions）
registerMemoryAttributionProvider({
  name: 'sessionEventLogCache',
  collect: () => {
    const stats = rawEventsCache.getStats();
    const all = SessionLogProjectionCache.getAllStats();
    return {
      entries: all.reduce((sum, item) => sum + item.entries, 0),
      bytes: all.reduce((sum, item) => sum + item.approxBytes, 0),
      details: {
        rawEvents: {
          entries: stats.entries,
          bytes: stats.approxBytes,
          maxEntries: stats.maxEntries,
          maxBytes: stats.maxBytes,
          evictions: stats.evictions,
          rejectedOversize: stats.rejectedOversize,
          topSessions: stats.topSessions,
        },
        allProjectionCaches: all,
      },
    };
  },
});

export async function getCachedSessionEvents(
  sessionId: string
): Promise<LiriEvent[]> {
  const coreAPI = getCoreAPI();
  const observation = await coreAPI.getSessionObservationMeta(sessionId);
  const generation = observation?.generation ?? 1;
  const identity = {
    sessionId,
    generation,
    lastSeq: observation?.lastSeq ?? 0,
    eventCount: observation?.eventCount ?? 0,
  };
  const cached = rawEventsCache.get('raw-events', identity);
  if (cached) return cached;
  const { events } = await coreAPI.getSessionEvents(sessionId, {
    limit: 1_000_000_000,
  });
  const fullIdentity = {
    sessionId,
    generation,
    lastSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
    eventCount: events.length,
  };
  return rawEventsCache.getOrCompute(
    'raw-events',
    fullIdentity,
    () => events
  );
}
