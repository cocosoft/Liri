import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from './handler-utils';
import { sendNotFound } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';

const logger = getLogger('infra:http:session-observation');

/**
 * GET /v1/sessions/:id/observation — 会话读取切面 opening 快照。
 * 只读：不写事件、不改投影；返回 observation + liveTurnSnapshot（与 SessionFollowOpening 同形）。
 */
export async function handleGetSessionObservation(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const payload = await getCoreAPI().getSessionObservation(sessionId);
    if (!payload) {
      sendNotFound(res, 'Session observation not found');
      return;
    }
    sendJsonPayload(req, res, payload, 200);
  } catch (err) {
    logger.warn('读取会话 observation 失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_observation',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话 observation 失败' }));
    }
  }
}
