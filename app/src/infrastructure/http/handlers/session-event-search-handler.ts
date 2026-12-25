import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  SessionEventLogSearchIndex,
  SessionLogProjectionCache,
  type SessionEventLogSearchIndexSnapshot,
} from '@modules/session';
import { getSessionProjectionPersistentCache } from './session-log-projection-cache';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest, sendNotFound } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';

const logger = getLogger('infra:http:session-event-search');
const VALID_KINDS = new Set(['message', 'tool']);
const VALID_SURFACES = new Set(['current', 'shadowed', 'log-only']);
const searchIndexCache =
  new SessionLogProjectionCache<SessionEventLogSearchIndex>(32);

/**
 * GET /v1/sessions/:id/events/search?q=&types=&kinds=&limit=&cursor=
 * 全日志结构化事件搜索：消息/工具调用/工具结果；稳定 cursor；返回精确事件 seq。
 */
export async function handleSearchSessionEvents(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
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
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const observation = await coreAPI.getSessionObservation(sessionId);
    const generation = observation?.observation.generation ?? 1;
    const identity = {
      sessionId,
      generation,
      lastSeq: observation?.observation.lastSeq ?? 0,
      eventCount: observation?.observation.eventCount ?? 0,
    };
    const persistentSearchCache =
      getSessionProjectionPersistentCache<SessionEventLogSearchIndexSnapshot>();
    let index = searchIndexCache.get('event-search', identity);
    if (!index) {
      const snapshot = await persistentSearchCache.get(
        'event-search',
        identity
      );
      if (snapshot) {
        index =
          SessionEventLogSearchIndex.fromSnapshot(snapshot, generation) ??
          undefined;
      }
      if (index) searchIndexCache.set('event-search', identity, index);
    }
    if (!index) {
      const { events } = await coreAPI.getSessionEvents(sessionId, {
        limit: 1_000_000_000,
      });
      const fullIdentity = {
        sessionId,
        generation,
        lastSeq: events.length > 0 ? events[events.length - 1].seq : 0,
        eventCount: events.length,
      };
      index = searchIndexCache.getOrCompute(
        'event-search',
        fullIdentity,
        () => new SessionEventLogSearchIndex(events, generation)
      );
      await persistentSearchCache.set(
        'event-search',
        fullIdentity,
        index.toSnapshot()
      );
    }
    const result = index.searchEvents(q, {
      limit,
      ...(cursor ? { cursor } : {}),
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
    sendJsonPayload(req, res, result, 200);
  } catch (err) {
    logger.warn('会话事件搜索失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_event_search',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '会话事件搜索失败' }));
    }
  }
}
