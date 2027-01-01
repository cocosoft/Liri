import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  advanceReadState,
  buildLineage,
  validateReadSeq,
  type LineageSession,
} from '@modules/session/kernel/SessionOrganization';
import { isSideChatUnused, readMetadataRevision } from '@modules/session';
import { sendApiError, type HandlerCtx } from './handler-utils';
import {
  sendBadRequest,
  sendNotFound,
  tryParseJson,
} from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';

const logger = getLogger('infra:http:session-organization');

async function sessionLastSeq(sessionId: string): Promise<number> {
  const coreAPI = getCoreAPI();
  const obs = await coreAPI.getSessionObservationMeta(sessionId);
  if (obs) return obs.lastSeq;
  const { events } = await coreAPI.getSessionEvents(sessionId, {
    limit: 1_000_000_000,
  });
  return events.length > 0 ? events[events.length - 1].seq : 0;
}

export async function handleGetSessionReadState(
  ctx: HandlerCtx,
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
    const lastSeq = await sessionLastSeq(sessionId);
    const metadata = (session.metadata ?? {}) as Record<string, unknown>;
    const lastReadSeq =
      typeof metadata.lastReadSeq === 'number' &&
      Number.isInteger(metadata.lastReadSeq) &&
      metadata.lastReadSeq >= 0
        ? Math.min(metadata.lastReadSeq, lastSeq)
        : 0;
    const lastReadAt =
      typeof metadata.lastReadAt === 'number' ? metadata.lastReadAt : undefined;
    sendJsonPayload(
      req,
      res,
      {
        sessionId,
        lastReadSeq,
        ...(lastReadAt !== undefined ? { lastReadAt } : {}),
        lastSeq,
        hasUnread: lastSeq > lastReadSeq,
      },
      200
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_read_state',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话读状态失败' }));
    }
  }
}

export async function handleUpdateSessionReadState(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = body ? tryParseJson(body) : {};
    if (!data) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const raw = data.lastReadSeq;
    // #2861：读状态更新使用 expectedMetadataRevision CAS；冲突时重读最新状态重试，
    // 避免并发请求（如 10 与 8 乱序完成）使 lastReadSeq 回退。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const session = await coreAPI.getSession(sessionId, {
        skipMessageCounts: true,
      });
      if (!session) {
        sendNotFound(res, 'Session not found');
        return;
      }
      const lastSeq = await sessionLastSeq(sessionId);
      const metadata = (session.metadata ?? {}) as Record<string, unknown>;
      const current =
        typeof metadata.lastReadSeq === 'number' &&
        Number.isInteger(metadata.lastReadSeq)
          ? Math.min(Math.max(0, metadata.lastReadSeq), lastSeq)
          : 0;
      let requested = lastSeq;
      if (raw !== undefined) {
        if (typeof raw !== 'number' || !validateReadSeq(raw, lastSeq)) {
          sendBadRequest(
            res,
            `lastReadSeq must be an integer in [0, ${lastSeq}]`
          );
          return;
        }
        if (raw < current) {
          sendBadRequest(res, 'lastReadSeq must not move backwards');
          return;
        }
        requested = raw;
      }
      const now = Date.now();
      const state = advanceReadState(current, requested, lastSeq, now);
      const expectedMetadataRevision = readMetadataRevision(metadata);
      try {
        await coreAPI.updateSessionMeta(sessionId, {
          lastReadSeq: state.lastReadSeq,
          lastReadAt: state.lastReadAt,
          expectedMetadataRevision,
        });
      } catch (err) {
        const code =
          err && typeof err === 'object'
            ? (err as { code?: unknown }).code
            : undefined;
        if (code === 'SESSION_METADATA_CONFLICT' && attempt < 2) {
          continue;
        }
        throw err;
      }
      ctx.broadcastEvent('session:meta_updated', {
        id: sessionId,
        lastReadSeq: state.lastReadSeq,
        lastReadAt: state.lastReadAt,
      });
      sendJsonPayload(req, res, { sessionId, ...state, lastSeq }, 200);
      return;
    }
  } catch (err) {
    logger.warn('更新会话读状态失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_read_state_update',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '更新会话读状态失败' }));
    }
  }
}

export async function handleArchiveSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  archive: boolean
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    // 2026-12-28 Issue #1711（对标 DSH 运行中归档先停止）：运行中会话禁止直接归档，
    // 避免归档成功/标签关闭后轮次仍在继续。
    if (
      archive &&
      coreAPI.chatManager?.isSessionStreaming?.(sessionId) === true
    ) {
      sendApiError(res, {
        status: 409,
        code: 'session_streaming',
        message: '会话正在运行，请先停止当前轮次再归档',
      });
      return;
    }
    const archivedAt = archive ? new Date().toISOString() : null;
    await coreAPI.updateSessionMeta(sessionId, { archivedAt });
    // 2026-12-27 Issue #787：广播元数据变更，其他标签页/窗口经 SSE 同步归档状态
    ctx.broadcastEvent('session:meta_updated', { id: sessionId, archivedAt });
    sendJsonPayload(
      req,
      res,
      { ok: true, sessionId, ...(archivedAt ? { archivedAt } : {}) },
      200
    );
    await ctx;
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: archive ? 'session_archive' : 'session_unarchive',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '归档操作失败' }));
    }
  }
}

export async function handleGetSessionLineage(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const sessions =
      (await coreAPI.listSessions()) as unknown as LineageSession[];
    const lineage = buildLineage(sessions, sessionId);
    // 2026-12-28 Issue #1586（对标 DSH sidechat activity）：来源面板只列出已使用且未归档
    // 的侧边对话；按分支后事件判定 used（空白/仅清理事件的不列出）。
    for (const child of lineage.children) {
      if (child.sideChat !== true || child.archivedAt) continue;
      const meta = sessions.find((s) => s.id === child.id)?.metadata as
        | Record<string, unknown>
        | undefined;
      const seedRaw = meta?.seedLength;
      const seed =
        typeof seedRaw === 'number' && Number.isInteger(seedRaw) && seedRaw >= 0
          ? seedRaw
          : 0;
      try {
        const { events } = await coreAPI.getSessionEvents(child.id, {
          fromSeq: seed + 1,
          limit: 1_000_000_000,
        });
        child.used = !isSideChatUnused(events, seed);
      } catch (err) {
        logger.warn('读取侧会话活动状态失败', {
          sessionId: child.id,
          error: err instanceof Error ? err.message : String(err),
        });
        child.used = true;
      }
    }
    sendJsonPayload(req, res, lineage, 200);
    await ctx;
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_lineage',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话血缘失败' }));
    }
  }
}
