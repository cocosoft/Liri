// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import type { LiriEventType } from '@modules/session/types/events';
import {
  deriveSessionLogStats,
  SessionLogProjectionCache,
} from '@modules/session';
import {
  sendBadRequest,
  sendInternalError,
  sendNotFound,
} from './session-handlers-utils';
import { getSessionProjectionPersistentCache } from './session-log-projection-cache';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
export type { SessionScopeFilter } from './sessionCoreHandlers';
export {
  applySessionScopeFilter,
  handleSearchMessagesFTS,
  handleListSessions,
  handleCreateSession,
  handleGetSession,
  deriveYieldState,
  handleGetSessionMessages,
  handleGetSessionRoundSummaries,
  handleGetSessionTimeline,
} from './sessionCoreHandlers';
export {
  handleAddSessionMessage,
  handleUpdateMessageBlocks,
  handleDeleteSession,
  handleClearAllSessions,
  handleBatchDeleteSessions,
  handleGetCurrentSession,
  handleSwitchSession,
  handleRenameSession,
  handleGenerateTitle,
} from './sessionMutationHandlers';
export {
  handleUpdateSessionMeta,
  handleCompactSession,
  handleGetSessionMemory,
} from './sessionMetadataHandlers';

/** 后端项目实体 id（`proj_<毫秒>_<随机>`；与 client `isProjectEntityId` 同口径） */
export async function handleGetSessionEvents(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();

    // 解析查询参数
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const fromSeqParam = url.searchParams.get('fromSeq');
    const toSeqParam = url.searchParams.get('toSeq');
    // P1-1（2026-09-22）：向前补页 —— 取 `seq < beforeSeq` 的紧邻一页
    const beforeSeqParam = url.searchParams.get('beforeSeq');
    const typesParam = url.searchParams.get('types');
    const limitParam = url.searchParams.get('limit');
    const recentParam = url.searchParams.get('recent');

    const fromSeq = fromSeqParam ? Number(fromSeqParam) : undefined;
    const toSeq = toSeqParam ? Number(toSeqParam) : undefined;
    const beforeSeq = beforeSeqParam ? Number(beforeSeqParam) : undefined;
    const types = typesParam
      ? (typesParam.split(',').filter(Boolean) as LiriEventType[])
      : undefined;
    const limit = limitParam ? Math.min(Number(limitParam), 10000) : 1000;
    const recent = recentParam === '1' || recentParam === 'true';

    // 参数校验
    if (fromSeq !== undefined && (!Number.isFinite(fromSeq) || fromSeq < 1)) {
      sendBadRequest(res, 'fromSeq must be a positive number');
      return;
    }
    if (toSeq !== undefined && (!Number.isFinite(toSeq) || toSeq < 1)) {
      sendBadRequest(res, 'toSeq must be a positive number');
      return;
    }
    if (
      beforeSeq !== undefined &&
      (!Number.isFinite(beforeSeq) || beforeSeq < 1)
    ) {
      sendBadRequest(res, 'beforeSeq must be a positive number');
      return;
    }
    if (limit < 1) {
      sendBadRequest(res, 'limit must be a positive number');
      return;
    }

    // 获取事件流（coreAPI 内部触发首次迁移）
    const result = await coreAPI.getSessionEvents(sessionId, {
      fromSeq,
      toSeq,
      beforeSeq,
      types,
      limit,
      recent,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http:session-handlers',
      action: 'getSessionEvents',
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
 * GET /v1/sessions/:id/stats — D7（2026-08-24）事件投影统计
 *
 * 基于事件流派生会话结构统计（消息/工具/轮次/压缩），与回放数出同源。
 * 与 /v1/usage（token 成本）维度不同，不重叠。
 *
 * 响应：
 *   200: EventSessionStats
 *   500: 服务器错误
 */
const sessionStatsProjectionCache = new SessionLogProjectionCache<
  ReturnType<typeof deriveSessionLogStats>
>(64);

export async function handleGetSessionStats(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    // TB-14（2026-09-24）：会话已被外部进程软删除 ⇒ 404（事件已随目录移走，
    // 否则会返回 200 全零统计，掩盖"会话已不存在"）
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }

    // 全日志统计：按事件 revision 命中缓存；未命中才读取完整日志
    const observation = await coreAPI.getSessionObservation(sessionId);
    const generation = observation?.observation.generation ?? 1;
    const identity = {
      sessionId,
      generation,
      lastSeq: observation?.observation.lastSeq ?? 0,
      eventCount: observation?.observation.eventCount ?? 0,
    };
    const persistentStatsCache =
      getSessionProjectionPersistentCache<
        ReturnType<typeof deriveSessionLogStats>
      >();
    let stats =
      sessionStatsProjectionCache.get('stats', identity) ??
      (await persistentStatsCache.get('stats', identity));
    if (!stats) {
      const { events } = await coreAPI.getSessionEvents(sessionId, {
        limit: 1_000_000_000,
      });
      const fullIdentity = {
        sessionId,
        generation,
        lastSeq: events.length > 0 ? events[events.length - 1].seq : 0,
        eventCount: events.length,
      };
      stats = sessionStatsProjectionCache.getOrCompute(
        'stats',
        fullIdentity,
        () => deriveSessionLogStats(events)
      );
      await persistentStatsCache.set('stats', fullIdentity, stats);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stats));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http:session-handlers',
      action: 'getSessionStats',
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
export {
  handleExportSessionEvents,
  handleForkSession,
  handleRecoverStaleSession,
  handlePruneSession,
} from './session-handlers-export';
