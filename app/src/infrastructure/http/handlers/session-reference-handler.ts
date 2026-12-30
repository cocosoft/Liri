import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  buildSessionReferenceContext,
  isArchivedGlobalSearchSession,
} from '@modules/session';
import { resolveSessionModuleType } from '@modules/session/types/sessionModuleType';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';

const logger = getLogger('infra:http:session-reference');
const MAX_REFERENCES = 20;

/**
 * GET /v1/sessions/references/resolve?ids=id1,id2
 * 解析跨会话引用目标；按请求顺序返回存在性/标题/归档状态。
 */
/**
 * GET /v1/sessions/references/context?ids=a,b&maxMessages=5&maxChars=20000
 * 构建带脱敏与预算裁剪的跨会话引用只读上下文快照。
 */
export async function handleGetSessionReferenceContext(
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
    const maxMessages = Math.max(
      1,
      Math.min(
        Number.parseInt(url.searchParams.get('maxMessages') ?? '5', 10) || 5,
        20
      )
    );
    const maxChars = Math.max(
      100,
      Math.min(
        Number.parseInt(url.searchParams.get('maxChars') ?? '20000', 10) ||
          20000,
        100_000
      )
    );
    const maxTokens = Math.max(
      1,
      Math.min(
        Number.parseInt(url.searchParams.get('maxTokens') ?? '8000', 10) ||
          8000,
        50_000
      )
    );
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const sessions = await coreAPI.listSessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const sources = [];
    for (const sessionId of ids) {
      const session = byId.get(sessionId);
      if (!session) {
        sources.push({
          sessionId,
          exists: false,
          messages: [],
          messageCount: 0,
        });
        continue;
      }
      const metadata = session.metadata as Record<string, unknown> | undefined;
      const topArchivedAt = (session as { archivedAt?: unknown }).archivedAt;
      const archived = isArchivedGlobalSearchSession({
        id: session.id,
        ...(topArchivedAt !== undefined
          ? { archivedAt: topArchivedAt }
          : typeof metadata?.archivedAt === 'string'
            ? { archivedAt: metadata.archivedAt }
            : {}),
        ...(metadata ? { metadata } : {}),
      });
      const { messages } = await coreAPI.getSessionMessages(sessionId, {
        limit: maxMessages,
      });
      sources.push({
        sessionId,
        label: session.title || sessionId,
        exists: true,
        archived,
        messageCount: messages.length,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      });
    }
    const context = buildSessionReferenceContext(sources, {
      maxMessagesPerSession: maxMessages,
      maxChars,
      maxTokens,
    });
    sendJsonPayload(req, res, context, 200);
  } catch (err) {
    logger.warn('构建会话引用上下文失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_reference_context',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '构建会话引用上下文失败' }));
    }
  }
}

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
      const topArchivedAt = (session as { archivedAt?: unknown }).archivedAt;
      const archived = isArchivedGlobalSearchSession({
        id: session.id,
        ...(topArchivedAt !== undefined
          ? { archivedAt: topArchivedAt }
          : typeof metadata?.archivedAt === 'string'
            ? { archivedAt: metadata.archivedAt }
            : {}),
        ...(metadata ? { metadata } : {}),
      });
      // issue #2053：复用统一 moduleType 推导（legacy 项目会话识别为 project）
      const moduleType = resolveSessionModuleType(metadata);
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
