/**
 * 按需回补单条会话消息的更早过程块。
 * GET /v1/sessions/:sessionId/messages/:messageId/blocks?offset=&limit=
 */
import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import { sendJsonPayload } from './jsonResponse';
import { sendNotFound } from './session-handlers-utils';

const SESSION_MESSAGE_BLOCKS_DEFAULT_PAGE_SIZE = 40;
const SESSION_MESSAGE_BLOCKS_MAX_PAGE_SIZE = 80;

export async function handleGetSessionMessageBlocks(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  messageId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const result = await coreAPI.getSessionMessages(sessionId);
    const messages = Array.isArray(result)
      ? result
      : result &&
          typeof result === 'object' &&
          Array.isArray((result as { messages?: unknown }).messages)
        ? (result as { messages: Array<{ id: string; blocks?: unknown }> })
            .messages
        : [];
    const message = messages.find((item) => item.id === messageId);
    if (!message) {
      sendNotFound(res, 'Message not found');
      return;
    }
    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(limitRaw, 1), SESSION_MESSAGE_BLOCKS_MAX_PAGE_SIZE)
      : SESSION_MESSAGE_BLOCKS_DEFAULT_PAGE_SIZE;
    const offsetRaw = Number.parseInt(url.searchParams.get('offset') ?? '', 10);
    const total = blocks.length;
    const start = Number.isFinite(offsetRaw)
      ? Math.min(Math.max(offsetRaw, 0), total)
      : Math.max(0, total - limit);
    const end = Math.min(total, start + limit);
    sendJsonPayload(req, res, {
      blocks: blocks.slice(start, end),
      offset: start,
      total,
      hasEarlier: start > 0,
      hasLater: end < total,
    });
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'get_message_blocks_error',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Failed to load message blocks' },
        })
      );
    }
  }
}
