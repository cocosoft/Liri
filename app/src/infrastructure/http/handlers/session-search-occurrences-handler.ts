import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { searchSessionOccurrences } from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest, sendNotFound } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';

const logger = getLogger('infra:http:session-search-occurrences');

/** GET /v1/sessions/:id/search/occurrences?q=&limit=&cursor=&caseSensitive= */
export async function handleSearchSessionOccurrences(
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
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const caseSensitive = url.searchParams.get('caseSensitive') === 'true';
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const result = searchSessionOccurrences(events, q, {
      limit,
      ...(cursor ? { cursor } : {}),
      caseSensitive,
    });
    sendJsonPayload(req, res, result, 200);
  } catch (err) {
    logger.warn('会话 occurrence 搜索失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_search_occurrences',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '会话 occurrence 搜索失败' }));
    }
  }
}
