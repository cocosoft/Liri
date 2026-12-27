import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  readAutoResumeState,
  readMetadataRevision,
  SessionMetadataConflictError,
  summarizeRecoveryCandidateDecision,
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import {
  sendBadRequest,
  sendNotFound,
  tryParseJson,
} from './session-handlers-utils';
import { sendApiError } from './handler-utils';
import { sendJsonPayload } from './jsonResponse';

const logger = getLogger('infra:http:session-recovery');

/**
 * GET /v1/sessions/recovery/candidates
 * 2026-12-25（对标 DSH recovery card）：列出待恢复检查点及策略决策。
 */
export async function handleListRecoveryCandidates(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const { resumeManager } = await import('@modules/query/ResumeManager.js');
    const { inboxManager, INBOX_STATUS_PENDING } =
      await import('@openliri/service/runtime/InboxManager');
    const candidates = await resumeManager.scanPending();
    const result = [];
    for (const candidate of candidates) {
      const session = await coreAPI.getSession(candidate.sessionId, {
        skipMessageCounts: true,
      });
      const state = readAutoResumeState(session?.metadata);
      let pendingApprovals = 0;
      try {
        const pending = await inboxManager.list({
          sessionId: candidate.sessionId,
          status: INBOX_STATUS_PENDING,
          limit: 1,
        });
        pendingApprovals = pending.total;
      } catch (err) {
        // @ignore-catch — 待审批计数失败不阻断候选列表，按 0 保守展示并记录日志
        logger.warn('恢复候选：读取待审批计数失败', {
          sessionId: candidate.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      const decision = summarizeRecoveryCandidateDecision(
        state,
        pendingApprovals
      );
      result.push({
        sessionId: candidate.sessionId,
        title: session?.title,
        checkpointId: candidate.checkpoint.id,
        checkpointCreatedAt: candidate.checkpoint.createdAt,
        phase: candidate.checkpoint.phase,
        stopType: candidate.stopType,
        age: candidate.age,
        mode: state.mode,
        attempts: state.attempts,
        settled: state.settled,
        pendingApprovals,
        decision: {
          action: decision.action,
          reason: decision.reason,
        },
      });
    }
    sendJsonPayload(req, res, { candidates: result }, 200);
  } catch (err) {
    logger.warn('读取恢复候选失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_recovery_candidates',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取恢复候选失败' }));
    }
  }
}

/**
 * POST /v1/sessions/:id/recovery-decision
 * body: { mode?, resetAttempts?, settled?, expectedMetadataRevision? }
 * 人工设置恢复策略/重置崩溃循环计数/标记已收尾。
 */
export async function handleSetRecoveryDecision(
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
    let mode: 'resume' | 'ask' | 'off' | undefined;
    if (data.mode !== undefined) {
      if (
        data.mode !== 'resume' &&
        data.mode !== 'ask' &&
        data.mode !== 'off'
      ) {
        sendBadRequest(res, 'mode must be "resume" | "ask" | "off"');
        return;
      }
      mode = data.mode;
    }
    if (
      data.resetAttempts !== undefined &&
      typeof data.resetAttempts !== 'boolean'
    ) {
      sendBadRequest(res, 'resetAttempts must be a boolean');
      return;
    }
    if (data.settled !== undefined && typeof data.settled !== 'boolean') {
      sendBadRequest(res, 'settled must be a boolean');
      return;
    }
    if (
      mode === undefined &&
      data.resetAttempts !== true &&
      data.settled === undefined
    ) {
      sendBadRequest(res, 'mode, resetAttempts or settled is required');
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
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const session = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const expected = expectedRevision ?? readMetadataRevision(session.metadata);
    const patch: Record<string, unknown> = {
      ...(mode !== undefined ? { autoResumeMode: mode } : {}),
      ...(data.resetAttempts === true
        ? { autoResumeAttempts: 0, autoResumeLastAttemptAt: 0 }
        : {}),
      ...(data.settled !== undefined
        ? { autoResumeSettled: data.settled as boolean }
        : {}),
      expectedMetadataRevision: expected,
    };
    await coreAPI.updateSessionMeta(sessionId, patch);
    // 2026-12-27 Issue #825：广播 metadata 变更，其他窗口恢复策略/revision 同步
    ctx.broadcastEvent('session:meta_updated', { id: sessionId });
    const nextMetadata = {
      ...(session.metadata as Record<string, unknown> | undefined),
      ...(mode !== undefined ? { autoResumeMode: mode } : {}),
      ...(data.resetAttempts === true
        ? { autoResumeAttempts: 0, autoResumeLastAttemptAt: 0 }
        : {}),
      ...(data.settled !== undefined
        ? { autoResumeSettled: data.settled as boolean }
        : {}),
    };
    sendJsonPayload(
      req,
      res,
      {
        ok: true,
        sessionId,
        state: readAutoResumeState(nextMetadata),
        metadataRevision: expected + 1,
      },
      200
    );
  } catch (err) {
    if (err instanceof SessionMetadataConflictError) {
      res.writeHead(409, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'SESSION_METADATA_CONFLICT',
            message: err.message,
            expectedRevision: err.expectedRevision,
            currentRevision: err.currentRevision,
          },
        })
      );
      return;
    }
    logger.warn('设置恢复决策失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_recovery_decision',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '设置恢复决策失败' }));
    }
  }
}
