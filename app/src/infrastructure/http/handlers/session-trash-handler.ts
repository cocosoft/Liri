import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { sendApiError, sendError } from './handler-utils';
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
    const result = await getCoreAPI().restoreSessionFromTrash(sessionId);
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
