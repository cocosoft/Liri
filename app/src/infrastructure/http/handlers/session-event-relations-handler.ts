import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { buildSessionEventTrace } from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest, sendNotFound } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';

const logger = getLogger('infra:http:session-event-relations');

/**
 * GET /v1/sessions/:id/events/:seq/trace
 * 2026-12-25：事件关系追踪（source/derived/shadowed/替换链），只读派生视图。
 */
export async function handleGetSessionEventTrace(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  seqRaw: string
): Promise<void> {
  try {
    const seq = Number.parseInt(seqRaw, 10);
    if (!Number.isFinite(seq) || seq <= 0 || String(seq) !== seqRaw) {
      sendBadRequest(res, 'seq must be a positive integer');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const trace = buildSessionEventTrace(events, seq);
    if (!trace) {
      sendNotFound(res, `Event not found: ${seq}`);
      return;
    }
    sendJsonPayload(req, res, trace, 200);
  } catch (err) {
    logger.warn('读取会话事件关系失败', {
      sessionId,
      seq: seqRaw,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_event_relations',
      context: { sessionId, seq: seqRaw },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话事件关系失败' }));
    }
  }
}
