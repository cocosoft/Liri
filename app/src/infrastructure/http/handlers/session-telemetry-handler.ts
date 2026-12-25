import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  buildSessionTelemetryExport,
  serializeSessionTelemetryExport,
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest, sendNotFound } from './session-handlers-utils';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';

const logger = getLogger('infra:http:session-telemetry');

/** GET /v1/sessions/:id/telemetry?format=json|jsonl&redact=1 */
export async function handleGetSessionTelemetry(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const formatRaw = (url.searchParams.get('format') ?? 'json').trim();
    if (formatRaw !== 'json' && formatRaw !== 'jsonl') {
      sendBadRequest(res, 'format must be json or jsonl');
      return;
    }
    const redactRaw = url.searchParams.get('redact');
    const redact = !(
      redactRaw === '0' ||
      redactRaw === 'false'
    );
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const session = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const exported = buildSessionTelemetryExport({
      sessionId,
      ...(session.title ? { title: session.title } : {}),
      events,
      redact,
    });
    const payload = serializeSessionTelemetryExport(exported, formatRaw);
    res.writeHead(200, {
      'Content-Type':
        formatRaw === 'jsonl'
          ? 'application/x-ndjson; charset=utf-8'
          : 'application/json; charset=utf-8',
    });
    res.end(payload);
  } catch (err) {
    logger.warn('读取会话遥测失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_telemetry_export',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话遥测失败' }));
    }
  }
}
