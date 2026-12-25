import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  deriveSessionInputQueue,
  SESSION_INPUT_STATUS,
} from '@modules/session/kernel/SessionInputQueue';
import type { HandlerCtx } from './handler-utils';
import { sendNotFound } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { sendApiError } from './handler-utils';

const logger = getLogger('infra:http:session-input-queue');

export async function handleGetSessionInputQueue(
  _ctx: HandlerCtx,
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
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const all = deriveSessionInputQueue(events);
    const observation = await coreAPI.getSessionObservation(sessionId);
    sendJsonPayload(
      req,
      res,
      {
        items: all.filter((i) => i.status === SESSION_INPUT_STATUS.queued),
        eventRevision: observation?.observation.eventRevision,
      },
      200
    );
  } catch (err) {
    logger.warn('读取会话输入队列失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_input_queue',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话输入队列失败' }));
    }
  }
}

export async function handleCancelSessionInput(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  inputId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const item = deriveSessionInputQueue(events).find(
      (i) => i.inputId === inputId
    );
    if (!item) {
      sendNotFound(res, 'Queued input not found');
      return;
    }
    if (item.status !== SESSION_INPUT_STATUS.queued) {
      sendApiError(res, {
        status: 409,
        code: 'input_not_queued',
        message: '输入已处理或已取消，无法取消',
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
    const appended = await chatManager.appendStreamEvent(sessionId, {
      type: 'context/steering',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId,
      data: {
        message: item.text,
        text: item.text,
        source: item.source,
        inputId: item.inputId,
        status: SESSION_INPUT_STATUS.canceled,
        createdAt: item.createdAt,
      },
    });
    if (!appended?.ok) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '取消输入落盘失败' }));
      return;
    }
    if (typeof chatManager.ensureDurabilityBarrier === 'function') {
      await chatManager.ensureDurabilityBarrier(sessionId, 'before_next_step');
    }
    sendJsonPayload(_req, res, { ok: true, sessionId, inputId }, 200);
  } catch (err) {
    logger.warn('取消会话输入失败', {
      sessionId,
      inputId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_input_cancel',
      context: { sessionId, inputId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '取消会话输入失败' }));
    }
  }
}
