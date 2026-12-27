import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from './handler-utils';
import {
  sendBadRequest,
  sendNotFound,
  tryParseJson,
} from './session-handlers-utils';
import { sendApiError } from './handler-utils';
import { sendJsonPayload } from './jsonResponse';
import {
  canUseSessionAsSideChatSource,
  nextSideChatTitle,
} from '@modules/session/gateway/sideChatPolicy';

const logger = getLogger('infra:http:session-sidechat');

/**
 * POST /v1/sessions/:id/side-chat
 * body: { childTitle?: string }
 * 2026-12-26（DSH sidechat）：从源会话当前事件 fork 出带 sideChat 标记的侧会话。
 */
export async function handleCreateSideChat(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = body.trim().length > 0 ? tryParseJson(body) : {};
    if (!data) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    let childTitle: string | undefined;
    if (data.childTitle !== undefined) {
      if (typeof data.childTitle !== 'string') {
        sendBadRequest(res, 'childTitle must be a string');
        return;
      }
      if (data.childTitle.trim().length > 0)
        childTitle = data.childTitle.trim();
    }
    let titlePrefix: string | undefined;
    if (data.titlePrefix !== undefined) {
      if (typeof data.titlePrefix !== 'string') {
        sendBadRequest(res, 'titlePrefix must be a string');
        return;
      }
      if (data.titlePrefix.trim().length > 0) {
        titlePrefix = data.titlePrefix.trim();
      }
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const source = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!source) {
      sendNotFound(res, 'Session not found');
      return;
    }
    if (!canUseSessionAsSideChatSource(source)) {
      sendBadRequest(
        res,
        'a side conversation cannot be created from a sidechat session'
      );
      return;
    }
    if (!childTitle) {
      const sessions = await coreAPI.listSessions();
      childTitle = nextSideChatTitle({
        sourceId: sessionId,
        sessions,
        ...(titlePrefix ? { titlePrefix } : {}),
      });
    }
    const result = await coreAPI.forkSession(sessionId, {
      sideChat: true,
      ...(childTitle ? { childTitle } : {}),
    });
    if (!result.success || !result.session) {
      sendApiError(res, {
        status: 409,
        code: 'sidechat_fork_failed',
        message: result.error ?? '创建侧会话失败',
      });
      return;
    }
    sendJsonPayload(
      req,
      res,
      {
        success: true,
        sessionId: result.session.id,
        boundary: result.boundary,
        copied: result.copied,
        sideChat: true,
      },
      201
    );
  } catch (err) {
    logger.warn('创建侧会话失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_sidechat_create',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '创建侧会话失败' }));
    }
  }
}
