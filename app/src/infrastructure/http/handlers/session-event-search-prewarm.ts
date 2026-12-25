import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  prewarmSessionEventSearchIndexes,
  type SessionEventLogSearchIndexSnapshot,
  type SessionEventSearchPrewarmOptions,
  type SessionEventSearchPrewarmReport,
} from '@modules/session';
import { getSessionProjectionPersistentCache } from './session-log-projection-cache';

/** 2026-12-25：守护进程就绪后的跨会话搜索索引预热（非阻塞旁路） */
export async function prewarmSessionEventSearchCache(
  options?: SessionEventSearchPrewarmOptions
): Promise<SessionEventSearchPrewarmReport> {
  const coreAPI = getCoreAPI();
  await coreAPI.ensureSessionsLoaded();
  return prewarmSessionEventSearchIndexes(
    {
      listSessions: async () =>
        (await coreAPI.listSessions()).map((session) => ({
          id: session.id,
          ...(typeof session.title === 'string'
            ? { title: session.title }
            : {}),
          ...(session.metadata
            ? { metadata: session.metadata as Record<string, unknown> }
            : {}),
        })),
      getSessionObservation: async (sessionId) => {
        const result = await coreAPI.getSessionObservation(sessionId);
        return result
          ? {
              observation: {
                generation: result.observation.generation,
                lastSeq: result.observation.lastSeq,
                eventCount: result.observation.eventCount,
              },
            }
          : null;
      },
      getSessionEvents: (sessionId, opts) =>
        coreAPI.getSessionEvents(sessionId, opts),
    },
    getSessionProjectionPersistentCache<SessionEventLogSearchIndexSnapshot>(),
    options
  );
}
