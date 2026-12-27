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
import { updateWorkspaceSessionLedger } from './workspaceSessionLedger';
import {
  canUseSessionAsSideChatSource,
  isSideChatUnused,
  nextSideChatTitle,
} from '@modules/session';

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
    // 2026-12-28 Issue #1585（对标 DSH sidechat.fork）：没有已开始轮次的空会话明确拒绝，
    // 不把底层 `invalid boundary` 泄漏给用户。
    const { events: turnStarts } = await coreAPI.getSessionEvents(sessionId, {
      types: ['turn/start'],
      limit: 1,
    });
    if (turnStarts.length === 0) {
      sendApiError(res, {
        status: 409,
        code: 'sidechat_no_started_turn',
        message: '当前会话还没有开始的轮次，请先发送消息后再创建侧边对话',
      });
      return;
    }
    if (!childTitle) {
      const sessions = (await coreAPI.listSessions()) as unknown as Array<{
        id?: string;
        title?: string;
        metadata?: unknown;
      }>;
      const titleCandidates: Array<{
        id?: string;
        title?: string;
        metadata?: unknown;
        used?: boolean;
      }> = [];
      // 2026-12-28 Issue #1686（对标 DSH sidechat）：空白未使用侧会话不占默认标题序号。
      for (const session of sessions) {
        const meta = session.metadata as
          | Record<string, unknown>
          | undefined;
        const isUnarchivedSibling =
          meta?.['sideChat'] === true &&
          meta['parentSessionId'] === sessionId &&
          !meta['archivedAt'];
        if (
          !isUnarchivedSibling ||
          typeof session.id !== 'string' ||
          session.id.length === 0
        ) {
          titleCandidates.push(session);
          continue;
        }
        const seedRaw = meta['seedLength'];
        const seed =
          typeof seedRaw === 'number' &&
          Number.isInteger(seedRaw) &&
          seedRaw >= 0
            ? seedRaw
            : 0;
        try {
          const { events } = await coreAPI.getSessionEvents(session.id, {
            fromSeq: seed + 1,
            limit: 1_000_000_000,
          });
          titleCandidates.push({
            ...session,
            used: !isSideChatUnused(events, seed),
          });
        } catch (err) {
          logger.warn('读取侧会话占用状态失败（标题序号保留计数）', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
          titleCandidates.push(session);
        }
      }
      childTitle = nextSideChatTitle({
        sourceId: sessionId,
        sessions: titleCandidates,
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
    // 2026-12-27 Issue #1297：sidechat 继承项目归属后挂入项目 session ledger
    await updateWorkspaceSessionLedger(
      result.session.id,
      result.session.metadata as Record<string, unknown> | undefined,
      'attach'
    );
    // 2026-12-27 Issue #971：创建侧会话后广播，其他标签页/窗口会话列表同步
    ctx.broadcastEvent('session:created', { id: result.session.id });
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

/**
 * POST /v1/sessions/:id/side-chat/archive-if-unused
 * 2026-12-27 Issue #388（对标 DSH archiveUnused）：关闭未使用空白 sidechat tab 时静默归档。
 */
export async function handleArchiveUnusedSideChat(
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
    const metadata = session.metadata as Record<string, unknown> | undefined;
    if (metadata?.['sideChat'] !== true) {
      sendBadRequest(res, 'session is not a sidechat session');
      return;
    }
    const seedLength =
      typeof metadata['seedLength'] === 'number' ? metadata['seedLength'] : 0;
    // 2026-12-27 Issue #601：只读取分支后事件（seedLength+1 起），避免长种子被
    // 读取窗口截断后把已使用 sidechat 误判 unused。
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      fromSeq: seedLength + 1,
      limit: 1_000_000_000,
    });
    if (!isSideChatUnused(events, seedLength)) {
      sendJsonPayload(req, res, { archived: false, reason: 'used' }, 200);
      return;
    }
    const archivedAt = new Date().toISOString();
    await coreAPI.updateSessionMeta(sessionId, { archivedAt });
    // 2026-12-27 Issue #787：关闭未使用 sidechat 归档后广播，其他标签页同步隐藏
    _ctx.broadcastEvent('session:meta_updated', {
      id: sessionId,
      archivedAt,
    });
    sendJsonPayload(
      req,
      res,
      { archived: true, reason: 'unused', archivedAt },
      200
    );
  } catch (err) {
    logger.warn('归档未使用侧会话失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_sidechat_archive_unused',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '归档未使用侧会话失败' }));
    }
  }
}
