import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { createDefaultSessionProjectionRegistry } from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendNotFound } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { getSessionProjectionPersistentCache } from './session-log-projection-cache';

const logger = getLogger('infra:http:session-projection');
const registry = createDefaultSessionProjectionRegistry();

/** GET /v1/sessions/:id/projections — 已注册投影元信息 */
export async function handleListSessionProjections(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const session = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) {
      sendNotFound(res, 'Session not found');
      return;
    }
    sendJsonPayload(req, res, { projections: registry.list() }, 200);
  } catch (err) {
    logger.warn('读取投影注册表失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_projection_list',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话投影列表失败' }));
    }
  }
}

/** GET /v1/sessions/:id/projections/:key — 按事件 revision 派生并缓存 */
export async function handleGetSessionProjection(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  key: string
): Promise<void> {
  try {
    if (!registry.has(key)) {
      sendNotFound(res, `Session projection not found: ${key}`);
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const session = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) {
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
    const persistentCache = getSessionProjectionPersistentCache<unknown>();
    const cacheKind =
      key === 'stats'
        ? 'stats'
        : key === 'turnOutline'
          ? 'turn-outline'
          : `projection:${key}`;
    let value = await persistentCache.get(cacheKind, identity);
    let revision = `${identity.generation}:${identity.lastSeq}:${identity.eventCount}`;
    if (value === undefined) {
      const { events } = await coreAPI.getSessionEvents(sessionId, {
        limit: 1_000_000_000,
      });
      const fullIdentity = {
        sessionId,
        generation,
        lastSeq: events.length > 0 ? events[events.length - 1].seq : 0,
        eventCount: events.length,
      };
      value = registry.derive<unknown>(key, events, { generation });
      await persistentCache.set(cacheKind, fullIdentity, value);
      revision = `${fullIdentity.generation}:${fullIdentity.lastSeq}:${fullIdentity.eventCount}`;
    }
    const definition = registry.get<unknown>(key);
    sendJsonPayload(
      req,
      res,
      {
        key,
        stateVersion: definition.stateVersion,
        eventRevision: revision,
        value,
      },
      200
    );
  } catch (err) {
    logger.warn('派生会话投影失败', {
      sessionId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_projection_get',
      context: { sessionId, projectionKey: key },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '派生会话投影失败' }));
    }
  }
}
