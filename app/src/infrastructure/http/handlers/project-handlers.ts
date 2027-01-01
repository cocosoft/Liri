/**
 * P0b-1: 项目 CRUD HTTP API (/v1/projects)
 *
 * 选项 A 统一后，前端 worktreeId = 后端 projectId。
 * 本 handler 直接操作 ProjectStore，替代旧的 workspaces 子路由。
 */

import type http from 'http';
import { existsSync, realpathSync, statSync } from 'fs';
import { isAbsolute, resolve } from 'path';
// C1（2026-09-30 D-116，`workspace` 域 P4）：项目存储改经服务层端口
// （原具名/相对导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
// C1（2026-09-30 D-117，`project` 域静态面）：迁移服务改经服务层端口
// （原相对导入**不在此处复写** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import { readBody, json } from './handler-utils';
import { abortProjectPdcaTasks } from './pdcaProjectCleanup';
import { LOCAL_SERVICE_HOST, globalEventBus } from '@openliri/kernel';
// 2026-11-03：按项目的「自主执行」开关（infra 侧配置读写；service 层不得依赖 app/tasks）
import {
  PROJECT_AUTONOMY_CONFIG_KEY,
  isProjectAutonomyEnabled,
  setProjectAutonomyEnabled,
} from '@openliri/infra/config';

const logger = getLogger('project:handlers');

const VALID_PROJECT_STATUSES = [
  'active',
  'paused',
  'completed',
  'archived',
] as const;
const WORK_ITEM_TYPES = [
  'task',
  'bug',
  'feature',
  'refactor',
  'docs',
  'decision',
  'pdca',
] as const;
type WorkItemTemplateType = (typeof WORK_ITEM_TYPES)[number];

/** 解析 JSON 对象请求体；非法 JSON / 非对象 / 数组返回 null（调用方转 400） */
function parseJsonObjectBody(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isValidTemplate(value: unknown): value is WorkItemTemplateType {
  return (
    typeof value === 'string' &&
    (WORK_ITEM_TYPES as readonly string[]).includes(value)
  );
}

/**
 * C1（D-116）：项目存储改经服务层端口取用。
 * ⚠️ 原本地**缓存单例**（`_projectStore` / `_workItemStore`）已移除 ——
 * `ProjectStore` 每次调用**读写文件**、无跨调用内存状态 ⇒ 实例生命周期变化**无行为影响**。
 */
async function getProjectStore() {
  return (await getCoreAPI().getWorkspaceOpsPort()).getProjectStore();
}

/**
 * 进程内惰性对账项目 sessionIds 账本（2027-01-01，DSH Workspace.sessionIds 对齐）。
 *
 * 只在本地身份执行（租户会话列表可能跨 owner，避免把他人会话挂入项目账本）；
 * 新会话的 attach/detach 仍由 `updateWorkspaceSessionLedger` 实时维护。
 */
let ledgerReconcilePromise: Promise<void> | null = null;
async function ensureProjectSessionLedgerReconciled(): Promise<void> {
  const { getRequestPrincipal, isLocalPrincipal } =
    await import('@openliri/kernel/identity/requestScope');
  if (!isLocalPrincipal(getRequestPrincipal())) return;
  if (!ledgerReconcilePromise) {
    ledgerReconcilePromise = (async () => {
      const coreAPI = getCoreAPI();
      await coreAPI.ensureSessionsLoaded();
      const lite = await coreAPI.listLiteSessions();
      const desired = new Map<string, string[]>();
      for (const item of lite) {
        const raw = item.projectId ?? item.workspaceId;
        const projectId = typeof raw === 'string' ? raw.trim() : '';
        if (!projectId) continue;
        const list = desired.get(projectId);
        if (list) list.push(item.id);
        else desired.set(projectId, [item.id]);
      }
      const store = await getProjectStore();
      const result = store.reconcileSessionIds(desired);
      if (result.updatedProjects > 0) {
        logger.info('项目会话账本已对账', result);
      }
    })().catch(async (e) => {
      ledgerReconcilePromise = null;
      await handleError(e, {
        module: 'project:handlers',
        action: 'reconcileSessionLedger',
      });
    });
  }
  await ledgerReconcilePromise;
}

/**
 * 已认证身份的项目目录必须落在该身份的工作区根内；本地身份不限制。
 * 返回越界时的 scoped 根（用于 403 文案），未越界/本地身份返回 null。
 */
async function scopedRootForSandboxPath(
  target: string
): Promise<string | null> {
  const { getRequestPrincipal, isLocalPrincipal } =
    await import('@openliri/kernel/identity/requestScope');
  const principal = getRequestPrincipal();
  if (isLocalPrincipal(principal)) return null;
  const { resolveScopedWorkspaceRoot, isPathWithin } =
    await import('@openliri/infra/environment');
  const root = resolveScopedWorkspaceRoot(principal);
  return isPathWithin(root, target) ? null : root;
}

// ─── GET /v1/projects — 列出所有项目 ───
export async function handleListProjects(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:listProjects');
  try {
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    // 列表契约（2026-12-05）：不带 `workspaceId` ⇒ 全部可访问项目（项目首页目录，
    // 含历史 `workspaceId=session_*` 的会话内项目）；带 `workspaceId` ⇒ 仅该 workspace（旧链路）。
    const workspaceId = url.searchParams.get('workspaceId') || undefined;
    await ensureProjectSessionLedgerReconciled();
    const store = await getProjectStore();
    // 2026-11-03：附带按项目的「自主执行」开关（前端右键菜单据此显示暂停/恢复）
    // 端口 `list()` 的返回是 `unknown`（跨层最小投影）⇒ 这里只声明用到的 `id`
    const rows = store.list(workspaceId) as Array<{ id: string }>;
    const projects = rows.map((p) => ({
      ...p,
      autonomyEnabled: isProjectAutonomyEnabled(p.id),
    }));
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, projects);
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'listProjects',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '获取项目列表失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

// ─── POST /v1/projects — 创建项目 ───
export async function handleCreateProject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:createProject');
  try {
    const body = await readBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    const { name, description, workspaceId, tags, sandboxPath, template } =
      data;

    if (typeof name !== 'string' || !name.trim()) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '缺少 name' });
      return;
    }
    if (description !== undefined && typeof description !== 'string') {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'description 必须是字符串' });
      return;
    }
    if (workspaceId !== undefined && typeof workspaceId !== 'string') {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'workspaceId 必须是字符串' });
      return;
    }
    if (template !== undefined && !isValidTemplate(template)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'template 必须是合法工作项类型' });
      return;
    }

    // D-7 修复：tags 类型校验（原实现透传——字符串 tags 会存入 project.tags，
    // 前端 tags.map() 崩溃。update 已有校验，create 补齐）
    if (tags !== undefined && !isStringArray(tags)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'tags 必须是字符串数组' });
      return;
    }

    // P0（2026-11-03，cwd 方案 §六.3）：sandboxPath **写入期校验**（API 边界 400，
    // 与 ProjectStore.create 的 fail-fast 同口径）——无效路径一旦落盘成元数据，
    // 工具链要到 spawn 期才以「cmd.exe 缺失」的误导性错误炸开。
    if (sandboxPath !== undefined) {
      if (typeof sandboxPath !== 'string' || !isAbsolute(sandboxPath)) {
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 400, { error: 'sandboxPath 必须是绝对路径' });
        return;
      }
      if (existsSync(sandboxPath) && !statSync(sandboxPath).isDirectory()) {
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 400, {
          error: `sandboxPath 已存在但不是目录: ${sandboxPath}`,
        });
        return;
      }
      // 2026-12-30（issue #2326）：多租户边界在**创建期**即校验，
      // 不能等后续文件接口按项目元数据直接读写。
      const outsideRoot = await scopedRootForSandboxPath(resolve(sandboxPath));
      if (outsideRoot) {
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 403, {
          error: `sandboxPath 必须位于当前身份的工作区根内: ${outsideRoot}`,
        });
        return;
      }
    }

    const store = await getProjectStore();
    const project = store.create({
      workspaceId: workspaceId || 'default',
      name,
      description: description || '',
      tags,
      sandboxPath: sandboxPath as string | undefined,
      template: template as WorkItemTemplateType | undefined,
    });

    logger.info('项目已创建', { projectId: project.id, name });
    broadcastEvent?.('project:changed', {
      action: 'created',
      projectId: project.id,
    });
    span?.setAttribute('projectId', project.id);
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 201, project);
  } catch (e) {
    logger.error('创建项目失败', { error: String(e) });
    await handleError(e, {
      module: 'project:handlers',
      action: 'createProject',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '创建项目失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

// ─── GET /v1/projects/:projectId — 获取项目详情 ───
export async function handleGetProject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:getProject');
  span?.setAttribute('projectId', projectId);
  try {
    const store = await getProjectStore();
    const project = store.get(projectId);
    if (!project) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目不存在' });
      return;
    }
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, project);
  } catch (e) {
    await handleError(e, { module: 'project:handlers', action: 'getProject' });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '获取项目失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

// ─── PUT /v1/projects/:projectId/autonomy — 按项目暂停/恢复自主执行 ───
//
// 口径（2026-11-05 起）：缺省 = **关**（只有显式 `enabled: true` 才允许自主执行）；
// - 运行期生效：写完后进程内广播 `config:changed`，由 `alwaysOnEntry` 立即
//   `runtime.stop()` / `runtime.start()`（不重启应用、不重建会话）；
// - 项目必须存在（否则 404）—— 避免给不存在的 id 写脏配置。
export async function handleSetProjectAutonomy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    const body = await readBody(req);
    const raw = parseJsonObjectBody(body || '{}');
    if (!raw) {
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    const enabled = raw.enabled;
    if (typeof enabled !== 'boolean') {
      json(res, 400, { error: 'enabled 必须是布尔值' });
      return;
    }
    const store = await getProjectStore();
    if (!store.get(projectId)) {
      json(res, 404, { error: '项目不存在' });
      return;
    }
    const map = setProjectAutonomyEnabled(projectId, enabled);
    globalEventBus.publish('config:changed', {
      key: PROJECT_AUTONOMY_CONFIG_KEY,
      value: map,
    });
    logger.info('项目自主执行开关已更新', {
      projectId,
      enabled,
    });
    json(res, 200, {
      success: true,
      projectId,
      enabled: isProjectAutonomyEnabled(projectId),
    });
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'setProjectAutonomy',
    });
    json(res, 500, { error: '更新自主执行开关失败' });
  }
}

/** Phase 0.5：请求携带 expectedUpdatedAt 且与当前不同 ⇒ 乐观并发冲突 */
export function hasProjectUpdatedAtConflict(
  currentUpdatedAt: string | undefined,
  expectedUpdatedAt: unknown
): boolean {
  return (
    typeof expectedUpdatedAt === 'string' &&
    expectedUpdatedAt.length > 0 &&
    typeof currentUpdatedAt === 'string' &&
    currentUpdatedAt !== expectedUpdatedAt
  );
}

/**
 * GET /v1/projects/health — #2835 项目目录健康诊断（重复 sandboxPath / 失效目录）。
 */
export async function handleProjectHealth(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const store = await getProjectStore();
    json(res, 200, store.diagnoseProjectDirectories());
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'projectHealth',
    });
    json(res, 500, { error: '项目健康诊断失败' });
  }
}

/**
 * POST /v1/projects/health/cleanup — #2835 清理重复/失效项目注册：
 * 重复组合并 sessionIds 到保留项并删除重复注册；失效目录项目移除注册；
 * 关联会话迁移/解绑而非删除，用户 sandbox 目录与文件保持不动。
 */
export async function handleCleanupProjectHealth(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  try {
    const raw = parseJsonObjectBody(await readBody(req));
    const removeMissing =
      raw?.removeMissing === undefined ? true : raw.removeMissing === true;
    const store = await getProjectStore();
    const result = store.cleanupProjectDirectories({ removeMissing });
    const loserToWinner = new Map<string, string>(
      result.merged.map((m) => [m.loserId, m.winnerId])
    );
    const coreAPI = getCoreAPI();
    try {
      const sessions = await coreAPI.listSessions({ includeTemporary: true });
      for (const session of sessions) {
        const meta = (session.metadata ?? {}) as Record<string, unknown>;
        const pid =
          typeof meta.projectId === 'string' ? meta.projectId : undefined;
        const wid =
          typeof meta.workspaceId === 'string' ? meta.workspaceId : undefined;
        const winner =
          (pid && loserToWinner.get(pid)) ||
          (wid && loserToWinner.get(wid));
        if (winner) {
          try {
            await coreAPI.updateSessionMeta(session.id, {
              projectId: winner,
              workspaceId: winner,
            });
            broadcastEvent?.('session:meta_updated', { id: session.id });
          } catch (err) {
            logger.warn('project:health_migrate_session_failed', {
              projectId: winner,
              sessionId: session.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          continue;
        }
        const deletedMissing =
          (pid && result.deletedMissingIds.includes(pid)) ||
          (wid && result.deletedMissingIds.includes(wid));
        if (deletedMissing) {
          try {
            await coreAPI.updateSessionMeta(session.id, {
              projectId: null,
              workspaceId: null,
              moduleType: 'chat',
            });
            broadcastEvent?.('session:meta_updated', { id: session.id });
          } catch (err) {
            logger.warn('project:health_detach_session_failed', {
              sessionId: session.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    } catch (err) {
      logger.warn('project:health_sessions_reconcile_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    for (const id of result.deletedIds) {
      globalEventBus.publish('project:deleted', { projectId: id });
      broadcastEvent?.('project:changed', { action: 'deleted', projectId: id });
    }
    if (result.merged.length > 0) {
      broadcastEvent?.('project:changed', {
        action: 'merged',
        winnerIds: [...new Set(result.merged.map((m) => m.winnerId))],
      });
    }
    json(res, 200, {
      success: true,
      merged: result.merged,
      deletedMissingIds: result.deletedMissingIds,
      deletedIds: result.deletedIds,
    });
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'cleanupProjectHealth',
    });
    json(res, 500, { error: '清理项目目录失败' });
  }
}

// ─── 批量排序 POST /v1/projects/reorder ───
/** #2832：批量持久化项目手动排序（一次请求、单次 project:changed 广播）。 */
export async function handleReorderProjects(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  try {
    const raw = parseJsonObjectBody(await readBody(req));
    if (!raw || !Array.isArray(raw.items)) {
      json(res, 400, { error: 'items 必须是数组' });
      return;
    }
    const entries: Array<{
      id: string;
      sortOrder: number;
      expectedUpdatedAt?: string;
    }> = [];
    for (const item of raw.items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        json(res, 400, { error: 'items 元素必须是对象' });
        return;
      }
      const row = item as Record<string, unknown>;
      if (typeof row.id !== 'string' || !row.id) {
        json(res, 400, { error: 'items[].id 必须是非空字符串' });
        return;
      }
      if (
        typeof row.sortOrder !== 'number' ||
        !Number.isFinite(row.sortOrder)
      ) {
        json(res, 400, { error: 'items[].sortOrder 必须是有限数字' });
        return;
      }
      if (
        row.expectedUpdatedAt !== undefined &&
        typeof row.expectedUpdatedAt !== 'string'
      ) {
        json(res, 400, { error: 'items[].expectedUpdatedAt 必须是字符串' });
        return;
      }
      entries.push({
        id: row.id,
        sortOrder: row.sortOrder,
        ...(typeof row.expectedUpdatedAt === 'string'
          ? { expectedUpdatedAt: row.expectedUpdatedAt }
          : {}),
      });
    }
    const store = await getProjectStore();
    const result = store.reorderProjects(entries);
    if (result.conflicts.length > 0) {
      json(res, 409, {
        error: '项目已被其他窗口修改，请刷新后重试',
        code: 'updated_at_conflict',
        conflicts: result.conflicts,
      });
      return;
    }
    if (result.updated.length > 0) {
      broadcastEvent?.('project:changed', {
        action: 'reordered',
        projectIds: result.updated.map((p) => p.id),
      });
    }
    json(res, 200, {
      success: true,
      projects: result.updated,
      missing: result.missing,
    });
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'reorderProjects',
    });
    json(res, 500, { error: '批量排序失败' });
  }
}

// ─── PATCH /v1/projects/:projectId — 更新项目 ───
export async function handleUpdateProject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:updateProject');
  span?.setAttribute('projectId', projectId);
  try {
    const body = await readBody(req);
    const raw = parseJsonObjectBody(body);
    if (!raw) {
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    // BUG-4 修复：字段白名单——原实现直接透传请求体，`{...project, ...updates}`
    // 可注入 id/workspaceId/sandboxPath/workItemIds/pdcaIds/createdAt 等（改写到新目录、
    // 幽灵项目、篡改归属）。仅允许可编辑字段，且 tags 必须是字符串数组。
    const updates: Record<string, unknown> = {};
    for (const key of [
      'name',
      'description',
      'status',
      'tags',
      'template',
      'pinned',
      'sortOrder',
    ] as const) {
      if (raw[key] !== undefined) updates[key] = raw[key];
    }
    if (
      updates.name !== undefined &&
      (typeof updates.name !== 'string' || !updates.name.trim())
    ) {
      json(res, 400, { error: 'name 必须是非空字符串' });
      return;
    }
    if (
      updates.description !== undefined &&
      typeof updates.description !== 'string'
    ) {
      json(res, 400, { error: 'description 必须是字符串' });
      return;
    }
    if (
      updates.status !== undefined &&
      (typeof updates.status !== 'string' ||
        !(VALID_PROJECT_STATUSES as readonly string[]).includes(updates.status))
    ) {
      json(res, 400, {
        error: `status 必须是 ${VALID_PROJECT_STATUSES.join('/')}`,
      });
      return;
    }
    if (updates.tags !== undefined && !isStringArray(updates.tags)) {
      json(res, 400, { error: 'tags 必须是字符串数组' });
      return;
    }
    if (
      updates.template !== undefined &&
      (typeof updates.template !== 'string' ||
        !(WORK_ITEM_TYPES as readonly string[]).includes(updates.template))
    ) {
      json(res, 400, { error: 'template 必须是合法工作项类型' });
      return;
    }
    if (updates.pinned !== undefined && typeof updates.pinned !== 'boolean') {
      json(res, 400, { error: 'pinned 必须是布尔值' });
      return;
    }
    if (
      updates.sortOrder !== undefined &&
      (typeof updates.sortOrder !== 'number' ||
        !Number.isFinite(updates.sortOrder))
    ) {
      json(res, 400, { error: 'sortOrder 必须是有限数字' });
      return;
    }
    const store = await getProjectStore();
    if (raw.expectedUpdatedAt !== undefined) {
      const current = store.get(projectId);
      if (
        current &&
        hasProjectUpdatedAtConflict(current.updatedAt, raw.expectedUpdatedAt)
      ) {
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 409, {
          error: '项目已被其他窗口修改，请刷新后重试',
          code: 'updated_at_conflict',
          currentUpdatedAt: current.updatedAt,
        });
        return;
      }
    }
    if (updates.status === 'completed' || updates.status === 'archived') {
      // #2828：基于 daemon 权威流态拦截仍有后台/远端运行会话的项目归档/完成
      const activeSessionIds = await findActiveProjectSessionIds(projectId);
      if (activeSessionIds.length > 0) {
        span?.setStatus({ code: SpanStatusCode.OK });
        json(res, 409, {
          error: '项目存在运行中的会话，请先停止后再操作',
          code: 'project_sessions_active',
          activeSessionIds,
        });
        return;
      }
    }
    const project = store.update(
      projectId,
      updates as Parameters<typeof store.update>[1]
    );
    if (!project) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目不存在' });
      return;
    }
    // P2-5：项目完成/归档 ⇒ 自动终止进行中编排（保留 checkpoint / workitem 审计）
    if (updates.status === 'completed' || updates.status === 'archived') {
      try {
        const aborted = await abortProjectPdcaTasks(
          projectId,
          updates.status === 'archived'
            ? 'project_archived'
            : 'project_completed'
        );
        logger.info('project:pdca_aborted_on_complete', {
          projectId,
          aborted,
        });
      } catch (e) {
        logger.warn('project:pdca_cleanup_failed', {
          projectId,
          error: String(e),
        });
      }
    }
    broadcastEvent?.('project:changed', {
      action: 'updated',
      projectId,
    });
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, project);
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'updateProject',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '更新项目失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

// ─── POST /v1/projects/:projectId/relocate — 重新定位项目目录 ───
//
// 口径：`dev_docs/20261103/工具cwd无效根因与修复方案-20261103.md §九`
// - **只改指向**：不复制 / 不移动 / 不删除任何文件；
// - 目标必须**已存在且是目录**（不自动建目录，避免"指针修好、产物不在"的假修复）；
// - 与会话联动：把 `metadata.workspacePath === 旧路径` 的同项目会话改到新路径；
// - 刻意**不**放宽 PATCH 的字段白名单（那里排除 sandboxPath 是 BUG-4 防注入）。

/** 路径等价比较（Windows 大小写不敏感；issue #2327 跟随符号链接） */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    let resolved = resolve(p);
    try {
      resolved = realpathSync(resolved);
    } catch {
      // 不存在路径保留词法路径
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/** 会话跟随所需的最小 API 面（便于单测注入替身；生产用 `getCoreAPI()`） */
export interface RelocateSessionApi {
  listSessions: () => Promise<
    Array<{ id: string; metadata?: Record<string, unknown> }>
  >;
  updateSessionMeta: (
    sessionId: string,
    meta: { workspacePath?: string }
  ) => Promise<void>;
}

/**
 * 会话跟随：把该项目的、工作区仍指向**旧路径**的会话改写到新路径。
 *
 * 注意：`updateSessionMeta` 内部对**持久化失败**是 `handleError` 后吞掉（不抛），
 * 因此 `failed` 只统计"调用本身抛错"的硬失败；落盘错误以会话层日志为准。
 */
export async function followSessionsToRelocatedPath(
  projectId: string,
  from: string,
  to: string,
  api: RelocateSessionApi = getCoreAPI() as unknown as RelocateSessionApi
): Promise<{
  updated: number;
  failed: number;
  warnings: string[];
  updatedSessionIds: string[];
}> {
  const sessions = await api.listSessions();
  const targets = sessions.filter((s) => {
    const metadata = s.metadata as Record<string, unknown> | undefined;
    const workspacePath = metadata?.workspacePath;
    return (
      metadata?.projectId === projectId &&
      typeof workspacePath === 'string' &&
      isAbsolute(workspacePath) &&
      samePath(workspacePath, from)
    );
  });

  let updated = 0;
  const warnings: string[] = [];
  const updatedSessionIds: string[] = [];
  for (const session of targets) {
    try {
      await api.updateSessionMeta(session.id, { workspacePath: to });
      updated += 1;
      updatedSessionIds.push(session.id);
    } catch (e) {
      warnings.push(`${session.id}: ${String(e)}`);
    }
  }
  return { updated, failed: warnings.length, warnings, updatedSessionIds };
}

export async function handleRelocateProject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:relocateProject');
  span?.setAttribute('projectId', projectId);
  try {
    const body = await readBody(req);
    const raw = parseJsonObjectBody(body || '{}');
    if (!raw) {
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    const requested = raw.sandboxPath;

    // ── 1. 入参校验（写盘前，任一不过即 400）──
    if (typeof requested !== 'string' || !requested.trim()) {
      json(res, 400, { error: 'sandboxPath 不能为空' });
      return;
    }
    const next = resolve(requested.trim());
    if (!isAbsolute(requested.trim())) {
      json(res, 400, { error: 'sandboxPath 必须是绝对路径' });
      return;
    }

    const store = await getProjectStore();
    const existing = store.get(projectId);
    if (!existing) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目不存在' });
      return;
    }

    // ── 2. 多租户边界：目标必须落在该身份的工作区根内（本地身份不限制）──
    const outsideRoot = await scopedRootForSandboxPath(next);
    if (outsideRoot) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 403, {
        error: `目标目录必须位于当前身份的工作区根内: ${outsideRoot}`,
      });
      return;
    }

    // ── 3. 旧路径是否仍可用（供界面区分"修复位置"与"更换位置"）──
    const previousPath = existing.sandboxPath ?? '';
    const oldPathValid =
      previousPath !== '' &&
      existsSync(previousPath) &&
      statSync(previousPath).isDirectory();

    // ── 4. 改指向（store 内部再校验一次：存在 / 是目录 / 幂等）──
    let result;
    try {
      result = store.relocate(projectId, next);
    } catch (e) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (!result) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 404, { error: '项目不存在' });
      return;
    }

    if (result.noop) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 200, {
        success: true,
        noop: true,
        sandboxPath: result.sandboxPath,
        previousPath: result.previousPath,
        oldPathValid,
        sessionsUpdated: 0,
        sessionsFailed: 0,
        warnings: [],
      });
      return;
    }

    // ── 5. 会话跟随（部分失败不回滚元数据，见 §9.6）──
    // 旧路径为空（项目此前没有 sandboxPath）时**没有可跟随的会话**：
    // 空串经 `resolve('')` 会等于 cwd，若不跳过可能误改到恰好指向 cwd 的会话。
    const follow =
      result.previousPath === ''
        ? {
            updated: 0,
            failed: 0,
            warnings: [] as string[],
            updatedSessionIds: [] as string[],
          }
        : await followSessionsToRelocatedPath(
            projectId,
            result.previousPath,
            result.sandboxPath
          );

    // 2026-12-27 Issue #851：会话 workspacePath 已改写，逐条广播 meta 更新，
    // 让当前会话工作目录 chip 与其他窗口的会话列表同步。
    for (const sessionId of follow.updatedSessionIds) {
      broadcastEvent?.('session:meta_updated', { id: sessionId });
    }

    logger.info('project_relocated', {
      projectId,
      from: result.previousPath,
      to: result.sandboxPath,
      oldPathValid,
      sessionsUpdated: follow.updated,
      sessionsFailed: follow.failed,
    });

    broadcastEvent?.('project:changed', {
      action: 'relocated',
      projectId,
    });
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, {
      success: true,
      noop: false,
      sandboxPath: result.sandboxPath,
      previousPath: result.previousPath,
      oldPathValid,
      sessionsUpdated: follow.updated,
      sessionsFailed: follow.failed,
      warnings: follow.warnings,
    });
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'relocateProject',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '重新定位失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** #2828：查询项目下权威活跃流会话（daemon 运行态，覆盖后台/其它窗口会话） */
async function findActiveProjectSessionIds(
  projectId: string
): Promise<string[]> {
  const coreAPI = getCoreAPI();
  const sessions = await coreAPI.listSessions({ includeTemporary: true });
  return sessions
    .filter((session) => {
      const meta = session.metadata as Record<string, unknown> | undefined;
      return meta?.projectId === projectId || meta?.workspaceId === projectId;
    })
    .filter(
      (session) =>
        coreAPI.chatManager?.isSessionStreaming?.(session.id) === true
    )
    .map((session) => session.id);
}

// ─── DELETE /v1/projects/:projectId — 删除项目 ───
export async function handleDeleteProject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:deleteProject');
  span?.setAttribute('projectId', projectId);
  try {
    const store = await getProjectStore();
    // #2828：删除前同样校验权威活跃会话，覆盖后台/其它标签页任务
    const activeSessionIds = await findActiveProjectSessionIds(projectId);
    if (activeSessionIds.length > 0) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 409, {
        error: '项目存在运行中的会话，请先停止后再删除',
        code: 'project_sessions_active',
        activeSessionIds,
      });
      return;
    }
    const deleted = store.delete(projectId);
    // 2026-11-03：删项目必须通知进程内订阅者（`alwaysOnEntry` 据此注销该项目的自主执行运行时）。
    // 此前只删实体 ⇒ 运行时继续每 5 分钟 tick 一个已删项目（工作项/报告仍产出）。
    if (deleted) {
      // #2836：项目删除保留会话但清空其 projectId/workspaceId 并转回普通会话，
      // 避免保留的会话指向已删项目而在 UI 中不可见。
      try {
        const coreAPI = getCoreAPI();
        const sessions = await coreAPI.listSessions({
          includeTemporary: true,
        });
        const affected = sessions.filter((session) => {
          const meta = session.metadata as Record<string, unknown> | undefined;
          return (
            meta?.projectId === projectId || meta?.workspaceId === projectId
          );
        });
        for (const session of affected) {
          try {
            await coreAPI.updateSessionMeta(session.id, {
              projectId: null,
              workspaceId: null,
              moduleType: 'chat',
            });
            broadcastEvent?.('session:meta_updated', { id: session.id });
          } catch (err) {
            logger.warn('project:session_detach_failed', {
              projectId,
              sessionId: session.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (affected.length > 0) {
          logger.info('project:sessions_detached_on_delete', {
            projectId,
            count: affected.length,
            sessionIds: affected.map((s) => s.id),
          });
        }
      } catch (err) {
        logger.warn('project:sessions_detach_on_delete_failed', {
          projectId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      globalEventBus.publish('project:deleted', { projectId });
      // P2-5：中止在飞编排；checkpoint/workitem 保留为审计记录（不物理删除）
      try {
        const aborted = await abortProjectPdcaTasks(
          projectId,
          'project_deleted'
        );
        logger.info('project:pdca_aborted_on_delete', { projectId, aborted });
      } catch (e) {
        logger.warn('project:pdca_cleanup_failed', {
          projectId,
          error: String(e),
        });
      }
    }
    if (deleted) {
      broadcastEvent?.('project:changed', { action: 'deleted', projectId });
    }
    span?.setStatus({ code: SpanStatusCode.OK });
    json(
      res,
      deleted ? 200 : 404,
      deleted ? { ok: true } : { error: '项目不存在' }
    );
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'deleteProject',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '删除项目失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

// ─── P0b-4: POST /v1/projects/migrate — 批量迁移 worktree + 旧文件 ───
export async function handleMigrateProjects(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:migrate');
  try {
    const body = await readBody(req);
    const data = parseJsonObjectBody(body);
    if (!data) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: '请求体不是合法的 JSON 对象' });
      return;
    }
    const worktrees = data.worktrees;
    if (worktrees !== undefined && !Array.isArray(worktrees)) {
      span?.setStatus({ code: SpanStatusCode.OK });
      json(res, 400, { error: 'worktrees 必须是数组' });
      return;
    }

    // 1. 文件级迁移（旧路径 → 新路径，幂等）
    const fileResult = await (
      await getCoreAPI().getProjectOpsPort()
    ).migrateLegacyFiles();

    // 2. worktree → Project 实体
    let wtResult = { created: 0, skipped: 0 };
    if (Array.isArray(worktrees) && worktrees.length > 0) {
      wtResult = await (
        await getCoreAPI().getProjectOpsPort()
      ).migrateWorktrees(worktrees);
    }

    // 3. Phase 0.F：旧工作区（workspaces.json + data/workspaces/.workspace.json）
    const legacyWorkspaces = await (
      await getCoreAPI().getProjectOpsPort()
    ).migrateLegacyWorkspaces();

    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, {
      files: fileResult,
      worktrees: wtResult,
      legacyWorkspaces,
    });
  } catch (e) {
    logger.error('迁移失败', { error: String(e) });
    await handleError(e, { module: 'project:handlers', action: 'migrate' });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '迁移失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}

/** P0b-4a: 仅执行文件迁移（启动时调用，无请求体） */
export async function handleMigrateFiles(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('project:handlers:migrateFiles');
  try {
    const result = await (
      await getCoreAPI().getProjectOpsPort()
    ).migrateLegacyFiles();
    span?.setStatus({ code: SpanStatusCode.OK });
    json(res, 200, result);
  } catch (e) {
    await handleError(e, {
      module: 'project:handlers',
      action: 'migrateFiles',
    });
    span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
    json(res, 500, { error: '文件迁移失败' });
  } finally {
    otel.endSpanSafe(span);
  }
}
