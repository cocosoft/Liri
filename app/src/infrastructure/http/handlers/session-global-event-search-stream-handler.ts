import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  computeGlobalSearchFingerprint,
  filterGlobalSearchSessions,
  isArchivedGlobalSearchSession,
  paginateGlobalEventHits,
  SessionEventLogSearchIndex,
  SessionGlobalEventIndex,
  type SessionEventLogSearchIndexSnapshot,
  type SessionGlobalEventIndexSnapshot,
  type GlobalSessionEventHit,
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest } from './session-handlers-utils';
import { getSessionProjectionPersistentCache } from './session-log-projection-cache';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import {
  formatGlobalSearchSseEvent,
  parseGlobalEventSearchParams,
} from './session-global-event-search-params';

const logger = getLogger('infra:http:session-global-event-search-stream');

/**
 * GET /v1/sessions/search/events/stream?（同 /search/events 参数）
 * 2026-12-26（对标 Codex thread/search/stream）：SSE 流式返回 partial 增量命中 +
 * final 权威分页；连接关闭时协作取消索引扫描。
 */
export async function handleStreamAllSessionsEvents(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
  const parsedParams = parseGlobalEventSearchParams(url);
  if (!parsedParams.ok) {
    sendBadRequest(res, parsedParams.message);
    return;
  }
  const {
    q,
    limit,
    kinds,
    types,
    surfaces,
    cursor,
    moduleType,
    includeArchived,
  } = parsedParams.params;
  let cancelled = false;
  const onClose = (): void => {
    cancelled = true;
  };
  res.on('close', onClose);
  const writeEvent = (
    event: 'partial' | 'final' | 'error',
    data: unknown
  ): boolean => {
    if (cancelled || res.destroyed || res.writableEnded) return false;
    try {
      res.write(formatGlobalSearchSseEvent(event, data));
      return true;
    } catch (err) {
      // @ignore-catch — 客户端断开写入失败即取消扫描
      logger.warn('全局搜索流式写入失败，取消扫描', {
        error: err instanceof Error ? err.message : String(err),
      });
      cancelled = true;
      return false;
    }
  };
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const sessions = await coreAPI.listSessions();
    const filtered = filterGlobalSearchSessions(sessions, {
      includeArchived,
      ...(moduleType ? { moduleType } : {}),
    });
    const targetSessions = filtered.sessions;
    const sessionsTruncated = targetSessions.length > 300;
    const sessionsToScan = targetSessions.slice(0, 300);
    const eventSearchCache =
      getSessionProjectionPersistentCache<SessionEventLogSearchIndexSnapshot>();
    const globalIndexCache =
      getSessionProjectionPersistentCache<SessionGlobalEventIndexSnapshot>();
    const globalIndexIdentity = {
      sessionId: '__global__',
      generation: 1,
      lastSeq: 0,
      eventCount: 0,
    };
    const identitySignatures: string[] = [];
    const sessionStates: Array<{
      session: (typeof sessionsToScan)[number];
      observation: { generation: number; lastSeq: number; eventCount: number };
    }> = [];
    let nextSessionIndex = 0;
    const observationWorker = async (): Promise<void> => {
      while (!cancelled) {
        const idx = nextSessionIndex;
        nextSessionIndex += 1;
        if (idx >= sessionsToScan.length) return;
        const session = sessionsToScan[idx];
        try {
          const obsPayload = await coreAPI.getSessionObservation(session.id);
          if (!obsPayload) continue;
          const observation = obsPayload.observation;
          identitySignatures.push(
            `${session.id}:${observation.generation}:${observation.lastSeq}:${observation.eventCount}`
          );
          sessionStates.push({
            session,
            observation: {
              generation: observation.generation,
              lastSeq: observation.lastSeq,
              eventCount: observation.eventCount,
            },
          });
        } catch (err) {
          logger.warn('跨会话流式搜索：单会话观测跳过', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, sessionsToScan.length) }, () =>
        observationWorker()
      )
    );
    if (cancelled) return;
    const revision = computeGlobalSearchFingerprint(identitySignatures);
    const globalCacheFingerprint = computeGlobalSearchFingerprint([
      'surface-v2',
      ...sessionStates.map(({ session, observation }) => {
        const metadata = (session.metadata ?? {}) as Record<string, unknown>;
        const archived = isArchivedGlobalSearchSession({
          id: session.id,
          ...((session as { archivedAt?: unknown }).archivedAt !== undefined
            ? { archivedAt: (session as { archivedAt?: unknown }).archivedAt }
            : {}),
          ...(metadata ? { metadata } : {}),
        });
        return `${session.id}:${observation.generation}:${observation.lastSeq}:${observation.eventCount}:${session.title ?? ''}:${archived ? '1' : '0'}`;
      }),
    ]);
    const globalCacheKind = `global-event-index:${globalCacheFingerprint}`;
    let globalIndex: SessionGlobalEventIndex | null = null;
    const cachedGlobal = await globalIndexCache.get(
      globalCacheKind,
      globalIndexIdentity
    );
    if (cachedGlobal) {
      globalIndex = SessionGlobalEventIndex.fromSnapshot(cachedGlobal);
    }
    let searchedSessions = 0;
    const searchOptions = {
      includeArchived,
      perSessionLimit: 100,
      ...(types && types.length > 0 ? { types } : {}),
      ...(kinds && kinds.length > 0
        ? { kinds: kinds as ('message' | 'tool')[] }
        : {}),
      ...(surfaces && surfaces.length > 0
        ? { surfaces: surfaces as ('current' | 'shadowed' | 'log-only')[] }
        : {}),
    };
    let perSessionHitsTruncated = false;
    if (!globalIndex) {
      globalIndex = new SessionGlobalEventIndex();
      const indexed = globalIndex;
      const statesToIndex = sessionStates.filter(
        (s) => s.observation.eventCount > 0
      );
      let nextIndex = 0;
      let pendingPartialHits: GlobalSessionEventHit[] = [];
      const flushPartial = (searched: number): void => {
        if (pendingPartialHits.length === 0 || cancelled) return;
        const hits = pendingPartialHits;
        pendingPartialHits = [];
        writeEvent('partial', {
          type: 'partial',
          hits,
          searchedSessions: searched,
        });
      };
      const indexWorker = async (): Promise<void> => {
        while (!cancelled) {
          const idx = nextIndex;
          nextIndex += 1;
          if (idx >= statesToIndex.length) return;
          const { session, observation } = statesToIndex[idx];
          try {
            const identity = {
              sessionId: session.id,
              generation: observation.generation,
              lastSeq: observation.lastSeq,
              eventCount: observation.eventCount,
            };
            const snapshot = await eventSearchCache.get(
              'event-search',
              identity
            );
            let index = snapshot
              ? SessionEventLogSearchIndex.fromSnapshot(
                  snapshot,
                  observation.generation
                )
              : null;
            if (!index) {
              const { events } = await coreAPI.getSessionEvents(session.id, {
                limit: 1_000_000_000,
              });
              const fullIdentity = {
                sessionId: session.id,
                generation: observation.generation,
                lastSeq: events.length > 0 ? events[events.length - 1].seq : 0,
                eventCount: events.length,
              };
              index = new SessionEventLogSearchIndex(
                events,
                observation.generation
              );
              await eventSearchCache.set(
                'event-search',
                fullIdentity,
                index.toSnapshot()
              );
            }
            const metadata = (session.metadata ?? {}) as Record<
              string,
              unknown
            >;
            const archived = isArchivedGlobalSearchSession({
              id: session.id,
              ...((session as { archivedAt?: unknown }).archivedAt !== undefined
                ? {
                    archivedAt: (session as { archivedAt?: unknown })
                      .archivedAt,
                  }
                : {}),
              ...(metadata ? { metadata } : {}),
            });
            indexed.upsertIndex(
              session.id,
              {
                generation: observation.generation,
                lastSeq: observation.lastSeq,
                eventCount: observation.eventCount,
              },
              index,
              {
                ...(session.title ? { title: session.title } : {}),
                archived,
              }
            );
            if (!archived || includeArchived) {
              const sessionResult = index.searchEvents(q, {
                limit: 100,
                ...(types && types.length > 0 ? { types: [...types] } : {}),
                ...(kinds && kinds.length > 0
                  ? { kinds: kinds as ('message' | 'tool')[] }
                  : {}),
                ...(surfaces && surfaces.length > 0
                  ? {
                      surfaces: surfaces as (
                        | 'current'
                        | 'shadowed'
                        | 'log-only'
                      )[],
                    }
                  : {}),
              });
              if (sessionResult.total > sessionResult.hits.length) {
                perSessionHitsTruncated = true;
              }
              for (const hit of sessionResult.hits) {
                pendingPartialHits.push({
                  ...hit,
                  sessionId: session.id,
                  ...(session.title ? { sessionTitle: session.title } : {}),
                });
              }
            }
            if (pendingPartialHits.length >= 20) {
              flushPartial(indexed.size);
            }
          } catch (err) {
            logger.warn('跨会话流式搜索：单会话索引跳过', {
              sessionId: session.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(4, statesToIndex.length) }, () =>
          indexWorker()
        )
      );
      if (cancelled) return;
      flushPartial(indexed.size);
      await globalIndexCache.set(
        globalCacheKind,
        globalIndexIdentity,
        indexed.toSnapshot()
      );
      searchedSessions = indexed.size;
    } else {
      searchedSessions = globalIndex.size;
    }
    if (cancelled) return;
    const indexResult = globalIndex.search(q, searchOptions);
    perSessionHitsTruncated =
      perSessionHitsTruncated || indexResult.perSessionTruncated;
    const ranked = indexResult.hits;
    const page = paginateGlobalEventHits(ranked, limit, cursor, revision);
    const truncationReasons: string[] = [];
    if (sessionsTruncated) truncationReasons.push('session-limit-300');
    if (perSessionHitsTruncated) truncationReasons.push('per-session-hits-100');
    writeEvent('final', {
      ...page,
      searchedSessions,
      filteredSessions: {
        archivedExcluded: filtered.archivedFiltered,
        moduleExcluded: filtered.moduleFiltered,
      },
      truncated: truncationReasons.length > 0,
      truncationReasons,
    });
    res.end();
  } catch (err) {
    logger.warn('跨会话流式事件搜索失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    if (!res.headersSent) {
      await handleError(err, {
        module: 'infra:http',
        action: 'session_global_event_search_stream',
      });
      if (!res.writableEnded) {
        res.writeHead(500, {
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ error: '跨会话流式事件搜索失败' }));
      }
    } else {
      writeEvent('error', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.writableEnded) res.end();
    }
  } finally {
    res.off('close', onClose);
  }
}
