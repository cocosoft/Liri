/**
 * 会话 fork / 事件导出 handler（P2 切片 6 自 session-handlers.ts 抽出）
 *
 * 保持行为逐字不变；原文件再导出以维持调用方 import 路径。
 */
import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { sendApiError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { updateWorkspaceSessionLedger } from './session-handlers-utils';
import {
  tryParseJson,
  sendBadRequest,
  sendInternalError,
  sendNotFound,
} from './session-handlers-utils';
/**
 * POST /v1/sessions/:id/fork — D3（2026-08-24）事件级 fork
 *
 * body: { boundary?: number, childTitle?: string, truncateBeforeMessageId?: string }
 *  - boundary 缺省 = 源会话 tailSeq（fork 全量历史）；须为 [1..tailSeq] 内整数
 *  - truncateBeforeMessageId（2026-10-16，「编辑并另存为分支」）：只保留该消息**之前**
 *    的历史，边界由后端在源会话事件上解析（**优先于** boundary）；解析出的 0 表示该消息
 *    之前无历史（首轮编辑）⇒ 零种子分支。该消息不在事件日志中 ⇒ 400（不猜测边界）
 *  - boundary 落在 open turn（未闭合 turn/start）内 → 400
 *
 * 响应：
 *   200: { session, boundary, copied }（血缘在 session.metadata.parentSessionId/seedLength）
 *   400: { error }（boundary 无效 / open turn / 截断目标不在事件日志）
 *   404: { error }（源会话不存在）
 *   500: 服务器错误
 */
export async function handleForkSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = body ? tryParseJson(body) : null;
    const boundary =
      data && typeof data.boundary === 'number' ? data.boundary : undefined;
    const childTitle =
      data && typeof data.childTitle === 'string' ? data.childTitle : undefined;
    const truncateBeforeMessageId =
      data && typeof data.truncateBeforeMessageId === 'string'
        ? data.truncateBeforeMessageId
        : undefined;

    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();

    const result = await coreAPI.forkSession(sessionId, {
      boundary,
      childTitle,
      truncateBeforeMessageId,
    });

    if (!result.success) {
      const notFound = result.error?.includes('source session not found');
      res.writeHead(notFound ? 404 : 400, {
        'Content-Type': 'application/json',
      });
      res.end(
        JSON.stringify({ error: { message: result.error ?? 'fork failed' } })
      );
      return;
    }

    // 2026-12-27 Issue #1297：fork 子会话继承项目归属后挂入项目 session ledger
    if (result.session?.id) {
      await updateWorkspaceSessionLedger(
        result.session.id,
        result.session.metadata as Record<string, unknown> | undefined,
        'attach'
      );
      // 2026-12-27 Issue #971：fork 新建会话后广播，其他标签页/窗口会话列表同步
      ctx.broadcastEvent('session:created', { id: result.session.id });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        session: result.session,
        boundary: result.boundary,
        copied: result.copied,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http:session-handlers',
      action: 'forkSession',
      context: { sessionId },
    });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch {
        /* res可能已结束, 忽略 */
      }
    }
  }
}

/**
 * GET /v1/sessions/:id/events/export?format=jsonl|json&fromSeq&toSeq — P7（2026-08-25）事件导出
 *
 * 复用 coreAPI.getSessionEvents 分页拉取事件，**边分页边 `res.write` 写出**
 * （P2-7，2026-09-27：原实现分页收集进数组后用 `.map().join()` 一次性构造整段
 * 响应体 ⇒ 超大会话同时驻留"全部事件 + 完整序列化字符串"，且序列化是不可中断的
 * 同步长任务）。写出时等待 `drain` 处理背压，避免内核/Node 缓冲无界堆积。
 *
 * 序列化为 jsonl（每行一条）或 json（{ events, count }）。
 *
 * 响应：
 *   200: 导出文本（Content-Type: application/x-ndjson 或 application/json）
 *   400/500: 错误
 */
export async function handleExportSessionEvents(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();

    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const format = (url.searchParams.get('format') ?? 'jsonl') as
      | 'jsonl'
      | 'json';
    const fromSeqParam = url.searchParams.get('fromSeq');
    const toSeqParam = url.searchParams.get('toSeq');

    if (format !== 'jsonl' && format !== 'json') {
      sendBadRequest(res, 'format must be jsonl or json');
      return;
    }
    const fromSeq = fromSeqParam ? Number(fromSeqParam) : undefined;
    const toSeq = toSeqParam ? Number(toSeqParam) : undefined;
    if (
      (fromSeq !== undefined && (!Number.isFinite(fromSeq) || fromSeq < 1)) ||
      (toSeq !== undefined && (!Number.isFinite(toSeq) || toSeq < 1))
    ) {
      sendBadRequest(res, 'fromSeq/toSeq must be positive numbers');
      return;
    }

    // P2-7（2026-09-27 审计）：改为**逐页流式写**。
    // 原实现先分页收集进 `all`，再用 `.map().join()` 一次性构造整段响应体 ⇒
    // 超大会话同时驻留"全部事件数组 + 完整序列化字符串"两份内存，且序列化是
    // 一次不可中断的同步长任务（阻塞事件循环）。现在边分页边 `res.write`。
    if (format === 'jsonl') {
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Content-Disposition': `attachment; filename="events-${sessionId}.jsonl"`,
      });
    } else {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="events-${sessionId}.json"`,
      });
      res.write('{"events":[');
    }

    const PAGE = 10000;
    let cursor = fromSeq;
    let count = 0;
    for (;;) {
      const page = await coreAPI.getSessionEvents(sessionId, {
        fromSeq: cursor,
        toSeq,
        limit: PAGE,
      });
      for (const e of page.events) {
        const chunk =
          format === 'jsonl'
            ? `${JSON.stringify(e)}\n`
            : `${count === 0 ? '' : ','}${JSON.stringify(e)}`;
        // 背压：返回 false 表示内核缓冲已满，等 drain 再写；客户端断开时停止导出
        if (!(await writeWithBackpressure(res, chunk))) return;
        count++;
      }
      if (!page.hasMore || page.events.length === 0) break;
      cursor = (page.events[page.events.length - 1] as { seq: number }).seq + 1;
      // 防御：连续分页不前进则终止（toSeq 已包含时）
      if (toSeq !== undefined && cursor > toSeq) break;
    }

    if (format === 'jsonl') {
      res.end();
    } else {
      res.end(`],"count":${count}}`);
    }
  } catch (err) {
    await handleError(err, {
      module: 'infra:http:session-handlers',
      action: 'exportSessionEvents',
      context: { sessionId },
    });
    if (!res.headersSent) {
      try {
        sendInternalError(res);
      } catch {
        /* res可能已结束, 忽略 */
      }
    } else if (!res.writableEnded) {
      // 流式写中途失败：响应头已发出，无法改状态码，必须结束响应
      // 否则客户端会一直等待未到来的响应结尾（挂起）
      try {
        res.end();
      } catch {
        /* res可能已结束, 忽略 */
      }
    }
  }
}

/**
 * 带背压的响应写出（P2-7）：`res.write` 返回 false 时等待 `drain`，
 * 避免事件以不受控速度堆积在 Node 内部缓冲（等同"全量驻留"）。
 *
 * @returns true 正常写出；false 客户端已断开，调用方应停止导出。
 */
function writeWithBackpressure(
  res: http.ServerResponse,
  chunk: string
): Promise<boolean> {
  return new Promise((resolve) => {
    if (res.write(chunk)) return resolve(true);
    const onDrain = () => done(true);
    const onClose = () => done(false);
    const done = (ok: boolean) => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      resolve(ok);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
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

/** POST /v1/sessions/prune（全量修剪） */
export async function handlePruneSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const result = await coreAPI.pruneSessions();
    if (!result) {
      sendApiError(res, {
        status: 501,
        code: 'not_implemented',
        message: 'Session pruner is not configured',
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, result }));
    ctx.broadcastEvent('session:pruned', {});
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
