import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { isArchivedGlobalSearchSession } from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';

const logger = getLogger('infra:http:session-reference');
const MAX_REFERENCES = 20;

/**
 * GET /v1/sessions/references/resolve?ids=id1,id2
 * 解析跨会话引用目标；按请求顺序返回存在性/标题/归档状态。
 */
export async function handleResolveSessionReferences(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url ?? '/',
      `http://${req.headers.host || 'localhost'}`
    );
    const raw = (url.searchParams.get('ids') ?? '').trim();
    if (!raw) {
      sendBadRequest(res, '缺少 ids 参数');
      return;
    }
    const ids = Array.from(
      new Set(
        raw
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
      )
    );
    if (ids.length === 0) {
      sendBadRequest(res, 'ids 不能为空');
      return;
    }
    if (ids.length > MAX_REFERENCES) {
      sendBadRequest(res, `ids 最多支持 ${MAX_REFERENCES} 个`);
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const sessions = await coreAPI.listSessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const references = ids.map((sessionId) => {
      const session = byId.get(sessionId);
      if (!session) {
        return {
          sessionId,
          exists: false,
          label: sessionId,
          archived: false,
        };
      }
      const metadata = session.metadata as Record<string, unknown> | undefined;
      const archived = isArchivedGlobalSearchSession({
        id: session.id,
        archivedAt:
          typeof metadata?.archivedAt === 'string'
            ? metadata.archivedAt
            : undefined,
        ...(metadata ? { metadata } : {}),
      });
      const moduleType =
        typeof metadata?.moduleType === 'string'
          ? metadata.moduleType
          : 'chat';
      return {
        sessionId,
        exists: true,
        label: session.title || sessionId,
        ...(session.title ? { title: session.title } : {}),
        archived,
        moduleType,
      };
    });
    sendJsonPayload(req, res, { references }, 200);
  } catch (err) {
    logger.warn('解析会话引用失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_reference_resolve',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '解析会话引用失败' }));
    }
  }
}
