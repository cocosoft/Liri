import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { exportSessionTranscript } from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest, sendNotFound } from './session-handlers-utils';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';

const logger = getLogger('infra:http:session-export');

/**
 * GET /v1/sessions/:id/export?format=md|json&redact=1
 * 只读导出会话转录（默认 Markdown、默认脱敏；排除 system/thinking）。
 */
export async function handleExportSessionTranscript(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const formatRaw = (url.searchParams.get('format') ?? 'md').toLowerCase();
    let format: 'md' | 'json';
    if (formatRaw === 'md' || formatRaw === 'markdown') format = 'md';
    else if (formatRaw === 'json') format = 'json';
    else {
      sendBadRequest(res, 'format 仅支持 md/json');
      return;
    }
    const redactRaw = url.searchParams.get('redact');
    const redact = !(redactRaw === '0' || redactRaw === 'false');
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const session = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { messages } = await coreAPI.getSessionMessages(sessionId, {
      limit: 1_000_000_000,
    });
    const result = exportSessionTranscript(
      messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        timestamp: m.timestamp,
        blocks: m.blocks,
        tool_calls: m.tool_calls,
      })),
      {
        sessionId,
        ...(typeof session.title === 'string' ? { title: session.title } : {}),
      },
      { format, redact }
    );
    const filename = `session-${sessionId}.${format === 'json' ? 'json' : 'md'}`;
    const body = Buffer.from(result.content, 'utf8');
    res.writeHead(200, {
      'Content-Type': result.contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(body.length),
      'X-Export-Redacted-Count': String(result.redactedCount),
    });
    res.end(body);
  } catch (err) {
    logger.warn('导出会话转录失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_export_transcript',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '导出会话转录失败' }));
    }
  }
}
