import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  deriveSessionTurnOutline,
  SessionLogProjectionCache,
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest, sendNotFound } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';

const logger = getLogger('infra:http:session-turn-outline');
const outlineCache = new SessionLogProjectionCache<ReturnType<typeof deriveSessionTurnOutline>>();

/**
 * GET /v1/sessions/:id/turn-outline?limit=N
 * 全日志事件级轮次轮廓：startSeq 精确锚点 + settled 回复预览（排除注入/tool 内容）。
 */
export async function handleGetSessionTurnOutline(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const url = new URL(
      req.url ?? '/',
      `http://${req.headers.host || 'localhost'}`
    );
    const limitRaw = url.searchParams.get('limit');
    let limit: number | undefined;
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        sendBadRequest(res, 'limit must be a positive integer');
        return;
      }
      limit = parsed;
    }
    const observation = await coreAPI.getSessionObservation(sessionId);
    const generation = observation?.observation.generation ?? 1;
    const identity = {
      sessionId,
      generation,
      lastSeq: observation?.observation.lastSeq ?? 0,
      eventCount: observation?.observation.eventCount ?? 0,
    };
    let outline = outlineCache.get('turn-outline', identity);
    if (!outline) {
      const { events } = await coreAPI.getSessionEvents(sessionId, {
        limit: 1_000_000_000,
      });
      const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
      outline = outlineCache.getOrCompute(
        'turn-outline',
        { sessionId, generation, lastSeq, eventCount: events.length },
        () => deriveSessionTurnOutline(events, generation)
      );
    }
    const turns =
      limit && outline.turns.length > limit
        ? outline.turns.slice(outline.turns.length - limit)
        : outline.turns;
    sendJsonPayload(
      req,
      res,
      { ...outline, turns, hasMore: turns.length < outline.totalTurns },
      200
    );
  } catch (err) {
    logger.warn('读取会话 turn outline 失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_turn_outline',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话 turn outline 失败' }));
    }
  }
}
