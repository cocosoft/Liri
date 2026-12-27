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
import { sendApiError } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { Message } from '@modules/session/types/message';
import { MessageRole } from '@modules/session/types/message';
// 2026-10-01（子批 C 第 19 条收口）：`dedupeMessagesToolCallBlocks` 实现已**下沉** `utils/chatBlocks.ts`(infra)
// —— 原经 `@modules/chat`(app) 取值构成 1 条 `infrastructure(service) -> chat(app)` 倒挂；
// 改指 infra ⇒ `service -> infra` **合法**（该边消失）。其类型阻断（`Message` / `LiriEventType`）已由 B11 迁 `session/types/` 解除。
import { dedupeMessagesToolCallBlocks } from '@openliri/infra/utils/chatBlocks';
// 2026-12-06（P0-3）：压缩链路合成的尾随 `Continue.` 用户消息只服务上游协议，
// 展示接口必须过滤（模型请求侧不受影响）
import { isSyntheticTrailingUserMessage } from '@shared/constants/syntheticMessages';
// 2026-11-24（R00-003 下沉）：`work_mode` / `tool_profile` 的取值契约移到 infra
// ⇒ 本文件不再动态导入 `@modules/chat` / `@modules/tools`（两条 service→app 盲区边消失）。
import { isWorkMode } from '@openliri/infra/utils/contracts/workMode';
import { isKnownToolProfileTag } from '@openliri/infra/utils/contracts/toolProfileTags';
import type { LiriEventType } from '@modules/session/types/events';
import type { SessionWorkspaceInfo } from '@modules/runtime/api/CoreAPI';
import {
  deriveSessionLogStats,
  SessionLogProjectionCache,
  getYieldRegistry,
  replayTimelineUntil,
  type LiteSessionSummary,
} from '@modules/session';
import { filterSessionsBySection } from '@modules/session/kernel/SessionOrganization';
import {
  tryParseJson,
  sendBadRequest,
  sendNotFound,
  rejectIfSessionUnavailable,
  rejectInvalidTitle,
  normalizeTimestamp,
  validateWorkspacePathInput,
} from './session-handlers-utils';
import { paginateSessions } from './sessionPagination';
import { truncateMessagesPayloadForTransport } from './sessionMessageBlockTransport';
import { sendJsonPayload } from './jsonResponse';
import { updateWorkspaceSessionLedger } from './workspaceSessionLedger';
import {
  clearSessionProjectionCache,
  getSessionProjectionPersistentCache,
} from './session-log-projection-cache';
// 2026-11-11：`AppError` 用于把自主度 × 权限档冲突映射成 400（见下方 catch）
import {
  AppError,
  LOCAL_REQUEST_BASE_URL,
  LOCAL_SERVICE_HOST,
} from '@openliri/kernel';
// P1（2026-11-04）：会话级权限模式（UI 第三层）的 9 档取值域（唯一真源在 infra）
import {
  AUTONOMY_PERMISSION_CONFLICT,
  PERMISSION_MODES,
  SECURITY_TIERS,
  isSecurityTier,
  resolveSecurityTier,
  type PermissionMode,
} from '@openliri/infra/permission';

const logger = getLogger('infra:http:session-handlers');

/** 后端项目实体 id（`proj_<毫秒>_<随机>`；与 client `isProjectEntityId` 同口径） */
const PROJECT_ENTITY_ID_RE = /^proj_\d+_[a-z0-9]+$/i;

/**
 * 阶段一（2026-09-04）：项目会话判定收敛 helper。
 * 事实面收敛到 `metadata.projectId`；moduleType==='project' 或 legacy `workspaceId`
 * （`project-*` 前缀 / `proj_<ms>_<rand>` 实体 id）兜底。
 *
 * 2026-11-03：补上 `proj_*` —— 历史会话与"补 projectId 之前"的自主执行会话常**只有**
 * `workspaceId = proj_*`；此前只认 `project-` 前缀 ⇒ 服务端按 `projectId` /
 * `moduleType=project` 过滤会漏掉它们（前端靠 `workspaceId` 兜底才显示）。
 */
function legacyProjectModuleType(
  md: Record<string, unknown> | undefined
): string | undefined {
  if (md?.moduleType) return md.moduleType as string;
  const ws = md?.workspaceId;
  if (typeof ws !== 'string') return undefined;
  if (/^project-/.test(ws) || PROJECT_ENTITY_ID_RE.test(ws)) return 'project';
  return undefined;
}

/** 会话关联的 projectId（metadata.projectId 优先，workspaceId `project-*` / `proj_*` 兜底） */
function effectiveProjectId(
  md: Record<string, unknown> | undefined
): string | undefined {
  const pid = md?.projectId;
  if (typeof pid === 'string' && pid) return pid;
  const ws = md?.workspaceId;
  if (typeof ws !== 'string') return undefined;
  const m = /^project-(.+)$/.exec(ws);
  if (m) return m[1];
  // 2026-11-03：`proj_*` 本身就是项目 id（与前端 `sessionBelongsToProject` 同口径）
  if (PROJECT_ENTITY_ID_RE.test(ws)) return ws;
  return undefined;
}

// ========== Session Handlers ==========

/** 会话列表的作用域过滤参数（`/v1/sessions?moduleType=&projectId=`） */
/**
 * 会话 API 的 5xx 兜底（本地包装）。
 *
 * 2026-12-12（P2）：会话 handler 的 25 个 catch 分支都发同一条 `Internal server error`，
 * 逐处展开 `sendApiError` 会把本已接近 2000 行上限的文件继续撑大 ⇒ 收敛为一个委托调用
 * （构造点仍是 `handler-utils#sendApiError`，此处只做参数固定，不另立形态）。
 */
function sendInternalError(res: http.ServerResponse): void {
  sendApiError(res, {
    status: 500,
    code: 'internal_error',
    message: 'Internal server error',
  });
}

export interface SessionScopeFilter {
  moduleType?: string;
  projectId?: string;
}

/** 作用域过滤单一实现：`lite` 与非 `lite` 共用；缺省 moduleType 视为 chat，并支持 workspaceId 兜底。 */
export function applySessionScopeFilter<T>(
  items: T[],
  filter: SessionScopeFilter,
  readMetadata: (item: T) => Record<string, unknown> | undefined
): T[] {
  const moduleType = filter.moduleType?.trim() || undefined;
  const projectId = filter.projectId?.trim() || undefined;
  if (!moduleType && !projectId) return items;
  return items.filter((item) => {
    const md = readMetadata(item);
    if (moduleType && (legacyProjectModuleType(md) ?? 'chat') !== moduleType) {
      return false;
    }
    if (projectId && effectiveProjectId(md) !== projectId) return false;
    return true;
  });
}

/**
 * 全文搜索历史消息（FTS5 倒排索引）
 * GET /v1/sessions/messages/search?q=关键词&limit=N
 * 2026-09-18：全局搜索"搜不到历史消息"根因——前端只过滤会话标题，
 * 从未调用后端消息全文搜索；此 handler 暴露 FTS 能力。
 */
export async function handleSearchMessagesFTS(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const q = (url.searchParams.get('q') ?? '').trim();
    // N-66（2026-09-20）：**可选**作用域参数 —— 侧栏搜索传当前 moduleType；全局搜索不传
    const moduleType = (url.searchParams.get('moduleType') ?? '').trim();
    const limit = Math.min(
      Number.parseInt(url.searchParams.get('limit') ?? '10', 10) || 10,
      50
    );
    if (!q) {
      sendBadRequest(res, '缺少搜索关键词 q');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    // N-66：把"作用域"下推为**该模块的会话 id 集合**，交由 FTS 引擎在**截断前**过滤
    // ⇒ 消除"本作用域确有命中、却被全局前 N 条挤出"与"后端有命中、UI 显示无结果"的静默不一致。
    // 未传 `moduleType` 时保持全局语义（行为与修复前完全一致）。
    let allowedSessionIds: Set<string> | undefined;
    if (moduleType) {
      const all = await coreAPI.listSessions();
      allowedSessionIds = new Set(
        all
          .filter((s) => {
            const md = s.metadata as Record<string, unknown> | undefined;
            // 与前端 `resolveSessionModuleType` 同口径：metadata.moduleType 优先、
            // legacy `project-` 前缀兜底，其余（无 moduleType 的普通会话）视为 chat
            return (legacyProjectModuleType(md) ?? 'chat') === moduleType;
          })
          .map((s) => s.id)
      );
    }
    // 2026-12-07：`meta=1` 时返回 `{results, meta}` —— UI 据此如实提示
    // “扇出超时/坏片跳过 ⇒ 部分结果”，未带该参数时保持原数组契约。
    const wantMeta = url.searchParams.get('meta') === '1';
    if (wantMeta) {
      const payload = await coreAPI.searchMessagesFTSWithMeta(
        q,
        limit,
        allowedSessionIds
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    const results = await coreAPI.searchMessagesFTS(
      q,
      limit,
      allowedSessionIds
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(results));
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

export async function handleListSessions(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const lite = url.searchParams.get('lite') === 'true';
    const moduleType = url.searchParams.get('moduleType');
    const projectId = url.searchParams.get('projectId');
    const scope: SessionScopeFilter = {
      ...(moduleType ? { moduleType } : {}),
      ...(projectId ? { projectId } : {}),
    };

    let sessions: unknown;
    if (lite) {
      // 2026-10-31（隔离 P2）：`lite` 之前**忽略**作用域参数，且投影里连
      // `moduleType`/`projectId` 都没有 ⇒ 前端连兜底过滤都做不到。现两个分支共用
      // `applySessionScopeFilter`（单一实现），lite 投影也已带作用域字段。
      const liteItems = await coreAPI.listLiteSessions();
      sessions = applySessionScopeFilter<LiteSessionSummary>(
        liteItems,
        scope,
        (s) => ({
          moduleType: s.moduleType,
          projectId: s.projectId,
          // 2026-11-03：历史会话可能只有 workspaceId（`proj_*`）⇒ 兜底判归属
          workspaceId: s.workspaceId,
        })
      );
    } else {
      const full = await coreAPI.listSessions();
      sessions = applySessionScopeFilter(
        full,
        scope,
        (s) => s.metadata as Record<string, unknown> | undefined
      );
    }

    // 2026-12-25：默认排除已归档会话；显式 includeArchived=true 返回全部
    if (
      url.searchParams.get('includeArchived') !== 'true' &&
      Array.isArray(sessions)
    ) {
      sessions = (sessions as Array<Record<string, unknown>>).filter((s) => {
        const metadata = (s.metadata ?? {}) as Record<string, unknown>;
        const archived =
          typeof s.archivedAt === 'string' ? s.archivedAt : metadata.archivedAt;
        return !(typeof archived === 'string' && archived.length > 0);
      });
    }
    // 2026-12-25：按 section 服务端过滤（与归档/作用域过滤同链路）
    const sectionFilter = (url.searchParams.get('section') ?? '').trim();
    if (sectionFilter && Array.isArray(sessions)) {
      sessions = filterSessionsBySection(
        sessions as Array<{ section?: unknown; metadata?: unknown }>,
        sectionFilter
      ) as typeof sessions;
    }
    // 2026-12-25：按 lastReadAt vs updatedAt 计算未读（无需读事件日志；无已读记录按未读=false）
    if (Array.isArray(sessions)) {
      sessions = (sessions as Array<Record<string, unknown>>).map((s) => {
        const metadata = (s.metadata ?? {}) as Record<string, unknown>;
        const lastReadAt =
          typeof metadata.lastReadAt === 'number'
            ? metadata.lastReadAt
            : typeof (s as { lastReadAt?: unknown }).lastReadAt === 'number'
              ? (s as { lastReadAt: number }).lastReadAt
              : undefined;
        const rawUpdatedAt = s.updatedAt;
        const updatedAtMs =
          typeof rawUpdatedAt === 'number'
            ? rawUpdatedAt
            : typeof rawUpdatedAt === 'string'
              ? Date.parse(rawUpdatedAt)
              : NaN;
        const hasUnread =
          lastReadAt !== undefined &&
          Number.isFinite(updatedAtMs) &&
          updatedAtMs > lastReadAt;
        return { ...s, hasUnread };
      });
    }

    // P2-4：分页契约（`paginated=1`）——默认不启用，保持数组响应不变
    if (url.searchParams.get('paginated') === '1') {
      const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
      const rawOffset = Number.parseInt(
        url.searchParams.get('offset') ?? '',
        10
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          paginateSessions(
            sessions as unknown[],
            Number.isFinite(rawLimit) ? rawLimit : 100,
            Number.isFinite(rawOffset) ? rawOffset : 0
          )
        )
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(sessions));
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
 * 处理创建会话请求
 */
export async function handleCreateSession(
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
    const {
      title,
      model,
      workspaceId,
      workspace_path,
      moduleType,
      projectId,
      work_mode,
      temporary,
    } = data;
    // L4-fix: title 类型校验 —— 原实现直接 `title as string | undefined` 硬断言，
    // 传入非 string（对象/数组/数字）会被静默写入，导致前端展示异常。
    if (title !== undefined && typeof title !== 'string') {
      sendBadRequest(res, 'title must be a string');
      return;
    }
    // Phase 0.E：创建时支持 plan/do 模式（旧 /v1/workspaces/:id/sessions 的 mode 迁入）
    if (work_mode !== undefined && !isWorkMode(work_mode)) {
      sendBadRequest(res, 'work_mode must be "plan" | "do"');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();

    // 将 model、workspaceId、moduleType、projectId 存入 session metadata
    const metadata: Record<string, unknown> = {};
    if (model) metadata.model = model as string;
    if (workspaceId) metadata.workspaceId = workspaceId as string;
    if (workspace_path) metadata.workspacePath = workspace_path as string;
    if (moduleType) metadata.moduleType = moduleType as string;
    if (projectId) metadata.projectId = projectId as string;
    if (work_mode) metadata.workMode = work_mode as 'plan' | 'do';
    // A1 临时对话：temporary=true 写入 metadata 持久化标记（CS02，禁止字符串匹配）
    if (temporary === true) metadata.temporary = true;
    // 2026-10-31（隔离缺陷 §七裁定 2，写侧补写）：调用方没给 moduleType 时按
    // projectId / workspaceId 形态落定 —— 否则该会话在模块视图里"无家可归"，
    // 前端只能反推（`proj_*` 反推不出 ⇒ 一律落 chat，正是缺陷 R2）。
    if (!metadata.moduleType) {
      const pid = typeof projectId === 'string' ? projectId.trim() : '';
      const wid = typeof workspaceId === 'string' ? workspaceId.trim() : '';
      const projectLike =
        PROJECT_ENTITY_ID_RE.test(pid) ||
        PROJECT_ENTITY_ID_RE.test(wid) ||
        /^project-/.test(wid);
      metadata.moduleType = projectLike ? 'project' : 'chat';
    }

    const session = await coreAPI.createSession({
      title: title as string | undefined,
      metadata,
    });
    if (typeof session?.id === 'string') {
      await updateWorkspaceSessionLedger(session.id, metadata, 'attach');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(session));
    ctx.broadcastEvent('session:created', { id: session?.id });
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
 * 处理获取会话详情请求
 */
export async function handleGetSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const session = await coreAPI.getSession(sessionId);
    if (!session) {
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
 * N-45（2026-09-20）：**会话级** yield 状态的读时派生（不新建表 —— 让出标记本已持久化）。
 *
 * 背景：yield 收尾时 `turn/end` 已写入 `finishReason:'yielded'`（`ChatManager`）；
 * 真正缺的是"当前结算状态" —— 它是**进程内**的（`YieldRegistry`），重启即丢。
 *
 * 返回：`'waiting'` = 仍在等子代理结算（registry 有登记，权威且零成本）；
 *      `'unresolved'` = 已让出但等待登记不存在（进程重启 / 结算丢失）；`undefined` = 无 yield 语义。
 *
 * **为何做成"会话级"而非标在某条消息上（两轮 UI 实测的结论）**：真实让出轮次的派生消息只有
 * `[user, tool]`（该轮 `contentLength: 0`，助手只有 thinking + tool_call ⇒ 不产出助手条目），
 * 而前端 store（`chat-message-set-messages.ts:95-114`）会把**无 assistant 可回填的 tool 消息整体丢弃**
 * ⇒ 任何"挂在消息上"的状态都随消息一起消失（详见台账 N-48）。故状态与会话绑定、由会话级 UI 消费。
 *
 * **检测口径**：`waiting` 取内存 registry；`unresolved` 取**事件尾窗口内最后一条 `turn/end`
 * 的 finishReason**（结构化事实，避免对工具结果做字符串匹配 —— tool 消息 metadata 实测无工具名）。
 * 成本控制：仅当 registry 未 waiting 且会话非 streaming 时才读事件尾。
 */
export async function deriveYieldState(
  sessionId: string
): Promise<'waiting' | 'unresolved' | undefined> {
  if (getYieldRegistry().isWaiting(sessionId)) return 'waiting';
  if (getCoreAPI().chatManager?.isSessionStreaming(sessionId)) return undefined;
  return (await lastTurnYielded(sessionId)) ? 'unresolved' : undefined;
}

/**
 * 末轮是否以 `sessions_yield` 让出 —— 取事件尾窗口内**最后一条 `turn/end`** 的 finishReason。
 *
 * 窗口取 `recent + limit=200`（尾优先）：让出后若没有续跑轮，该 `turn/end` 必在窗口内；
 * 窗口内取不到 `turn/end` 时判为"未让出"（**fail-safe**：宁可不提示，也不误报"未恢复"）。
 */
async function lastTurnYielded(sessionId: string): Promise<boolean> {
  try {
    const { events } = await getCoreAPI().getSessionEvents(sessionId, {
      types: ['turn/end'],
      limit: 200,
      recent: true,
    });
    const lastTurnEnd = events[events.length - 1];
    const reason = (lastTurnEnd?.data as { finishReason?: string } | undefined)
      ?.finishReason;
    return reason === 'yielded';
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'deriveYieldState:lastTurnEnd',
    });
    return false;
  }
}

/**
 * 2026-12-06（P0-3）：展示接口过滤压缩链路合成的 `Continue.` 用户消息。
 *
 * 判据见 `isSyntheticTrailingUserMessage`（结构化标记优先，存量按投影 id + 固定正文识别）。
 * 只作用于**展示读**；模型请求历史仍保留该消息（上游要求以 user 结尾）。
 */
function dropSyntheticTrailingUserMessages<
  T extends {
    role?: unknown;
    id?: unknown;
    content?: unknown;
    metadata?: unknown;
  },
>(messages: T[]): T[] {
  return messages.filter((m) => !isSyntheticTrailingUserMessage(m));
}

/**
 * 处理获取会话消息列表请求
 */
export async function handleGetSessionMessages(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    // P1-21：启动后首个请求（前端最常见动作）若命中本 handler，确保会话已加载
    await coreAPI.ensureSessionsLoaded();
    // TB-14（2026-09-24）：会话已被外部进程软删除 ⇒ 统一 404。否则下面的内存分支会
    // 返回**陈旧投影消息**（实测：删除后仍返回被删会话的消息），与详情接口 404 自相矛盾。
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    // KB-LONG-SESSION（2026-08-29）：分页参数——limit 传 >0 时取末尾 limit 条，
    // before 为 lastEventSeq 游标（加载更早历史）。不传 limit 返回全量（行为不变）。
    const url = new URL(req.url ?? '', LOCAL_REQUEST_BASE_URL);
    const limitParam = url.searchParams.get('limit');
    const beforeParam = url.searchParams.get('before');
    const cursorParam = url.searchParams.get('cursor');
    // #27（2026-10-30）：可见条目预算（非 tool 消息条数）—— 工具记录不占首屏预算
    const maxVisibleParam = url.searchParams.get('maxVisible');
    // P0-4（2026-11-05）：任务分区（PDCA 步骤消息）默认不返回；审计视图显式 `?includeTask=1`
    const includeTaskParam = url.searchParams.get('includeTask');
    const result = await coreAPI.getSessionMessages(sessionId, {
      limit: limitParam ? parseInt(limitParam, 10) : undefined,
      before: beforeParam ? parseInt(beforeParam, 10) : undefined,
      ...(cursorParam ? { cursor: cursorParam } : {}),
      maxVisible: maxVisibleParam ? parseInt(maxVisibleParam, 10) : undefined,
      includeTaskMessages:
        includeTaskParam === '1' || includeTaskParam === 'true',
    });
    // Fix1（2026-09-05）：读路径统一按 toolCallId 去重（与前端/写路径同策略）——
    // 历史双写或 SSE 重复发送导致的同 call 重复块不再外溢到接口（实测 189 块 → 186 唯一）。
    let payload: unknown = result;
    if (Array.isArray(result)) {
      payload = dropSyntheticTrailingUserMessages(
        dedupeMessagesToolCallBlocks(result)
      );
    } else if (
      result &&
      typeof result === 'object' &&
      Array.isArray((result as { messages?: unknown[] }).messages)
    ) {
      payload = {
        ...result,
        messages: dropSyntheticTrailingUserMessages(
          dedupeMessagesToolCallBlocks(
            (result as { messages: Array<Record<string, unknown>> }).messages
          )
        ),
      };
    }
    payload = truncateMessagesPayloadForTransport(payload);
    sendJsonPayload(req, res, payload);
  } catch (err) {
    if (
      err instanceof Error &&
      (err as { code?: string }).code === 'invalid_cursor'
    ) {
      if (!res.headersSent) sendBadRequest(res, err.message);
      return;
    }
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
 * B2（2026-10-30，一致性核查 §9.4）：`GET /v1/sessions/:id/round-summaries?limit=N`
 *
 * 一次请求返回整会话每轮摘要（`userMsg` / `assistantMsg` 各 ≤60 字，`roundIndex` 为**绝对轮号**）。
 * 为什么需要：消息是**尾部分页**的，前端只能对已加载的一页算摘要（26 轮会话只显示最近 9 轮），
 * 未加载轮次没有文本 ⇒ 轮次导航退化为"只有编号"。此端点让导航器一次补齐，不必每轮各发请求。
 */
export async function handleGetSessionRoundSummaries(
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
    const url = new URL(req.url ?? '', LOCAL_REQUEST_BASE_URL);
    const limitRaw = url.searchParams.get('limit');
    let limit: number | undefined;
    if (limitRaw !== null) {
      limit = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(limit) || limit <= 0) {
        sendBadRequest(res, 'limit must be a positive integer');
        return;
      }
    }
    const payload = await coreAPI.getSessionRoundSummaries(sessionId, {
      limit,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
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
 * 只读时间旅行（演进方案 W5）：`GET /v1/sessions/:id/timeline?untilSeq=N`
 *
 * 语义：返回「截至 `untilSeq` 的会话长什么样」——由事件日志派生，**只读**。
 * - 不传 `untilSeq` ⇒ 全量视图（等价现状）；
 * - **不克隆执行、不写事件、不动 execution store**（方案明确"先只读验证价值"）；
 * - `isHistoricalSlice=true` ⇒ 事件日志里确实存在晚于该点的事件（这份视图是历史切片）。
 */
export async function handleGetSessionTimeline(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const url = new URL(req.url ?? '', LOCAL_REQUEST_BASE_URL);
    const untilRaw = url.searchParams.get('untilSeq');
    let untilSeq: number | undefined;
    if (untilRaw !== null) {
      untilSeq = Number.parseInt(untilRaw, 10);
      if (!Number.isFinite(untilSeq) || untilSeq < 0) {
        sendBadRequest(res, 'untilSeq must be a non-negative integer');
        return;
      }
    }

    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }

    // 只读：`toSeq` 已由既有 getSessionEvents 支持，这里不新增读取实现
    const { events, tailSeq } = await coreAPI.getSessionEvents(sessionId, {
      ...(untilSeq !== undefined ? { toSeq: untilSeq } : {}),
    });
    const slice = replayTimelineUntil(events, untilSeq, tailSeq);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        sessionId,
        untilSeq: slice.untilSeq ?? null,
        tailSeq,
        eventCount: slice.eventCount,
        isHistoricalSlice: slice.isHistoricalSlice,
        messages: slice.messages,
      })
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
 * 处理添加会话消息请求（写前持久化：前端发送前先落盘用户消息，断网时失败由前端 outbox 补发）
 * body: { id, role, content, timestamp, session_id, replyToId, metadata }
 * 幂等：按消息 id 查重，已存在则直接返回 idempotent: true
 */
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
    await coreAPI.clearAllSessions(moduleType);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    ctx.broadcastEvent('session:cleared', {});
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
export async function handleUpdateSessionMeta(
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
    const coreAPI = getCoreAPI();
    // SESS-13：不存在 / 跨身份会话返回 404（此前静默 200 且无任何写入）
    if (await rejectIfSessionUnavailable(coreAPI, sessionId, res)) return;

    // M1-T1.3（2026-08-31）：pinned 严格 boolean 校验（防字符串 "false" 误置真）
    if (data.pinned !== undefined && typeof data.pinned !== 'boolean') {
      sendBadRequest(res, 'pinned must be a boolean');
      return;
    }
    let autoResumeMode: 'resume' | 'ask' | 'off' | undefined;
    if (data.auto_resume_mode !== undefined) {
      if (
        data.auto_resume_mode !== 'resume' &&
        data.auto_resume_mode !== 'ask' &&
        data.auto_resume_mode !== 'off'
      ) {
        sendBadRequest(
          res,
          'auto_resume_mode must be "resume" | "ask" | "off"'
        );
        return;
      }
      autoResumeMode = data.auto_resume_mode;
    }
    let expectedMetadataRevision: number | undefined;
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
      expectedMetadataRevision = data.expectedMetadataRevision;
    }
    // 2026-12-25：session 分区标签校验（string 最长 40；null/空字符串清除）
    let sectionValue: string | null | undefined;
    if (data.section !== undefined) {
      if (data.section === null) {
        sectionValue = null;
      } else if (typeof data.section === 'string') {
        const trimmed = data.section.trim();
        if (trimmed.length > 40) {
          sendBadRequest(res, 'section must be at most 40 characters');
          return;
        }
        sectionValue = trimmed.length > 0 ? trimmed : null;
      } else {
        sendBadRequest(res, 'section must be a string or null');
        return;
      }
    }

    // 2026-10-04：plan/do 工作模式切换（输入区开关）——边界校验 fail loud，与
    // chat-handlers 的 work_mode 校验同一套语义（非法值 → 400，不静默忽略）。
    // 2026-11-24：取值契约在 infra（`utils/workMode`）⇒ 静态引用，不再动态导入 app。
    if (data.work_mode !== undefined && !isWorkMode(data.work_mode)) {
      sendBadRequest(res, 'work_mode must be "plan" | "do"');
      return;
    }

    // P4b（2026-10-16）：tool_profile 边界校验 —— 必须是字符串数组，且每个标签**已登记**
    // （`isKnownToolProfileTag` 的单一事实源 = infra `utils/toolProfileTags` 的标签表；app 侧映射表
    // 以 `Record<ToolProfileTag, …>` 声明 ⇒ 两侧不一致会编译期报错）。
    // 同 work_mode 口径：非法值 → 400，**不静默忽略** —— 静默忽略正是本项要修的根因：
    // 此前本 handler 的字段白名单里没有 toolProfile ⇒ 传了也被丢掉、且无任何提示，
    // 于是 `session.metadata.toolProfile` 成了「只有读方、没有写方」的休眠入口（TG-4 不可用）。
    // 2026-11-24：标签表在 infra（`utils/toolProfileTags`）⇒ 静态引用（同 work_mode）。
    if (data.tool_profile !== undefined) {
      if (
        !Array.isArray(data.tool_profile) ||
        data.tool_profile.some((t: unknown) => typeof t !== 'string')
      ) {
        sendBadRequest(res, 'tool_profile must be an array of strings');
        return;
      }
      const unknown = (data.tool_profile as string[]).filter(
        (t) => !isKnownToolProfileTag(t)
      );
      if (unknown.length > 0) {
        sendBadRequest(
          res,
          `unknown tool_profile tag(s): ${unknown.join(', ')}`
        );
        return;
      }
    }

    // PR-3（2026-10-23）：会话级审批模式 —— 只接受白名单值（非法值 400，不静默忽略）
    if (
      data.approval_mode !== undefined &&
      data.approval_mode !== 'ask' &&
      data.approval_mode !== 'auto-local'
    ) {
      sendBadRequest(res, 'approval_mode must be "ask" | "auto-local"');
      return;
    }

    // P1（2026-11-04）：会话级**权限模式**（UI 第三层）—— 只接受 9 档白名单，
    // 或 `null`（= 清除会话覆盖、跟随进程默认档）。非法值 400，不静默忽略。
    const rawPermissionMode = data.permission_mode;
    if (
      rawPermissionMode !== undefined &&
      rawPermissionMode !== null &&
      (typeof rawPermissionMode !== 'string' ||
        !(PERMISSION_MODES as readonly string[]).includes(rawPermissionMode))
    ) {
      sendBadRequest(
        res,
        `permission_mode must be one of: ${PERMISSION_MODES.join(', ')} (or null)`
      );
      return;
    }

    // 2026-12-19：默认安全三档 preset（仅工作区 / 需确认 / 全开）—— 只接受白名单值；
    // 底层字段由 `resolveSecurityTier` 单一映射，调用方不得再同时传 approval_mode /
    // permission_mode（两种写入口并存会静默覆盖，按 400 拒绝）。
    const rawSecurityTier = data.security_tier;
    if (rawSecurityTier !== undefined && !isSecurityTier(rawSecurityTier)) {
      sendBadRequest(
        res,
        `security_tier must be one of: ${SECURITY_TIERS.join(', ')}`
      );
      return;
    }
    if (
      rawSecurityTier !== undefined &&
      (data.approval_mode !== undefined || rawPermissionMode !== undefined)
    ) {
      sendBadRequest(
        res,
        'security_tier cannot be combined with approval_mode or permission_mode'
      );
      return;
    }
    const tierPreset =
      rawSecurityTier !== undefined
        ? resolveSecurityTier(rawSecurityTier)
        : undefined;

    // B1（2026-11-09）：会话自主度 —— 只接受白名单值（非法值 400，不静默忽略）
    if (
      data.autonomy !== undefined &&
      data.autonomy !== 'interactive' &&
      data.autonomy !== 'demand'
    ) {
      sendBadRequest(res, 'autonomy must be "interactive" | "demand"');
      return;
    }

    // P0-1（2026-11-05）：会话工作区**重新定位**（工作区被删后的一键恢复入口）。
    // 边界校验 fail loud（同 work_mode / tool_profile 口径）：只接受绝对路径 + 已存在目录。
    // 2026-12-05：`null` = 清除会话覆盖（回落到项目目录 / 裸会话兜底），属合法入参。
    let workspaceChange: { path: string | null } | null = null;
    if (data.workspace_path !== undefined) {
      if (data.workspace_path === null) {
        workspaceChange = { path: null };
      } else {
        const checked = validateWorkspacePathInput(data.workspace_path);
        if (!checked.ok) {
          sendBadRequest(res, checked.error);
          return;
        }
        workspaceChange = { path: checked.path };
      }
    }

    // 2026-12-05：目录变更走专用端口（流式中 / 严格边界会话 = 409；并落审计事件）。
    // 先处理它：被拒绝时直接返回，不再写其它字段。
    const hasNonWorkspaceMeta =
      data.model !== undefined ||
      data.workspace_id !== undefined ||
      data.provider_id !== undefined ||
      data.tasks_override !== undefined ||
      data.pinned !== undefined ||
      data.work_mode !== undefined ||
      data.autonomy !== undefined ||
      data.tool_profile !== undefined ||
      sectionValue !== undefined ||
      autoResumeMode !== undefined ||
      data.approval_mode !== undefined ||
      rawPermissionMode !== undefined ||
      data.security_tier !== undefined;

    let workspace: SessionWorkspaceInfo | undefined;
    if (workspaceChange) {
      // 2026-12-27 Issue #1062：透传 optimistic revision 并暂抑制广播，
      // 由本 handler 在所有字段写入完成后单点广播（避免 revision 双增/重复事件）。
      const result = await coreAPI.updateSessionWorkspace(
        sessionId,
        workspaceChange.path,
        {
          suppressMetaBroadcast: true,
          ...(expectedMetadataRevision !== undefined
            ? { expectedMetadataRevision }
            : {}),
        }
      );
      if (!result.ok) {
        if (result.reason === 'not_found') {
          sendNotFound(res, 'Session not found');
          return;
        }
        if (result.reason === 'invalid_path') {
          sendBadRequest(res, '工作目录不存在或不是目录');
          return;
        }
        if (result.reason === 'event_write_failed') {
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
          });
          res.end(
            JSON.stringify({
              error: {
                message: '工作目录变更审计写入失败，未修改目录',
                type: 'internal_error',
                code: 'WORKSPACE_EVENT_WRITE_FAILED',
              },
            })
          );
          return;
        }
        const message =
          result.reason === 'turn_in_progress'
            ? '会话正在输出中，结束后才能修改工作目录'
            : '该会话的工作目录由任务隔离区管理，不允许修改';
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message,
              type: 'conflict',
              code:
                result.reason === 'turn_in_progress'
                  ? 'SESSION_STREAMING'
                  : 'WORKSPACE_STRICT',
            },
          })
        );
        return;
      }
      workspace = result.workspace;
    }

    const nextExpectedRevision =
      workspaceChange && expectedMetadataRevision !== undefined
        ? expectedMetadataRevision + 1
        : expectedMetadataRevision;
    // 2026-12-27 Issue #1062：仅 workspace_path 时不再执行空 updateSessionMeta
    //（此前会二次提升 revision、落盘并导致 expectedMetadataRevision 误冲突）。
    if (!workspaceChange || hasNonWorkspaceMeta) {
      try {
        await coreAPI.updateSessionMeta(sessionId, {
          model: data.model as string | undefined,
          workspaceId: data.workspace_id as string | undefined,
          providerId: data.provider_id as string | undefined,
          tasksOverride: data.tasks_override as
            | Record<string, string>
            | undefined,
          pinned: data.pinned as boolean | undefined,
          workMode: data.work_mode as 'plan' | 'do' | undefined,
          autonomy: data.autonomy as 'interactive' | 'demand' | undefined,
          toolProfile: data.tool_profile as string[] | undefined,
          ...(sectionValue !== undefined ? { section: sectionValue } : {}),
          ...(nextExpectedRevision !== undefined
            ? { expectedMetadataRevision: nextExpectedRevision }
            : {}),
          ...(autoResumeMode !== undefined ? { autoResumeMode } : {}),
          approvalMode: tierPreset
            ? tierPreset.approvalMode
            : (data.approval_mode as 'ask' | 'auto-local' | undefined),
          permissionMode: tierPreset
            ? tierPreset.permissionMode
            : rawPermissionMode === null
              ? null
              : (rawPermissionMode as PermissionMode | undefined),
          // 2026-12-19（P0 默认安全）：会话级沙箱权限位随三档 preset 落库（缺省跟随全局配置）
          ...(tierPreset
            ? { sandboxPermissionLevel: tierPreset.permissionLevel }
            : {}),
        });
      } catch (err) {
        // workspace 变更已生效但后续字段写入失败（如冲突）⇒ 仍广播已生效的工作目录变更
        if (workspaceChange) {
          ctx.broadcastEvent('session:meta_updated', {
            id: sessionId,
            workspace_path: workspaceChange.path,
          });
        }
        throw err;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        ...(workspace ? { workspace } : {}),
        ...(tierPreset ? { security_preset: tierPreset } : {}),
      })
    );
    ctx.broadcastEvent('session:meta_updated', { id: sessionId, ...data });
  } catch (err) {
    // 2026-11-11：`autonomy` × `permission_mode` 互斥（许愿式 × 逐次询问档）
    // 是**调用方组合错误**，按 400 回传（带可执行的修复指引），不能伪装成 500。
    if (err instanceof AppError && err.code === AUTONOMY_PERMISSION_CONFLICT) {
      sendBadRequest(res, err.message);
      return;
    }
    if (
      err instanceof Error &&
      (err as { code?: string }).code === 'SESSION_METADATA_CONFLICT'
    ) {
      const conflict = err as Error & {
        expectedRevision?: number;
        currentRevision?: number;
      };
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: {
            code: 'SESSION_METADATA_CONFLICT',
            message: conflict.message,
            expectedRevision: conflict.expectedRevision,
            currentRevision: conflict.currentRevision,
          },
        })
      );
      return;
    }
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
 * 处理触发会话压缩请求
 * POST /v1/sessions/:id/compact
 *
 * 2026-12-04：如实返回压缩结果 —— 只有真正应用（事件 + 投影已提交）才 `success:true`
 * 并广播 `session:compacted`；未达阈值 / 并发冲突 / 提交失败一律 `success:false`。
 */
export async function handleCompactSession(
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
    if (!existing) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Session not found' } }));
      return;
    }
    const { applied, reason } = (await coreAPI.compactSession(sessionId)) as {
      applied: boolean;
      reason?: string;
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: applied, applied, reason }));
    if (applied) {
      ctx.broadcastEvent('session:compacted', { id: sessionId });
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

/**
 * 处理获取会话记忆请求
 * GET /v1/sessions/:id/memory
 */
export async function handleGetSessionMemory(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    // TB-14（2026-09-24）：会话已被外部进程软删除 ⇒ 404（与详情接口同口径，
    // 否则会返回 200 空记忆，掩盖"会话已不存在"）
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      sendNotFound(res, 'Session not found');
      return;
    }
    const { getSessionMemoryManager } =
      await import('@modules/session/bootstrap/SessionSystemBootstrap');
    const mm = getSessionMemoryManager();
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const query = url.searchParams.get('q') || undefined;
    const topK = parseInt(url.searchParams.get('topK') || '5', 10);

    let items;
    if (query) {
      items = await mm.searchMemory(sessionId, query, topK);
    } else {
      const memory = mm.loadMemory(sessionId);
      items = memory.items;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ items, sessionId }));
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
 * M1 事件溯源：处理获取会话事件流请求
 * GET /v1/sessions/:id/events?fromSeq=X&toSeq=Y&types=a,b&limit=N
 *
 * 查询参数：
 *   - fromSeq: 起始 seq（包含），默认 1
 *   - toSeq: 结束 seq（包含），默认 Infinity
 *   - types: 逗号分隔的事件类型白名单
 *   - limit: 最大返回数，默认 1000，上限 10000
 *   - recent: 1/true 时且未传 fromSeq → 尾部优先（最后 limit 条），日志/轨迹面板显示最近事件
 *
 * 响应：
 *   200: { events: LiriEvent[], tailSeq: number, hasMore: boolean }
 *   400: 参数错误
 *   500: 服务器错误
 *
 * 首次访问时若 events.jsonl 不存在但 messages.jsonl 存在，自动触发迁移。
 */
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
