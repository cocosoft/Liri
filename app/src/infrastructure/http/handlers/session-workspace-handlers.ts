/**
 * 会话工作目录只读接口（2026-12-05，方案 `会话工作目录显示与修改-方案.md` §5.2）。
 *
 * `GET /v1/sessions/:id/workspace`
 *   → `{ effectiveCwd, source, configuredWorkspace, projectId, roots, status, strict, isStreaming }`
 *
 * 分层：handler 属 infrastructure（service 层），解析实现属 app 层 ⇒ 一律经 `CoreAPI` 端口，
 * 本文件不 import `@modules/chat/**`。
 */
import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { sendNotFound } from './session-handlers-utils';

export async function handleGetSessionWorkspace(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    // 与会话详情同口径：先确保会话已载入（注册宿主可解析）+ 持久层仍存在/归属当前身份
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const info = await coreAPI.getSessionWorkspaceInfo(sessionId);
    if (!info) {
      sendNotFound(res, 'Session not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(info));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'get_session_workspace',
      context: { sessionId },
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Internal server error',
      });
    }
  }
}
