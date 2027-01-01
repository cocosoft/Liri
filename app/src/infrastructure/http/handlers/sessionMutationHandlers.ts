/**
 * 会话消息写入/生命周期操作 HTTP 处理器（P2 切片 57 / issue #1812 自 session-handlers.ts 抽出）
 */
import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import type { Message } from '@modules/session/types/message';
import { MessageRole } from '@modules/session/types/message';
import { resolveSessionModuleType } from '@modules/session/types/sessionModuleType';
import {
  tryParseJson,
  sendBadRequest,
  sendInternalError,
  sendNotFound,
  rejectIfSessionUnavailable,
  rejectInvalidTitle,
  normalizeTimestamp,
} from './session-handlers-utils';
import { updateWorkspaceSessionLedger } from './session-handlers-utils';
import { clearSessionProjectionCache } from './session-log-projection-cache';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';

const logger = getLogger('infra:http:session-handlers');

export async function handleAddSessionMessage(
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

    if (!data.id || typeof data.id !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'message id is required',
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }
    if (typeof data.content !== 'string' || data.content.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'message content is required',
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    // TB-14（2026-09-24）：会话已被外部进程软删除 ⇒ 404（否则写盘会 mkdir 重建目录＝
    // 幽灵复活；亦避免对"注定被丢弃的写入"回 success:true 误导调用方）
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }

    const chatManager = coreAPI.getChatManager();
    // 幂等：按消息 id 查重（内存优先；miss 时读盘兜底，覆盖后端重启后 outbox 补发场景）
    const inMemory = chatManager
      .getSessionMessages(sessionId)
      .find((m) => m.id === data.id);
    if (inMemory) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ success: true, idempotent: true, messageId: data.id })
      );
      return;
    }
    const fromDisk = await coreAPI.getSessionMessages(sessionId);
    const existing = fromDisk.messages.find((m) => m.id === data.id);
    if (existing) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ success: true, idempotent: true, messageId: data.id })
      );
      return;
    }

    // P2-23：时间戳单位归一化（秒级 ×1000 转毫秒，防 1970 年错乱）
    const createdAt = new Date(
      (normalizeTimestamp(data.timestamp) as number | undefined) ?? Date.now()
    );
    const message: Message = {
      id: data.id,
      role:
        data.role === 'assistant' ? MessageRole.ASSISTANT : MessageRole.USER,
      content: data.content,
      createdAt,
      updatedAt: createdAt,
      sessionId,
      metadata: {
        ...(data.metadata && typeof data.metadata === 'object'
          ? (data.metadata as Record<string, unknown>)
          : {}),
        // 2026-08-30：replyToId 有值才写入（undefined 键在 D1 无损 JSON 校验下会拒绝事件）
        ...(data.replyToId ? { replyToId: data.replyToId } : {}),
        persistedBy: 'frontend-write-ahead',
      },
    };
    chatManager.addMessage(sessionId, message);
    logger.info('写前落盘用户消息', {
      sessionId,
      messageId: data.id,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ success: true, idempotent: false, messageId: data.id })
    );
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理更新消息 blocks 请求
 */
export async function handleUpdateMessageBlocks(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  messageId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    // P2-23：blocks 必须为数组，非数组时按空处理（原实现字符串等类型直接透传）
    const blocks = Array.isArray(data.blocks) ? data.blocks : [];
    // 2026-11-11：可选正文同步（清理历史重复提示时，需要 blocks 与 content 一起改，
    // 否则导出 / 下一轮上下文仍读到旧文案）。非字符串按未提供处理。
    const text = typeof data.text === 'string' ? data.text : undefined;
    // 2026-11-11：历史消息（事件派生主源）必须走读时覆盖，否则只改投影前端不可见。
    // 覆盖只存小字段：正文 + 需隐藏的块 id（不存整份 blocks，避免会话元数据膨胀）。
    const hiddenBlockIds = Array.isArray(data.hiddenBlockIds)
      ? data.hiddenBlockIds.filter(
          (value: unknown): value is string => typeof value === 'string'
        )
      : undefined;
    const override =
      data.override === true ? { content: text, hiddenBlockIds } : undefined;

    const coreAPI = getCoreAPI();
    await coreAPI.updateMessageBlocks(
      sessionId,
      messageId,
      blocks,
      text,
      override
    );
    // 2026-11-11（P4）：读时覆盖只改读取面 ⇒ 必须通知前端重取，否则界面停留在旧气泡。
    if (override) {
      ctx.broadcastEvent('messages:updated', {
        sessionId,
        messageIds: [messageId],
      });
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理删除会话请求
 */
export async function handleDeleteSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const existing = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    // 2026-12-28 Issue #1749：运行中会话禁止删除，避免删除活跃流会话
    if (coreAPI.chatManager?.isSessionStreaming?.(sessionId) === true) {
      sendApiError(res, {
        status: 409,
        code: 'session_streaming',
        message: '会话正在运行，请先停止当前轮次再删除',
      });
      return;
    }
    await coreAPI.deleteSession(sessionId);
    await clearSessionProjectionCache(sessionId);
    if (existing?.metadata) {
      await updateWorkspaceSessionLedger(
        sessionId,
        existing.metadata as Record<string, unknown>,
        'detach'
      );
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    ctx.broadcastEvent('session:deleted', { id: sessionId });
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        const status = (err as { statusCode?: number } | null)?.statusCode;
        if (status === 404) sendNotFound(res, 'Session not found');
        else sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理清除所有会话请求
 */
export async function handleClearAllSessions(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // P0-2（2026-12-20）：`moduleType` 必须从**原始 req.url** 解析 —— 路由分发拿到的
    // `url` 已剥掉查询串（LocalHTTPService.ts:414），此前直接调无参 `clearAllSessions()`
    // 会把 `?moduleType=chat` 当作全量清空（连项目会话一起删）。
    const requestUrl = new URL(req.url ?? '', LOCAL_REQUEST_BASE_URL);
    const moduleType =
      requestUrl.searchParams.get('moduleType')?.trim() || undefined;
    const coreAPI = getCoreAPI();
    // 2026-12-28 Issue #1729：清空前记录目标会话 metadata，清空后同步 detach
    // 项目 session ledger（与 delete/batch-delete 同口径）。
    let ledgerTargets: Array<{
      id: string;
      metadata?: Record<string, unknown>;
    }> = [];
    try {
      // #2865：清空路径包含临时会话，目标收集必须同口径 includeTemporary
      const listed = (await coreAPI.listSessions({
        includeTemporary: true,
      })) as unknown as Array<{
        id?: unknown;
        metadata?: unknown;
      }>;
      ledgerTargets = listed
        .filter((s) => typeof s.id === 'string')
        .filter(
          (s) =>
            !moduleType ||
            resolveSessionModuleType(
              s.metadata as Record<string, unknown> | undefined
            ) === moduleType
        )
        .map((s) => ({
          id: s.id as string,
          metadata: s.metadata as Record<string, unknown> | undefined,
        }));
    } catch (err) {
      await handleError(err, {
        module: 'infra:http',
        action: 'clear_all_sessions_ledger_targets',
      });
    }
    let clearError: unknown;
    const deletedIds: string[] = [];
    try {
      await coreAPI.clearAllSessions(moduleType);
    } catch (err) {
      // @ignore-catch — 先完成已删除会话的台账 detach，随后重抛原始清空错误
      clearError = err;
    }
    if (ledgerTargets.length > 0) {
      let remainingIds: Set<string> | null = null;
      try {
        const remaining = (await coreAPI.listSessions({
          includeTemporary: true,
        })) as unknown as Array<{
          id?: unknown;
        }>;
        remainingIds = new Set(
          remaining
            .map((s) => (typeof s.id === 'string' ? s.id : ''))
            .filter((id) => id.length > 0)
        );
      } catch (err) {
        await handleError(err, {
          module: 'infra:http',
          action: 'clear_all_sessions_ledger_remaining',
        });
      }
      for (const target of ledgerTargets) {
        if (remainingIds?.has(target.id)) continue;
        // 清空失败且无法确认剩余会话时，不误删仍可能存在会话的台账
        if (!remainingIds && clearError) continue;
        await updateWorkspaceSessionLedger(
          target.id,
          target.metadata,
          'detach'
        );
        // #2454：清空会话同步清理持久投影缓存（含 __global__ 失效）
        await clearSessionProjectionCache(target.id);
        deletedIds.push(target.id);
      }
    }
    if (clearError) {
      // issue #1986：部分失败时已删除会话仍需广播，避免客户端保留幽灵会话
      for (const deletedId of deletedIds) {
        ctx.broadcastEvent('session:deleted', { id: deletedId });
      }
      throw clearError;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    // #2848：携带实际清空的 sessionIds，供 session/control 发送 remove 帧并清理前端控制态
    ctx.broadcastEvent('session:cleared', { sessionIds: deletedIds });
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 批删入参里的会话 id 白名单（与路由层 `isValidSessionIdFormat` 同口径的宽松版）：
 * 允许字母/数字/下划线/连字符与渠道冒号 id，长度 1-128 —— 拦截 `../`、绝对路径、空串等穿越载荷。
 */
const BATCH_DELETE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;

/** 单次批删的 id 数量上限（防单请求放大为无界删除循环） */
const BATCH_DELETE_MAX_IDS = 5000;

/**
 * 处理按显式 id 列表批删会话请求（A′，2026-09-23）
 * POST /v1/sessions/batch-delete，body: { ids: string[] }
 *
 * 背景：前端"清空历史"原为逐条 `DELETE /v1/sessions/:id`，会话多时（实测 724 条）撞浏览器
 * 同源 6 连接上限 ⇒ 表现为"点了清不掉"。方案 A（`DELETE /v1/sessions?moduleType=chat`）真机
 * 实测失败：后端过滤键是 `metadata.moduleType`，而存量会话普遍缺失该字段（734 条仅删掉 2 条），
 * 前端却是自行推导模块类型 ⇒ **两侧口径不一致**。A′ 改为**前端显式传 id 列表**：作用域完全由
 * 前端判定，后端不做任何模块推断，从根上消除口径差异（1 个请求消灭 N 个请求的连接风暴）。
 *
 * 校验（任一不满足 ⇒ 400，且**不调用任何 delete**）：ids 为非空数组、元素全为字符串、
 * 每个元素匹配 `BATCH_DELETE_ID_RE`、长度 ≤ `BATCH_DELETE_MAX_IDS`。
 *
 * 响应：200 `{ success, deleted, failed }`（全部成功或部分成功）；400 参数非法；
 *      500 `{ error: { message: 'batch delete failed' } }`（全部失败）。
 */
export async function handleBatchDeleteSessions(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    const ids = data.ids;
    if (!Array.isArray(ids) || ids.length === 0) {
      sendBadRequest(res, 'ids must be a non-empty array of strings');
      return;
    }
    if (ids.length > BATCH_DELETE_MAX_IDS) {
      sendBadRequest(
        res,
        `ids must not exceed ${BATCH_DELETE_MAX_IDS} entries`
      );
      return;
    }
    if (
      !ids.every((id) => typeof id === 'string' && BATCH_DELETE_ID_RE.test(id))
    ) {
      sendBadRequest(res, 'invalid session id in ids');
      return;
    }

    const coreAPI = getCoreAPI();
    let deleted = 0;
    let failed = 0;
    const deletedIds: string[] = [];
    // 逐个删除，**每个 id 单独 try/catch**：单个失败不中断其余（前端已按 id 判定作用域，
    // 这里只如实计数，不因一条异常放弃整批）。
    for (const id of ids as string[]) {
      try {
        // Issue #1749：运行中会话跳过并计入 failed，不删除/不广播
        if (coreAPI.chatManager?.isSessionStreaming?.(id) === true) {
          failed += 1;
          continue;
        }
        const existing = await coreAPI.getSession(id, {
          skipMessageCounts: true,
        });
        await coreAPI.deleteSession(id);
        await clearSessionProjectionCache(id);
        if (existing?.metadata) {
          await updateWorkspaceSessionLedger(
            id,
            existing.metadata as Record<string, unknown>,
            'detach'
          );
        }
        deleted += 1;
        deletedIds.push(id);
      } catch (e) {
        failed += 1;
        await handleError(e, { module: 'infra:http', action: 'batch-delete' });
      }
    }

    if (deleted === 0) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'batch delete failed',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, deleted, failed }));
    // 2026-12-27 Issue #1266：仅对实际删除的 id 广播 session:deleted；此前广播
    // session:cleared 会让客户端按"全量清空"处理并清掉未删除会话的标签。
    for (const id of deletedIds) {
      ctx.broadcastEvent('session:deleted', { id });
    }
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理获取当前会话请求
 */
export async function handleGetCurrentSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const session = await coreAPI.getCurrentSession();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // P1-4：无当前会话时返回 null 而非 JSON.stringify(undefined) 的空产物
    res.end(JSON.stringify(session ?? null));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理切换会话请求
 */
export async function handleSwitchSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    // P1-21：切换前确保会话已加载（避免命中未加载路径）
    await coreAPI.ensureSessionsLoaded();
    await coreAPI.switchSession(sessionId);
    const session = await coreAPI.getSession(sessionId);
    if (!session) {
      logger.warn('会话切换后 getSession 返回 undefined', { sessionId });
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Session not found', type: 'not_found' },
        })
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(session));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        // P2-3：透传 AppError.statusCode（会话不存在 → 404），与 message-handlers 模式一致
        const statusCode =
          err instanceof Error &&
          (err as unknown as { statusCode?: number }).statusCode
            ? (err as unknown as { statusCode?: number }).statusCode!
            : 500;
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message:
                err instanceof Error ? err.message : 'Internal server error',
              type: statusCode === 404 ? 'not_found' : undefined,
            },
          })
        );
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理重命名会话请求
 */
export async function handleRenameSession(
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
    const { title } = data;
    if (rejectInvalidTitle(res, title)) return;
    const coreAPI = getCoreAPI();
    if (await rejectIfSessionUnavailable(coreAPI, sessionId, res)) return;
    // 2026-12-27 Issue #917：session:renamed 由 SessionTitling.renameSession 单点广播，
    // handler 不再重复广播（避免客户端重复刷新会话列表）。
    await coreAPI.renameSession(sessionId, title as string);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理生成会话标题请求
 */
export async function handleGenerateTitle(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const parsed = tryParseJson(body);
    // 2026-12-27 Issue #1313：校验 body/userMessage 并检查会话存在与归属，避免空/非法
    // 请求或不存在会话仍调用 LLM 并返回假成功。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    const data = parsed as Record<string, unknown>;
    const userMessage = data.userMessage;
    if (typeof userMessage !== 'string' || userMessage.trim().length === 0) {
      sendBadRequest(res, 'userMessage must be a non-empty string');
      return;
    }
    if (
      data.assistantResponse !== undefined &&
      typeof data.assistantResponse !== 'string'
    ) {
      sendBadRequest(res, 'assistantResponse must be a string');
      return;
    }
    const assistantResponse =
      typeof data.assistantResponse === 'string' ? data.assistantResponse : '';
    const coreAPI = getCoreAPI();
    // P1-21：启动后首个请求若命中本 handler，确保会话已加载
    await coreAPI.ensureSessionsLoaded();
    if (await rejectIfSessionUnavailable(coreAPI, sessionId, res)) return;
    const title = await coreAPI.generateSessionTitle(
      sessionId,
      userMessage,
      assistantResponse
    );
    if (title) {
      // E-3（2026-08-23）：AI 生成标题 → source='ai' → titleStage='final'
      // 2026-12-27 Issue #917：renameSession 内部已广播 session:renamed，handler 不重复广播。
      await coreAPI.renameSession(sessionId, title, 'ai');
    }
    // 2026-12-27 Issue #761：先持久化并广播再响应，避免客户端立即刷新读到旧标题
    // 以及 rename 失败仍返回 success。
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, title }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:session-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 处理「立即复位崩溃恢复标记」请求
 * POST /v1/sessions/:id/recover-stale
 *
 * 2026-11-11：启动期强杀会把空闲会话判 `failed_stale`（status=error），原实现只能等
 * 该会话下次被使用才自愈。本入口用于**立即**清标记并复位，便于运维/联调。
 */
export async function handleRecoverStaleSession(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const recovered = await coreAPI.recoverStaleSession(sessionId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, recovered }));
    ctx.broadcastEvent('session:meta_updated', { id: sessionId });
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'recover_stale_error',
    });
    if (!res.headersSent) {
      sendInternalError(res);
    }
  }
}

/**
 * 处理更新会话元数据请求
 * PATCH /v1/sessions/:id/meta
 */
