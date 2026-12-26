import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { readRequestBody, sendApiError, sendError } from './handler-utils';
import { sendJsonPayload } from './jsonResponse';

/** GET /v1/sessions/trash */
export async function handleListSessionTrash(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const items = await getCoreAPI().listSessionTrash();
    sendJsonPayload(req, res, { items }, 200);
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_trash_list',
      rethrow: false,
    });
    sendError(res, err, 500);
  }
}

/** POST /v1/sessions/:id/restore */
export async function handleRestoreSessionTrash(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    let trashId: string | undefined;
    const rawBody = (await readRequestBody(req)).trim();
    if (rawBody) {
      try {
        const parsed = JSON.parse(rawBody) as { trashId?: unknown };
        if (typeof parsed?.trashId === 'string' && parsed.trashId.trim()) {
          trashId = parsed.trashId.trim();
        } else if (parsed?.trashId !== undefined) {
          sendApiError(res, {
            status: 400,
            code: 'SESSION_TRASH_INVALID',
            message: '回收站条目无效',
          });
          return;
        }
      } catch {
        // @ignore-catch — 非法 JSON body 直接返回 400，不进入通用错误上报
        sendApiError(res, {
          status: 400,
          code: 'SESSION_TRASH_INVALID',
          message: '回收站条目无效',
        });
        return;
      }
    }
    const result = await getCoreAPI().restoreSessionFromTrash(
      sessionId,
      trashId
    );
    if (result.ok) {
      sendJsonPayload(req, res, { ok: true, sessionId }, 200);
      return;
    }
    if (result.reason === 'not_found') {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_TRASH_NOT_FOUND',
        message: '回收站中未找到该会话',
      });
      return;
    }
    if (result.reason === 'already_exists') {
      sendApiError(res, {
        status: 409,
        code: 'SESSION_ALREADY_EXISTS',
        message: '该会话已存在',
      });
      return;
    }
    sendApiError(res, {
      status: 400,
      code: 'SESSION_TRASH_INVALID',
      message: '回收站条目无效',
    });
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_trash_restore',
      context: { sessionId },
      rethrow: false,
    });
    sendError(res, err, 500);
  }
}
