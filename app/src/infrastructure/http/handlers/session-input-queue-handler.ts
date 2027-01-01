import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  deriveSessionInputQueue,
  planSessionInputReorder,
  planSessionInputStart,
  planSessionInputUpdate,
  readSessionQueueEvents,
  SESSION_INPUT_STATUS,
} from '@modules/session/kernel/SessionInputQueue';
import type { HandlerCtx } from './handler-utils';
import {
  sendBadRequest,
  sendNotFound,
  tryParseJson,
} from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { sendApiError } from './handler-utils';

const logger = getLogger('infra:http:session-input-queue');

type QueueChatManager = {
  appendStreamEvent?: (
    sid: string,
    event: Record<string, unknown>
  ) => Promise<{ ok?: boolean; reason?: string } | undefined>;
  ensureDurabilityBarrier?: (sid: string, boundary: string) => Promise<void>;
  isSessionStreaming?: (sid: string) => boolean;
};

function getQueueChatManager(
  coreAPI: ReturnType<typeof getCoreAPI>
): QueueChatManager {
  return coreAPI.getChatManager() as unknown as QueueChatManager;
}

/** issue #1983：队列变更后广播 SSE，跨窗口实时刷新（轮询仅作兜底） */
function notifyInputQueueUpdated(
  ctx: HandlerCtx | undefined,
  sessionId: string
): void {
  try {
    ctx?.broadcastEvent?.('session:input_queue_updated', { sessionId });
  } catch {
    // 广播失败不影响已落盘的队列变更
  }
}

async function appendQueueEvent(
  coreAPI: ReturnType<typeof getCoreAPI>,
  sessionId: string,
  data: Record<string, unknown>
): Promise<boolean> {
  const chatManager = getQueueChatManager(coreAPI);
  if (typeof chatManager.appendStreamEvent !== 'function') return false;
  const now = Date.now();
  const appended = await chatManager.appendStreamEvent(sessionId, {
    type: 'context/steering',
    schemaVersion: 1,
    seq: 0,
    time: now,
    sessionId,
    data,
  });
  if (!appended || (typeof appended === 'object' && appended.ok === false)) {
    return false;
  }
  if (typeof chatManager.ensureDurabilityBarrier === 'function') {
    await chatManager.ensureDurabilityBarrier(sessionId, 'before_next_step');
  }
  return true;
}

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
    const events = await readSessionQueueEvents(coreAPI, sessionId);
    const all = deriveSessionInputQueue(events);
    const observation = await coreAPI.getSessionObservationMeta(sessionId);
    sendJsonPayload(
      req,
      res,
      {
        items: all.filter((i) => i.status === SESSION_INPUT_STATUS.queued),
        eventRevision: observation?.eventRevision,
        queueRevision: observation?.eventRevision,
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

export async function handleUpdateSessionInput(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  inputId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data || typeof data.text !== 'string' || !data.text.trim()) {
      sendBadRequest(res, 'text must be a non-empty string');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const events = await readSessionQueueEvents(coreAPI, sessionId);
    const plan = planSessionInputUpdate(events, inputId, data.text);
    if (!plan.ok) {
      sendApiError(res, {
        status: plan.reason === 'not_found' ? 404 : 409,
        code:
          plan.reason === 'not_found' ? 'input_not_found' : 'input_not_queued',
        message:
          plan.reason === 'not_found'
            ? 'Queued input not found'
            : '输入已处理或已取消，无法编辑',
      });
      return;
    }
    const ok = await appendQueueEvent(coreAPI, sessionId, plan.data);
    if (!ok) {
      sendApiError(res, {
        status: 500,
        code: 'session_persist_failed',
        message: '编辑输入落盘失败',
      });
      return;
    }
    notifyInputQueueUpdated(ctx, sessionId);
    sendJsonPayload(
      req,
      res,
      { ok: true, sessionId, inputId, text: String(plan.data.message) },
      200
    );
  } catch (err) {
    logger.warn('编辑会话输入失败', {
      sessionId,
      inputId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_input_update',
      context: { sessionId, inputId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '编辑会话输入失败' }));
    }
  }
}

export async function handleReorderSessionInputs(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (
      !data ||
      !Array.isArray(data.inputIds) ||
      data.inputIds.some((id) => typeof id !== 'string')
    ) {
      sendBadRequest(res, 'inputIds must be a string array');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const events = await readSessionQueueEvents(coreAPI, sessionId);
    const plan = planSessionInputReorder(events, data.inputIds as string[]);
    if (!plan.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_queue_order',
        message: 'inputIds 必须覆盖当前全部 queued 输入且不重复',
      });
      return;
    }
    // issue #2179：记录原顺序，任一条落盘失败时回滚已写入项，避免部分重排
    const originalOrder = new Map<string, number>();
    plan.items.forEach((item, index) => {
      originalOrder.set(item.inputId, item.order ?? index);
    });
    const applied: Array<{ inputId: string; order: number }> = [];
    for (const update of plan.updates) {
      const item = plan.items.find((i) => i.inputId === update.inputId)!;
      const ok = await appendQueueEvent(coreAPI, sessionId, {
        message: item.text,
        text: item.text,
        source: item.source,
        inputId: item.inputId,
        status: SESSION_INPUT_STATUS.queued,
        operation: 'reorder',
        createdAt: item.createdAt,
        order: update.order,
        ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),
      });
      if (!ok) {
        for (const prev of applied.reverse()) {
          const prevItem = plan.items.find((i) => i.inputId === prev.inputId)!;
          try {
            await appendQueueEvent(coreAPI, sessionId, {
              message: prevItem.text,
              text: prevItem.text,
              source: prevItem.source,
              inputId: prevItem.inputId,
              status: SESSION_INPUT_STATUS.queued,
              operation: 'reorder',
              createdAt: prevItem.createdAt,
              order: originalOrder.get(prev.inputId) ?? 0,
              ...(prevItem.idempotencyKey
                ? { idempotencyKey: prevItem.idempotencyKey }
                : {}),
            });
          } catch (rollbackError) {
            logger.warn('重排回滚失败', {
              sessionId,
              inputId: prev.inputId,
              error:
                rollbackError instanceof Error
                  ? rollbackError.message
                  : String(rollbackError),
            });
          }
        }
        sendApiError(res, {
          status: 500,
          code: 'session_persist_failed',
          message: '重排输入落盘失败',
        });
        return;
      }
      applied.push(update);
    }
    notifyInputQueueUpdated(ctx, sessionId);
    sendJsonPayload(
      req,
      res,
      { ok: true, sessionId, inputIds: data.inputIds },
      200
    );
  } catch (err) {
    logger.warn('重排会话输入失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_input_reorder',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '重排会话输入失败' }));
    }
  }
}

export async function handleStartSessionInput(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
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
    const events = await readSessionQueueEvents(coreAPI, sessionId);
    const plan = planSessionInputStart(events, inputId);
    if (!plan.ok) {
      sendApiError(res, {
        status: plan.reason === 'not_found' ? 404 : 409,
        code:
          plan.reason === 'not_found' ? 'input_not_found' : 'input_not_queued',
        message:
          plan.reason === 'not_found'
            ? 'Queued input not found'
            : '输入已处理或已取消，无法开始',
      });
      return;
    }
    const chatManager = getQueueChatManager(coreAPI);
    const isStreaming = chatManager.isSessionStreaming?.(sessionId) === true;
    const minOrder =
      Math.min(
        ...plan.queued.map((i) => i.order ?? i.seq),
        plan.item.order ?? plan.item.seq,
        0
      ) - 1;
    if (isStreaming) {
      const ok = await appendQueueEvent(coreAPI, sessionId, {
        message: plan.item.text,
        text: plan.item.text,
        source: plan.item.source,
        inputId: plan.item.inputId,
        status: SESSION_INPUT_STATUS.queued,
        operation: 'start',
        createdAt: plan.item.createdAt,
        order: minOrder,
      });
      if (!ok) {
        sendApiError(res, {
          status: 500,
          code: 'session_persist_failed',
          message: '提前开始输入落盘失败',
        });
        return;
      }
      notifyInputQueueUpdated(ctx, sessionId);
      sendJsonPayload(
        req,
        res,
        {
          ok: true,
          sessionId,
          inputId,
          started: false,
          promoted: true,
        },
        200
      );
      return;
    }
    // 2026-12-28 Issue #1719：空闲路径先写 admitted 再启动轮次，避免 ReAct 循环在两步
    // 之间读到 queued 并重复消费/注入同一输入。
    const ok = await appendQueueEvent(coreAPI, sessionId, {
      message: plan.item.text,
      text: plan.item.text,
      source: plan.item.source,
      inputId: plan.item.inputId,
      status: SESSION_INPUT_STATUS.admitted,
      operation: 'start',
      createdAt: plan.item.createdAt,
      order: minOrder,
    });
    if (!ok) {
      sendApiError(res, {
        status: 500,
        code: 'session_persist_failed',
        message: '开始输入落盘失败',
      });
      return;
    }
    const deliver = (
      coreAPI as unknown as {
        deliverSessionMessage?: (
          id: string,
          input: Record<string, unknown>
        ) => Promise<{
          ok: boolean;
          delivery: string;
          inputId?: string;
          reason?: string;
        }>;
      }
    ).deliverSessionMessage;
    let started = false;
    if (typeof deliver === 'function') {
      const delivered = await deliver.call(coreAPI, sessionId, {
        content: plan.item.text,
        source: plan.item.source,
        inputId: plan.item.inputId,
        ...(plan.item.idempotencyKey
          ? { idempotencyKey: plan.item.idempotencyKey }
          : {}),
      });
      if (delivered.ok && delivered.delivery === 'queued') {
        // #2872：判空闲后到 deliver 之间启动了新轮次 ⇒ deliver 以同一 inputId 写 queued
        // 会被 admitted→queued 状态机丢弃；改用新 inputId 重新落 queued 并如实返回 started:false
        const retryInputId = `${plan.item.inputId}_queued_${Date.now().toString(36)}`;
        const restored = await appendQueueEvent(coreAPI, sessionId, {
          message: plan.item.text,
          text: plan.item.text,
          source: plan.item.source,
          inputId: retryInputId,
          status: SESSION_INPUT_STATUS.queued,
          createdAt: plan.item.createdAt,
          ...(plan.item.idempotencyKey
            ? { idempotencyKey: plan.item.idempotencyKey }
            : {}),
        });
        if (!restored) {
          logger.warn('提前开始竞态转排队后重新入队失败', {
            sessionId,
            inputId,
            retryInputId,
          });
          sendApiError(res, {
            status: 500,
            code: 'session_persist_failed',
            message: '竞态转排队落盘失败',
          });
          return;
        }
        notifyInputQueueUpdated(ctx, sessionId);
        sendJsonPayload(
          req,
          res,
          {
            ok: true,
            sessionId,
            inputId: retryInputId,
            requestedInputId: inputId,
            started: false,
            queued: true,
            promoted: true,
          },
          200
        );
        return;
      }
      if (!delivered.ok) {
        // 2026-12-28 Issue #1761：admitted 已写但启动失败 ⇒ 用新 inputId 重新入队保留输入
        const retryInputId = `${plan.item.inputId}_retry_${Date.now().toString(36)}`;
        const restored = await appendQueueEvent(coreAPI, sessionId, {
          message: plan.item.text,
          text: plan.item.text,
          source: plan.item.source,
          inputId: retryInputId,
          status: SESSION_INPUT_STATUS.queued,
          createdAt: plan.item.createdAt,
          ...(plan.item.idempotencyKey
            ? { idempotencyKey: plan.item.idempotencyKey }
            : {}),
        });
        if (!restored) {
          logger.warn('提前开始输入失败后重新入队失败', {
            sessionId,
            inputId,
            retryInputId,
          });
        }
        sendApiError(res, {
          status: 500,
          code: 'start_failed',
          message: delivered.reason ?? '启动输入失败',
        });
        return;
      }
      started = delivered.delivery !== 'queued';
    }
    notifyInputQueueUpdated(ctx, sessionId);
    sendJsonPayload(
      req,
      res,
      {
        ok: true,
        sessionId,
        inputId,
        started,
        promoted: true,
      },
      200
    );
  } catch (err) {
    logger.warn('提前开始会话输入失败', {
      sessionId,
      inputId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_input_start',
      context: { sessionId, inputId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '提前开始会话输入失败' }));
    }
  }
}

export async function handleCancelSessionInput(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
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
    const events = await readSessionQueueEvents(coreAPI, sessionId);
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
    notifyInputQueueUpdated(ctx, sessionId);
    sendJsonPayload(req, res, { ok: true, sessionId, inputId }, 200);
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
