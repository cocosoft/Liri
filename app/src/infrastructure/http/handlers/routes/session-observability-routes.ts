import { searchSessionOccurrences } from '@modules/session';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import {
  buildSessionEventTrace,
  buildSessionTelemetryExport,
  serializeSessionTelemetryExport,
} from '@modules/session';
import { sendJsonPayload } from '../jsonResponse';
import { sendBadRequest, sendNotFound } from '../session-handlers-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
/**
 * 会话可观测路由分组与 sessionId 校验（P2 切片 16 / issue #1556 自 chat-session-routes.ts 抽出）
 */ import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import { isValidSessionIdFormat, sendInvalidSessionId } from '../handler-utils';
import {
  handleClearAllSessions,
  handleDeleteSession,
  handleGetSessionMemory,
  handleGetSessionEvents,
  handleGetSessionStats,
  handleExportSessionEvents,
  handleForkSession,
} from '../session-handlers';
import { handleExportSessionTranscript } from '../session-export-handler';
import {
  handleGetSessionReferenceContext,
  handleResolveSessionReferences,
} from '../session-reference-handler';
import {
  handleGetSessionProjection,
  handleListSessionProjections,
} from '../session-projection-handler';
import { handleGetSessionTurnOutline } from '../session-turn-outline-handler';
import { handleSearchSessionEvents } from '../session-event-search-handler';
import { handleRevertSessionTurn } from '../session-turn-revert-handler';
import { handleImportExternalSession } from '../session-external-import-handler';
import { handleDiscoverExternalSessions } from '../session-external-import-discovery-handler';
import {
  handleListRecoveryCandidates,
  handleSetRecoveryDecision,
} from '../session-recovery-handler';
import {
  handleCreateSideChat,
  handleArchiveUnusedSideChat,
} from '../session-sidechat-handler';
import {
  handleDeleteSessionAttachment,
  handleFindSessionAttachmentOwners,
  handleListSessionAttachments,
  handleUpsertSessionAttachment,
} from '../session-attachments-handler';
import { handleSearchAllSessionsEvents } from '../session-global-event-search-handler';
import { handleStreamAllSessionsEvents } from '../session-global-event-search-stream-handler';
import {
  handleArchiveSession,
  handleGetSessionLineage,
  handleGetSessionReadState,
  handleUpdateSessionReadState,
} from '../session-organization-handlers';
import {
  handleCancelSessionInput,
  handleGetSessionInputQueue,
  handleReorderSessionInputs,
  handleStartSessionInput,
  handleUpdateSessionInput,
} from '../session-input-queue-handler';

/**
 * 提取并校验 URL 中的 sessionId（P0 路径穿越修复）。
 * 合法返回 sessionId；非法已发送 400 并返回 null。
 */
export function requireSessionId(
  url: string,
  pattern: RegExp,
  res: http.ServerResponse
): string | null {
  const sid = url.match(pattern)![1];
  if (!isValidSessionIdFormat(sid)) {
    sendInvalidSessionId(res, sid);
    return null;
  }
  return sid;
}

/**
 * 会话可观测段的辅助精确路由（附件/投影/引用/导出/外部导入/全局搜索）。
 * 拆分以降低 dispatchSessionObservabilityRoutes 的圈复杂度。
 */
export async function dispatchSessionAuxiliaryObservabilityRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/recovery\/candidates(\?.*)?$/)
  ) {
    await handleListRecoveryCandidates(handlerCtx, req, res);
    return true;
  }
  {
    const sideChatArchiveMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/side-chat\/archive-if-unused(?:\?.*)?$/
    );
    if (method === 'POST' && sideChatArchiveMatch) {
      const sid = decodeURIComponent(sideChatArchiveMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleArchiveUnusedSideChat(handlerCtx, req, res, sid);
      return true;
    }
  }
  {
    const sideChatMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/side-chat(?:\?.*)?$/
    );
    if (method === 'POST' && sideChatMatch) {
      const sid = decodeURIComponent(sideChatMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleCreateSideChat(handlerCtx, req, res, sid);
      return true;
    }
  }
  {
    const decisionMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/recovery-decision(?:\?.*)?$/
    );
    if (method === 'POST' && decisionMatch) {
      const sid = decodeURIComponent(decisionMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleSetRecoveryDecision(handlerCtx, req, res, sid);
      return true;
    }
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/attachments\/owners(\?.*)?$/)
  ) {
    await handleFindSessionAttachmentOwners(handlerCtx, req, res);
    return true;
  }
  {
    const attachmentMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/attachments(?:\?.*)?$/
    );
    if (attachmentMatch && (method === 'GET' || method === 'PUT')) {
      const sid = decodeURIComponent(attachmentMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      if (method === 'GET') {
        await handleListSessionAttachments(handlerCtx, req, res, sid);
      } else {
        await handleUpsertSessionAttachment(handlerCtx, req, res, sid);
      }
      return true;
    }
    const deleteMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/attachments\/([^/?]+)\/([^/?]+)(?:\?.*)?$/
    );
    if (method === 'DELETE' && deleteMatch) {
      const sid = decodeURIComponent(deleteMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleDeleteSessionAttachment(
        handlerCtx,
        req,
        res,
        sid,
        decodeURIComponent(deleteMatch[2]),
        decodeURIComponent(deleteMatch[3])
      );
      return true;
    }
  }
  {
    const projectionListMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/projections(\?.*)?$/
    );
    if (method === 'GET' && projectionListMatch) {
      const sid = decodeURIComponent(projectionListMatch[1]);
      await handleListSessionProjections(handlerCtx, req, res, sid);
      return true;
    }
    const projectionKeyMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/projections\/([^/?]+)(\?.*)?$/
    );
    if (method === 'GET' && projectionKeyMatch) {
      const sid = decodeURIComponent(projectionKeyMatch[1]);
      const key = decodeURIComponent(projectionKeyMatch[2]);
      await handleGetSessionProjection(handlerCtx, req, res, sid, key);
      return true;
    }
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/references\/context(\?.*)?$/)
  ) {
    await handleGetSessionReferenceContext(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/references\/resolve(\?.*)?$/)
  ) {
    await handleResolveSessionReferences(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET') {
    const exportPath = url.replace(/\?.*$/, '');
    if (
      exportPath.startsWith('/v1/sessions/') &&
      exportPath.endsWith('/export') &&
      !exportPath.endsWith('/events/export')
    ) {
      const sid = exportPath.slice('/v1/sessions/'.length, -'/export'.length);
      if (sid && !sid.includes('/')) {
        await handleExportSessionTranscript(handlerCtx, req, res, sid);
        return true;
      }
    }
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/sessions\/import-external(\?.*)?$/)
  ) {
    await handleImportExternalSession(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/search\/events\/stream(\?.*)?$/)
  ) {
    await handleStreamAllSessionsEvents(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/search\/events(\?.*)?$/)
  ) {
    await handleSearchAllSessionsEvents(handlerCtx, req, res);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/import-external\/candidates(\?.*)?$/)
  ) {
    await handleDiscoverExternalSessions(handlerCtx, req, res);
    return true;
  }
  return false;
}

/**
 * 会话可观测段（记忆 / 事件导出与事件流 / 统计 / fork / 删除会话与清空）
 * （P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
export async function dispatchSessionObservabilityRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/memory$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/memory$/, res);
    if (sid === null) return true;
    await handleGetSessionMemory(handlerCtx, req, res, sid);
    return true;
  }
  if (
    await dispatchSessionAuxiliaryObservabilityRoutes(req, res, url, handlerCtx)
  ) {
    return true;
  }
  // 2026-12-25：事件关系追踪（须在通用 /events 路由之前精确匹配）
  {
    const traceMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/events\/([0-9]+)\/trace(?:\?.*)?$/
    );
    if (method === 'GET' && traceMatch) {
      const sid = decodeURIComponent(traceMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleGetSessionEventTrace(
        handlerCtx,
        req,
        res,
        sid,
        traceMatch[2]
      );
      return true;
    }
  }
  // 2026-12-26：会话遥测导出（精确匹配）
  {
    const telemetryMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/telemetry(?:\?.*)?$/
    );
    if (method === 'GET' && telemetryMatch) {
      const sid = decodeURIComponent(telemetryMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleGetSessionTelemetry(handlerCtx, req, res, sid);
      return true;
    }
  }
  // 2026-12-26：会话内 occurrence 搜索（精确匹配，须在带参事件路由之前）
  {
    const occMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/search\/occurrences(?:\?.*)?$/
    );
    if (method === 'GET' && occMatch) {
      const sid = decodeURIComponent(occMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleSearchSessionOccurrences(handlerCtx, req, res, sid);
      return true;
    }
  }
  // 2026-12-25：turn 级就地 revert（历史前缀区间替换）
  {
    const revertMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/revert-turn(?:\?.*)?$/
    );
    if (method === 'POST' && revertMatch) {
      const sid = decodeURIComponent(revertMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleRevertSessionTurn(handlerCtx, req, res, sid);
      return true;
    }
  }
  // 2026-12-25：会话读状态 / 归档 / 血缘
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/read-state$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/read-state$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionReadState(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/read-state$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/read-state$/,
      res
    );
    if (sid === null) return true;
    await handleUpdateSessionReadState(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/archive$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/archive$/, res);
    if (sid === null) return true;
    await handleArchiveSession(handlerCtx, req, res, sid, true);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/unarchive$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/unarchive$/, res);
    if (sid === null) return true;
    await handleArchiveSession(handlerCtx, req, res, sid, false);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/lineage$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/lineage$/, res);
    if (sid === null) return true;
    await handleGetSessionLineage(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-12-25：运行中输入队列查询/编辑/重排/提前开始/取消
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/input-queue$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/input-queue$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionInputQueue(handlerCtx, req, res, sid);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/sessions\/(.+)\/input-queue\/reorder$/)
  ) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/input-queue\/reorder$/,
      res
    );
    if (sid === null) return true;
    await handleReorderSessionInputs(handlerCtx, req, res, sid);
    return true;
  }
  {
    const startMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/input-queue\/([^/?]+)\/start(?:\?.*)?$/
    );
    if (method === 'POST' && startMatch) {
      const sid = decodeURIComponent(startMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      await handleStartSessionInput(
        handlerCtx,
        req,
        res,
        sid,
        decodeURIComponent(startMatch[2])
      );
      return true;
    }
    const itemMatch = url.match(
      /^\/v1\/sessions\/([^/?]+)\/input-queue\/([^/?]+)(?:\?.*)?$/
    );
    if (itemMatch && (method === 'PATCH' || method === 'DELETE')) {
      const sid = decodeURIComponent(itemMatch[1]);
      if (!isValidSessionIdFormat(sid)) {
        sendInvalidSessionId(res, sid);
        return true;
      }
      const inputId = decodeURIComponent(itemMatch[2]);
      if (method === 'PATCH') {
        await handleUpdateSessionInput(handlerCtx, req, res, sid, inputId);
      } else {
        await handleCancelSessionInput(handlerCtx, req, res, sid, inputId);
      }
      return true;
    }
  }
  if (method === 'DELETE' && url.match(/^\/v1\/sessions\/(.+)\/steer\/(.+)$/)) {
    const match = url.match(/^\/v1\/sessions\/(.+)\/steer\/(.+)$/);
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/steer\/(.+)$/,
      res
    );
    if (sid === null) return true;
    await handleCancelSessionInput(handlerCtx, req, res, sid, match![2]);
    return true;
  }
  // 2026-12-25：全日志 turn outline（事件 seq 锚点 + settled 回复预览）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/turn-outline$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/turn-outline$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionTurnOutline(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-12-25：全日志结构化事件搜索
  if (
    method === 'GET' &&
    url.match(/^\/v1\/sessions\/(.+)\/events\/search(\?.*)?$/)
  ) {
    const sid = requireSessionId(
      url.replace(/\?.*$/, ''),
      /^\/v1\/sessions\/(.+)\/events\/search$/,
      res
    );
    if (sid === null) return true;
    await handleSearchSessionEvents(handlerCtx, req, res, sid);
    return true;
  }
  // 2026-12-25：会话读取切面 opening 快照（Observation + liveTurnSnapshot）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/observation$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/observation$/,
      res
    );
    if (sid === null) return true;
    await handleGetSessionObservation(handlerCtx, req, res, sid);
    return true;
  }
  // P7（2026-08-25）：事件导出（jsonl/json，fromSeq/toSeq）
  // GET /v1/sessions/:id/events/export?format=jsonl|json&fromSeq&toSeq
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/events\/export$/)) {
    const sid = requireSessionId(
      url,
      /^\/v1\/sessions\/(.+)\/events\/export$/,
      res
    );
    if (sid === null) return true;
    await handleExportSessionEvents(handlerCtx, req, res, sid);
    return true;
  }
  // M1 事件溯源：获取会话事件流
  // GET /v1/sessions/:id/events?fromSeq=X&toSeq=Y&types=a,b&limit=N
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/events$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/events$/, res);
    if (sid === null) return true;
    await handleGetSessionEvents(handlerCtx, req, res, sid);
    return true;
  }
  // D7（2026-08-24）：事件投影统计
  // GET /v1/sessions/:id/stats — 消息/工具/轮次/压缩统计（与 /v1/usage 维度不同）
  if (method === 'GET' && url.match(/^\/v1\/sessions\/(.+)\/stats$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/stats$/, res);
    if (sid === null) return true;
    await handleGetSessionStats(handlerCtx, req, res, sid);
    return true;
  }
  // D3（2026-08-24）：事件级 fork
  // POST /v1/sessions/:id/fork — body: { boundary?, childTitle? }
  if (method === 'POST' && url.match(/^\/v1\/sessions\/(.+)\/fork$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)\/fork$/, res);
    if (sid === null) return true;
    await handleForkSession(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/sessions\/(.+)$/)) {
    const sid = requireSessionId(url, /^\/v1\/sessions\/(.+)$/, res);
    if (sid === null) return true;
    await handleDeleteSession(handlerCtx, req, res, sid);
    return true;
  }
  if (method === 'DELETE' && url === '/v1/sessions') {
    await handleClearAllSessions(handlerCtx, req, res);
    return true;
  }
  return false;
}

const sessionObservationLogger = getLogger('infra:http:session-observation');

/**
 * GET /v1/sessions/:id/observation — 会话读取切面 opening 快照。
 * 只读：不写事件、不改投影；返回 observation + liveTurnSnapshot（与 SessionFollowOpening 同形）。
 */
export async function handleGetSessionObservation(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const metaOnly =
      url.searchParams.get('meta') === '1' ||
      url.searchParams.get('lite') === '1';
    const coreAPI = getCoreAPI();
    const payload = metaOnly
      ? await coreAPI.getSessionObservationLite(sessionId)
      : await coreAPI.getSessionObservation(sessionId);
    if (!payload) {
      sendNotFound(res, 'Session observation not found');
      return;
    }
    sendJsonPayload(req, res, payload, 200);
  } catch (err) {
    sessionObservationLogger.warn('读取会话 observation 失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_observation',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话 observation 失败' }));
    }
  }
}

const sessionEventRelationsLogger = getLogger(
  'infra:http:session-event-relations'
);

/**
 * GET /v1/sessions/:id/events/:seq/trace
 * 2026-12-25：事件关系追踪（source/derived/shadowed/替换链），只读派生视图。
 */
export async function handleGetSessionEventTrace(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string,
  seqRaw: string
): Promise<void> {
  try {
    const seq = Number.parseInt(seqRaw, 10);
    if (!Number.isFinite(seq) || seq <= 0 || String(seq) !== seqRaw) {
      sendBadRequest(res, 'seq must be a positive integer');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const trace = buildSessionEventTrace(events, seq);
    if (!trace) {
      sendNotFound(res, `Event not found: ${seq}`);
      return;
    }
    sendJsonPayload(req, res, trace, 200);
  } catch (err) {
    sessionEventRelationsLogger.warn('读取会话事件关系失败', {
      sessionId,
      seq: seqRaw,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_event_relations',
      context: { sessionId, seq: seqRaw },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话事件关系失败' }));
    }
  }
}

const sessionTelemetryLogger = getLogger('infra:http:session-telemetry');

/** GET /v1/sessions/:id/telemetry?format=json|jsonl&redact=1 */
export async function handleGetSessionTelemetry(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const formatRaw = (url.searchParams.get('format') ?? 'json').trim();
    if (formatRaw !== 'json' && formatRaw !== 'jsonl') {
      sendBadRequest(res, 'format must be json or jsonl');
      return;
    }
    const redactRaw = url.searchParams.get('redact');
    const redact = !(redactRaw === '0' || redactRaw === 'false');
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const session = await coreAPI.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const exported = buildSessionTelemetryExport({
      sessionId,
      ...(session.title ? { title: session.title } : {}),
      events,
      redact,
    });
    const payload = serializeSessionTelemetryExport(exported, formatRaw);
    res.writeHead(200, {
      'Content-Type':
        formatRaw === 'jsonl'
          ? 'application/x-ndjson; charset=utf-8'
          : 'application/json; charset=utf-8',
    });
    res.end(payload);
  } catch (err) {
    sessionTelemetryLogger.warn('读取会话遥测失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_telemetry_export',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '读取会话遥测失败' }));
    }
  }
}

const logger = getLogger('infra:http:session-search-occurrences');

/** GET /v1/sessions/:id/search/occurrences?q=&limit=&cursor=&caseSensitive= */
export async function handleSearchSessionOccurrences(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const q = (url.searchParams.get('q') ?? '').trim();
    if (!q) {
      sendBadRequest(res, '缺少搜索关键词 q');
      return;
    }
    const limitRaw = url.searchParams.get('limit');
    let limit = 20;
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        sendBadRequest(res, 'limit must be a positive integer');
        return;
      }
      limit = Math.min(parsed, 100);
    }
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const caseSensitive = url.searchParams.get('caseSensitive') === 'true';
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { events } = await coreAPI.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    });
    const result = searchSessionOccurrences(events, q, {
      limit,
      ...(cursor ? { cursor } : {}),
      caseSensitive,
    });
    sendJsonPayload(req, res, result, 200);
  } catch (err) {
    logger.warn('会话 occurrence 搜索失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_search_occurrences',
      context: { sessionId },
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '会话 occurrence 搜索失败' }));
    }
  }
}
