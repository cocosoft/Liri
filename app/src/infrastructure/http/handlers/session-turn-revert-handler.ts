import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { planSessionTurnRevert } from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import {
  sendBadRequest,
  sendNotFound,
  tryParseJson,
} from './session-handlers-utils';
import { sendApiError } from './handler-utils';
import { sendJsonPayload } from './jsonResponse';
import { getCachedSessionEvents } from './sessionEventLogCache';

const logger = getLogger('infra:http:session-turn-revert');

/**
 * POST /v1/sessions/:id/revert-turn
 * body: { beforeTurnId?: string; beforeTurnIndex?: number }
 * 2026-12-25：就地 turn 级历史前缀替换（append-only 区间标记，旧事件完整保留）。
 */
export async function handleRevertSessionTurn(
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
    const target = {
      ...(typeof data.beforeTurnId === 'string'
        ? { beforeTurnId: data.beforeTurnId }
        : {}),
      ...(typeof data.beforeTurnIndex === 'number'
        ? { beforeTurnIndex: data.beforeTurnIndex }
        : {}),
    };
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    // 2026-12-27 Issue #1116：流式中的 turn 事件仍在持续写入，回退区间会隐藏其前半段
    // 却保留后续 seq 事件 ⇒ 派生历史与运行态不一致。与工作目录变更同口径 fail-closed。
    const streamProbe = coreAPI.getChatManager() as unknown as
      | { isSessionStreaming?: (sid: string) => boolean }
      | undefined;
    if (streamProbe?.isSessionStreaming?.(sessionId) === true) {
      sendApiError(res, {
        status: 409,
        code: 'SESSION_STREAMING',
        message: '会话正在输出中，结束后才能回退历史',
      });
      return;
    }
    const events = await getCachedSessionEvents(sessionId);
    const plan = planSessionTurnRevert(events, target);
    if (!plan.ok) {
      if (plan.reason === 'turn_not_found') {
        sendNotFound(res, plan.message);
        return;
      }
      sendApiError(res, {
        status: plan.reason === 'nothing_to_revert' ? 409 : 400,
        code: plan.reason,
        message: plan.message,
      });
      return;
    }
    const chatManager = coreAPI.getChatManager() as unknown as {
      appendStreamEvent?: (
        sid: string,
        event: Record<string, unknown>
      ) => Promise<{ ok?: boolean; reason?: string } | undefined>;
      ensureDurabilityBarrier?: (
        sid: string,
        boundary: string
      ) => Promise<void>;
    };
    if (typeof chatManager.appendStreamEvent !== 'function') {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: '会话事件写入不可用',
      });
      return;
    }
    const now = Date.now();
    const appended = await chatManager.appendStreamEvent(sessionId, {
      type: 'context/compaction',
      schemaVersion: 1,
      seq: 0,
      time: now,
      sessionId,
      sourceEventSeqs: plan.sourceEventSeqs,
      data: plan.eventData,
    });
    if (!appended || (typeof appended === 'object' && appended.ok === false)) {
      sendApiError(res, {
        status: 500,
        code: 'session_persist_failed',
        message: '回退事件落盘失败',
      });
      return;
    }
    if (typeof chatManager.ensureDurabilityBarrier === 'function') {
      await chatManager.ensureDurabilityBarrier(sessionId, 'before_next_step');
    }
    // issue #1977：回退落盘后广播刷新事件，让其他窗口刷新历史消息
    ctx.broadcastEvent?.('session:compacted', { id: sessionId });
    const observation = await coreAPI.getSessionObservationMeta(sessionId);
    sendJsonPayload(
      req,
      res,
      {
        ok: true,
        sessionId,
        boundary: plan.boundary,
        removedFromSeq: plan.removedFromSeq,
        removedToSeq: plan.removedToSeq,
        removedEventCount: plan.removedEventCount,
        targetTurn: plan.targetTurn,
        eventRevision: observation?.eventRevision,
      },
      200
    );
  } catch (err) {
    logger.warn('回退会话 turn 失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_turn_revert',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '回退会话 turn 失败' }));
    }
  }
}
