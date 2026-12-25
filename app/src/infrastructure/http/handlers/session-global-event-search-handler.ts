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
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { getSessionProjectionPersistentCache } from './session-log-projection-cache';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';

const logger = getLogger('infra:http:session-global-event-search');
const VALID_KINDS = new Set(['message', 'tool']);
const VALID_SURFACES = new Set(['current', 'shadowed', 'log-only']);

/**
 * GET /v1/sessions/search/events?q=&kinds=&types=&limit=&cursor=&moduleType=
 * 跨会话结构化事件查询（复用逐会话事件索引 + 持久化快照，合并后稳定分页）。
 */
export async function handleSearchAllSessionsEvents(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const q = (url.searchParams.get('q') ?? '').trim();
    if (!q) {
      sendBadRequest(res, '缺少搜索关键词 q');
      return;
    }
    const limitRaw = url.searchParams.get('limit');
    let limit = 20;
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        sendBadRequest(res, 'limit must be a positive integer');
        return;
      }
      limit = Math.min(parsed, 100);
    }
    const kindsRaw = url.searchParams.get('kinds');
    const kinds = kindsRaw
      ? kindsRaw
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean)
      : undefined;
    if (kinds && kinds.some((k) => !VALID_KINDS.has(k))) {
      sendBadRequest(res, 'kinds 仅支持 message/tool');
      return;
    }
    const typesRaw = url.searchParams.get('types');
    const types = typesRaw
      ? typesRaw
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined;
    const surfacesRaw = url.searchParams.get('surface');
    const surfaces = surfacesRaw
      ? surfacesRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    if (surfaces && surfaces.some((s) => !VALID_SURFACES.has(s))) {
      sendBadRequest(res, 'surface 仅支持 current/shadowed/log-only');
      return;
    }
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const moduleType = (url.searchParams.get('moduleType') ?? '').trim();
    const includeArchived = url.searchParams.get('includeArchived') === 'true';
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const sessions = await coreAPI.listSessions();
    const filtered = filterGlobalSearchSessions(sessions, {
      includeArchived,
      ...(moduleType ? { moduleType } : {}),
    });
    const targetSessions = filtered.sessions;
    const sessionsTruncated = targetSessions.length > 300;
    let perSessionHitsTruncated = false;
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
    const sessionsToScan = targetSessions.slice(0, 300);
    const identitySignatures: string[] = [];
    const sessionStates: Array<{
      session: (typeof sessionsToScan)[number];
      observation: {
        generation: number;
        lastSeq: number;
        eventCount: number;
      };
    }> = [];
    let nextSessionIndex = 0;
    const scanObservation = async (
      session: (typeof sessionsToScan)[number]
    ): Promise<void> => {
      const obsPayload = await coreAPI.getSessionObservation(session.id);
      if (!obsPayload) return;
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
    };
    const observationWorker = async (): Promise<void> => {
      while (true) {
        const idx = nextSessionIndex;
        nextSessionIndex += 1;
        if (idx >= sessionsToScan.length) return;
        const session = sessionsToScan[idx];
        try {
          await scanObservation(session);
        } catch (err) {
          logger.warn('跨会话事件搜索：单会话跳过', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    // 2026-12-25：冷启动并发扫描（有限并发 4），避免首次全局查询串行等待 50 次读盘
    await Promise.all(
      Array.from({ length: Math.min(4, sessionsToScan.length) }, () =>
        observationWorker()
      )
    );
    const revision = computeGlobalSearchFingerprint(identitySignatures);
    // 全局索引快照 key 额外包含标题/归档元数据，避免仅改标题时命中陈旧 title
    const globalCacheFingerprint = computeGlobalSearchFingerprint(
      [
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
      ]
    );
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
    if (!globalIndex) {
      globalIndex = new SessionGlobalEventIndex();
      const indexed = globalIndex;
      const statesToIndex = sessionStates.filter(
        (s) => s.observation.eventCount > 0
      );
      let nextIndex = 0;
      const indexWorker = async (): Promise<void> => {
        while (true) {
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
                archived: isArchivedGlobalSearchSession({
                  id: session.id,
                  ...((session as { archivedAt?: unknown }).archivedAt !==
                  undefined
                    ? {
                        archivedAt: (session as { archivedAt?: unknown })
                          .archivedAt,
                      }
                    : {}),
                  ...(metadata ? { metadata } : {}),
                }),
              }
            );
          } catch (err) {
            logger.warn('跨会话事件搜索：单会话索引跳过', {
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
      await globalIndexCache.set(
        globalCacheKind,
        globalIndexIdentity,
        indexed.toSnapshot()
      );
      searchedSessions = indexed.size;
    } else {
      searchedSessions = globalIndex.size;
    }
    const indexResult = globalIndex.search(q, {
      includeArchived,
      perSessionLimit: 100,
      ...(types && types.length > 0 ? { types } : {}),
      ...(kinds && kinds.length > 0
        ? { kinds: kinds as ('message' | 'tool')[] }
        : {}),
      ...(surfaces && surfaces.length > 0
        ? {
            surfaces: surfaces as ('current' | 'shadowed' | 'log-only')[],
          }
        : {}),
    });
    perSessionHitsTruncated = indexResult.perSessionTruncated;
    const ranked = indexResult.hits;
    const page = paginateGlobalEventHits(ranked, limit, cursor, revision);
    const truncationReasons: string[] = [];
    if (sessionsTruncated) truncationReasons.push('session-limit-300');
    if (perSessionHitsTruncated) truncationReasons.push('per-session-hits-100');
    sendJsonPayload(
      req,
      res,
      {
        ...page,
        searchedSessions,
        filteredSessions: {
          archivedExcluded: filtered.archivedFiltered,
          moduleExcluded: filtered.moduleFiltered,
        },
        truncated: truncationReasons.length > 0,
        truncationReasons,
      },
      200
    );
  } catch (err) {
    logger.warn('跨会话事件搜索失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_global_event_search',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '跨会话事件搜索失败' }));
    }
  }
}
