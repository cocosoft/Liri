/**
 * 会话核心查询/创建/消息读取 HTTP 处理器（P2 切片 57 / issue #1812 自 session-handlers.ts 抽出）
 */
import { PROJECT_ENTITY_ID_RE } from '@openliri/infra/constants';
import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { dedupeMessagesToolCallBlocks } from '@openliri/infra/utils/chatBlocks';
import { isSyntheticTrailingUserMessage } from '@shared/constants/syntheticMessages';
import { isWorkMode } from '@openliri/infra/utils/contracts/workMode';
import {
  getYieldRegistry,
  replayTimelineUntil,
  type LiteSessionSummary,
} from '@modules/session';
import {
  computeSessionHasUnread,
  filterSessionsBySection,
} from '@modules/session/kernel/SessionOrganization';
import {
  tryParseJson,
  sendBadRequest,
  sendInternalError,
  sendNotFound,
} from './session-handlers-utils';
import {
  buildSessionListEtag,
  isSessionListNotModified,
  paginateSessions,
} from './sessionPagination';
import { truncateMessagesPayloadForTransport } from './sessionMessageBlockTransport';
import { sendJsonPayload } from './jsonResponse';
import { updateWorkspaceSessionLedger } from './session-handlers-utils';
import { LOCAL_REQUEST_BASE_URL, LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { isSafePathSegment } from '@openliri/infra/environment';


/**
 * 阶段一（2026-09-04）：项目会话判定收敛 helper。
 * 事实面收敛到 `metadata.projectId`；moduleType==='project' 或 legacy `workspaceId`
 * （`project-*` 前缀 / `proj_<ms>_<rand>` 实体 id）兜底。
 *
 * 2026-11-03：补上 `proj_*` —— 历史会话与"补 projectId 之前"的自主执行会话常**只有**
 * `workspaceId = proj_*`；此前只认 `project-` 前缀 ⇒ 服务端按 `projectId` /
 * `moduleType=project` 过滤会漏掉它们（前端靠 `workspaceId` 兜底才显示）。
 */
export function legacyProjectModuleType(
  md: Record<string, unknown> | undefined
): string | undefined {
  if (md?.moduleType) return md.moduleType as string;
  const ws = md?.workspaceId;
  if (typeof ws !== 'string') return undefined;
  if (/^project-/.test(ws) || PROJECT_ENTITY_ID_RE.test(ws)) return 'project';
  return undefined;
}

/** 会话关联的 projectId（metadata.projectId 优先，workspaceId `project-*` / `proj_*` 兜底） */
export function effectiveProjectId(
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
    // issue #2178：limit 下界归一为 1，非法/负数不再传入 FTS slice
    const parsedLimit = Number.parseInt(
      url.searchParams.get('limit') ?? '10',
      10
    );
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(50, Math.max(1, parsedLimit))
      : 10;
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
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const lite = url.searchParams.get('lite') === 'true';
    // lite 列表直接走磁盘/内核 metadata 投影，不依赖内存全量会话加载；
    // 仅非 lite（含完整 paginated 页查询）需要 ensureSessionsLoaded 填充内存列表。
    if (!lite) await coreAPI.ensureSessionsLoaded();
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
    // 2026-12-25：按 lastReadAt vs updatedAt 计算未读（无需读事件日志；无已读记录按未读=false）。
    // 仅对最终响应/当前页条目计算，分页路径不预先遍历全部会话。
    const withUnread = (list: unknown): unknown =>
      Array.isArray(list)
        ? (list as Array<Record<string, unknown>>).map((s) => ({
            ...s,
            hasUnread: computeSessionHasUnread(s),
          }))
        : list;

    // P2-4：分页契约（`paginated=1`）——默认不启用，保持数组响应不变。
    // Phase P2：lite + paginated 走网关页查询（作用域/归档/分区/分页收口到数据源层）。
    if (
      lite &&
      url.searchParams.get('paginated') === '1' &&
      typeof (coreAPI as unknown as { listLiteSessionsPage?: unknown })
        .listLiteSessionsPage === 'function'
    ) {
      const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
      const rawOffset = Number.parseInt(
        url.searchParams.get('offset') ?? '',
        10
      );
      const sectionFilter = (url.searchParams.get('section') ?? '').trim();
      const page = await coreAPI.listLiteSessionsPage({
        ...(scope.moduleType ? { moduleType: scope.moduleType } : {}),
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        includeArchived: url.searchParams.get('includeArchived') === 'true',
        ...(sectionFilter ? { section: sectionFilter } : {}),
        limit: Number.isFinite(rawLimit) ? rawLimit : 100,
        offset: Number.isFinite(rawOffset) ? rawOffset : 0,
      });
      const pageBody = JSON.stringify({
        ...page,
        items: withUnread(page.items),
      });
      const pageEtag = buildSessionListEtag(pageBody);
      const pageHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ETag: pageEtag,
        'X-Session-Revision': pageEtag,
        'Cache-Control': 'private, no-cache',
      };
      if (isSessionListNotModified(req.headers['if-none-match'], pageEtag)) {
        res.writeHead(304, pageHeaders);
        res.end();
        return;
      }
      res.writeHead(200, pageHeaders);
      res.end(pageBody);
      return;
    }
    if (
      !lite &&
      url.searchParams.get('paginated') === '1' &&
      typeof (coreAPI as unknown as { listSessionsPage?: unknown })
        .listSessionsPage === 'function'
    ) {
      const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
      const rawOffset = Number.parseInt(
        url.searchParams.get('offset') ?? '',
        10
      );
      const sectionFilter = (url.searchParams.get('section') ?? '').trim();
      const page = await coreAPI.listSessionsPage({
        ...(scope.moduleType ? { moduleType: scope.moduleType } : {}),
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        includeArchived: url.searchParams.get('includeArchived') === 'true',
        ...(sectionFilter ? { section: sectionFilter } : {}),
        limit: Number.isFinite(rawLimit) ? rawLimit : 100,
        offset: Number.isFinite(rawOffset) ? rawOffset : 0,
      });
      const pageBody = JSON.stringify({
        ...page,
        items: withUnread(page.items),
      });
      const pageEtag = buildSessionListEtag(pageBody);
      const pageHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ETag: pageEtag,
        'X-Session-Revision': pageEtag,
        'Cache-Control': 'private, no-cache',
      };
      if (isSessionListNotModified(req.headers['if-none-match'], pageEtag)) {
        res.writeHead(304, pageHeaders);
        res.end();
        return;
      }
      res.writeHead(200, pageHeaders);
      res.end(pageBody);
      return;
    }
    if (url.searchParams.get('paginated') === '1') {
      const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
      const rawOffset = Number.parseInt(
        url.searchParams.get('offset') ?? '',
        10
      );
      // #2856：排序必须在切片之前，保证跨页稳定的最近活跃优先（updatedAt desc, id asc）
      const timestampOf = (value: unknown): number => {
        if (typeof value === 'number')
          return Number.isFinite(value) ? value : 0;
        if (typeof value === 'string') {
          const parsed = Date.parse(value);
          return Number.isFinite(parsed) ? parsed : 0;
        }
        return 0;
      };
      const sortedSessions = [
        ...(sessions as Array<Record<string, unknown>>),
      ].sort((a, b) => {
        const delta =
          timestampOf(b.updatedAt ?? b.createdAt) -
          timestampOf(a.updatedAt ?? a.createdAt);
        if (delta !== 0) return delta;
        return String(a.id ?? '').localeCompare(String(b.id ?? ''));
      });
      const page = paginateSessions(
        sortedSessions,
        Number.isFinite(rawLimit) ? rawLimit : 100,
        Number.isFinite(rawOffset) ? rawOffset : 0
      );
      const pageBody = JSON.stringify({
        ...page,
        items: withUnread(page.items),
      });
      const pageEtag = buildSessionListEtag(pageBody);
      const pageHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ETag: pageEtag,
        'X-Session-Revision': pageEtag,
        'Cache-Control': 'private, no-cache',
      };
      if (isSessionListNotModified(req.headers['if-none-match'], pageEtag)) {
        res.writeHead(304, pageHeaders);
        res.end();
        return;
      }
      res.writeHead(200, pageHeaders);
      res.end(pageBody);
      return;
    }

    if (lite) {
      const body = JSON.stringify(withUnread(sessions));
      const etag = buildSessionListEtag(body);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ETag: etag,
        'X-Session-Revision': etag,
        'Cache-Control': 'private, no-cache',
      };
      if (
        isSessionListNotModified(
          req.headers['if-none-match'],
          etag
        )
      ) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(body);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(withUnread(sessions)));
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
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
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
    // #1985：类型校验（model/workspaceId/workspace_path/moduleType）
    for (const key of [
      'model',
      'workspaceId',
      'workspace_path',
      'moduleType',
    ]) {
      const value = (data as Record<string, unknown>)[key];
      if (value !== undefined && typeof value !== 'string') {
        sendBadRequest(res, `${key} must be a string`);
        return;
      }
    }
    // #1889：projectId 参与 ProjectStore 路径拼接，必须是单个安全路径段
    if (
      projectId !== undefined &&
      (typeof projectId !== 'string' || !isSafePathSegment(projectId))
    ) {
      sendBadRequest(res, 'projectId must be a safe path segment');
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
    // 2026-12-28 Issue #1718：单条 GET 返回 hasUnread 投影，避免客户端 meta 广播 upsert 误清徽标
    res.end(
      JSON.stringify({
        ...session,
        hasUnread: computeSessionHasUnread(
          session as unknown as {
            updatedAt?: unknown;
            lastReadAt?: unknown;
            metadata?: unknown;
          }
        ),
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
export async function lastTurnYielded(sessionId: string): Promise<boolean> {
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
export function dropSyntheticTrailingUserMessages<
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
    // #2883：分页参数严格校验（非法返回 400，避免 NaN 清空历史或绕过分页）
    const parseBoundedInt = (
      raw: string | null,
      name: string,
      opts: { min: number; max?: number }
    ): number | undefined | 'invalid' => {
      if (raw === null || raw === '') return undefined;
      if (!/^\d+$/.test(raw)) return 'invalid';
      const value = Number.parseInt(raw, 10);
      if (!Number.isFinite(value) || value < opts.min) return 'invalid';
      if (opts.max !== undefined && value > opts.max) return opts.max;
      return value;
    };
    const parsedLimit = parseBoundedInt(limitParam, 'limit', {
      min: 1,
      max: 1000,
    });
    const parsedBefore = parseBoundedInt(beforeParam, 'before', {
      min: 0,
    });
    const parsedMaxVisible = parseBoundedInt(maxVisibleParam, 'maxVisible', {
      min: 1,
      max: 1000,
    });
    if (
      parsedLimit === 'invalid' ||
      parsedBefore === 'invalid' ||
      parsedMaxVisible === 'invalid'
    ) {
      sendBadRequest(
        res,
        'limit/maxVisible must be positive integers; before must be a non-negative integer'
      );
      return;
    }
    const result = await coreAPI.getSessionMessages(sessionId, {
      limit: parsedLimit,
      before: parsedBefore,
      ...(cursorParam ? { cursor: cursorParam } : {}),
      maxVisible: parsedMaxVisible,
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

    // #2878：timeline 事件按 fromSeq/limit 分页读全（内核默认 1000、legacy 上限 10000），
    // 避免长会话只派生最前 1000 条事件还宣称完整视图。
    const events: Array<{ seq: number; type: string }> = [];
    let tailSeq = 0;
    let fromSeq = 1;
    let truncated = false;
    for (let page = 0; page < 10000; page += 1) {
      const pageResult = await coreAPI.getSessionEvents(sessionId, {
        fromSeq,
        limit: 10000,
        ...(untilSeq !== undefined ? { toSeq: untilSeq } : {}),
      });
      tailSeq = pageResult.tailSeq;
      const batch = pageResult.events ?? [];
      events.push(...batch);
      if (batch.length === 0) break;
      const lastSeq = batch[batch.length - 1]?.seq;
      if (batch.length < 10000 || typeof lastSeq !== 'number') break;
      if (lastSeq < fromSeq) break;
      fromSeq = lastSeq + 1;
      if (page === 9999) truncated = true;
    }
    const slice = replayTimelineUntil(
      events as unknown as Parameters<typeof replayTimelineUntil>[0],
      untilSeq,
      tailSeq
    );

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        sessionId,
        untilSeq: slice.untilSeq ?? null,
        tailSeq,
        eventCount: slice.eventCount,
        // #2878：明确暴露读取截断事实，截断时不再宣称完整视图
        truncated,
        hasMore: truncated,
        isHistoricalSlice: slice.isHistoricalSlice || truncated,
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
