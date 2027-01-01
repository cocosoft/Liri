import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  findAttachmentOwnerIds,
  listSessionAttachments,
  normalizeAttachmentIdentityKey,
  normalizeAttachmentType,
  readMetadataRevision,
  removeSessionAttachment,
  SessionMetadataConflictError,
  upsertSessionAttachment,
  validateAttachmentPayload,
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import {
  rejectIfSessionUnavailable,
  sendBadRequest,
  sendNotFound,
  tryParseJson,
} from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';

const logger = getLogger('infra:http:session-attachments');

function sendConflict(res: http.ServerResponse, err: unknown): void {
  const conflict = err as Error & {
    expectedRevision?: number;
    currentRevision?: number;
  };
  res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(
    JSON.stringify({
      error: {
        code: 'SESSION_METADATA_CONFLICT',
        message: conflict.message,
        expectedRevision: conflict.expectedRevision,
        currentRevision: conflict.currentRevision,
      },
    })
  );
}

async function loadSession(
  coreAPI: ReturnType<typeof getCoreAPI>,
  sessionId: string,
  res: http.ServerResponse
) {
  // #2857：附件端点复用统一会话归属/存在性 guard（跨身份 404，不泄露附件内容）
  if (
    await rejectIfSessionUnavailable(
      coreAPI as unknown as {
        chatManager?: { canUseSession?: (id: string) => Promise<boolean> };
      },
      sessionId,
      res
    )
  ) {
    return null;
  }
  await coreAPI.ensureSessionsLoaded();
  const session = await coreAPI.getSession(sessionId, {
    skipMessageCounts: true,
  });
  if (!session) {
    sendNotFound(res, 'Session not found');
    return null;
  }
  return session;
}

export async function handleListSessionAttachments(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    let type: string | undefined;
    const typeRaw = url.searchParams.get('type');
    if (typeRaw !== null) {
      try {
        type = normalizeAttachmentType(typeRaw);
      } catch (err) {
        // @ignore-catch — 非法 type 参数已通过 sendBadRequest 返回 400
        sendBadRequest(
          res,
          err instanceof Error ? err.message : 'invalid type'
        );
        return;
      }
    }
    let limit: number | undefined;
    const limitRaw = url.searchParams.get('limit');
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        sendBadRequest(res, 'limit must be a positive integer');
        return;
      }
      limit = parsed;
    }
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const coreAPI = getCoreAPI();
    const session = await loadSession(coreAPI, sessionId, res);
    if (!session) return;
    const result = listSessionAttachments(session.metadata, {
      ...(type ? { type } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    });
    sendJsonPayload(req, res, result, 200);
  } catch (err) {
    logger.warn('读取会话附件失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_attachments_list',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话附件失败' }));
    }
  }
}

export async function handleUpsertSessionAttachment(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    let expectedRevision: number | undefined;
    if (data.expectedMetadataRevision !== undefined) {
      if (
        typeof data.expectedMetadataRevision !== 'number' ||
        !Number.isInteger(data.expectedMetadataRevision) ||
        data.expectedMetadataRevision < 0
      ) {
        sendBadRequest(
          res,
          'expectedMetadataRevision must be a non-negative integer'
        );
        return;
      }
      expectedRevision = data.expectedMetadataRevision;
    }
    let type: string;
    let identityKey: string;
    let payload: Record<string, unknown>;
    try {
      type = normalizeAttachmentType(data.type);
      identityKey = normalizeAttachmentIdentityKey(data.identityKey);
      payload = validateAttachmentPayload(data.payload);
    } catch (err) {
      // @ignore-catch — 非法附件输入已通过 sendBadRequest 返回 400
      sendBadRequest(
        res,
        err instanceof Error ? err.message : 'invalid attachment'
      );
      return;
    }
    const coreAPI = getCoreAPI();
    const session = await loadSession(coreAPI, sessionId, res);
    if (!session) return;
    const expected = expectedRevision ?? readMetadataRevision(session.metadata);
    const upserted = upsertSessionAttachment(
      session.metadata,
      { type, identityKey, payload },
      Date.now()
    );
    await coreAPI.updateSessionMeta(sessionId, {
      attachments: upserted.attachments,
      expectedMetadataRevision: expected,
    });
    // 2026-12-27 Issue #825：广播 metadata 变更，其他窗口附件/ revision 同步
    ctx.broadcastEvent('session:meta_updated', { id: sessionId });
    sendJsonPayload(
      req,
      res,
      {
        attachment: upserted.attachment,
        created: upserted.created,
      },
      200
    );
  } catch (err) {
    if (err instanceof SessionMetadataConflictError) {
      sendConflict(res, err);
      return;
    }
    logger.warn('写入会话附件失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_attachments_upsert',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '写入会话附件失败' }));
    }
  }
}

export async function handleDeleteSessionAttachment(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  typeRaw: string,
  identityKeyRaw: string
): Promise<void> {
  try {
    let type: string;
    let identityKey: string;
    try {
      type = normalizeAttachmentType(typeRaw);
      identityKey = normalizeAttachmentIdentityKey(identityKeyRaw);
    } catch (err) {
      // @ignore-catch — 非法附件标识已通过 sendBadRequest 返回 400
      sendBadRequest(
        res,
        err instanceof Error ? err.message : 'invalid attachment'
      );
      return;
    }
    const coreAPI = getCoreAPI();
    const session = await loadSession(coreAPI, sessionId, res);
    if (!session) return;
    const removed = removeSessionAttachment(
      session.metadata,
      type,
      identityKey
    );
    if (!removed.removed) {
      sendJsonPayload(req, res, { removed: false }, 200);
      return;
    }
    await coreAPI.updateSessionMeta(sessionId, {
      attachments: removed.attachments,
      expectedMetadataRevision: readMetadataRevision(session.metadata),
    });
    // 2026-12-27 Issue #825：广播 metadata 变更，其他窗口附件/ revision 同步
    _ctx.broadcastEvent('session:meta_updated', { id: sessionId });
    sendJsonPayload(req, res, { removed: true }, 200);
  } catch (err) {
    if (err instanceof SessionMetadataConflictError) {
      sendConflict(res, err);
      return;
    }
    logger.warn('删除会话附件失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_attachments_delete',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '删除会话附件失败' }));
    }
  }
}

export async function handleFindSessionAttachmentOwners(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    let type: string;
    let identityKey: string;
    try {
      type = normalizeAttachmentType(url.searchParams.get('type'));
      identityKey = normalizeAttachmentIdentityKey(
        url.searchParams.get('identityKey')
      );
    } catch (err) {
      // @ignore-catch — 非法查询参数已通过 sendBadRequest 返回 400
      sendBadRequest(
        res,
        err instanceof Error ? err.message : 'invalid attachment'
      );
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const sessions = await coreAPI.listSessions();
    const sessionIds = findAttachmentOwnerIds(
      sessions.map((s) => ({
        id: s.id,
        metadata: s.metadata as unknown,
      })),
      type,
      identityKey
    );
    sendJsonPayload(req, res, { sessionIds }, 200);
  } catch (err) {
    logger.warn('查询附件所属会话失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_attachment_owners',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '查询附件所属会话失败' }));
    }
  }
}
