/**
 * Phase 4.5：项目工作树状态端点。
 *
 * GET /v1/projects/:id/worktrees
 * 返回主工作树（Local）与 linked worktree 列表（branch/head/isMain/exists/dirty）。
 */
import type http from 'http';
import { resolve } from 'node:path';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { workspacePathKey } from '@openliri/infra/environment';
import { json, readBody } from './handler-utils';
import { isProjectSandboxInScope } from './projectSandboxScope';

interface SessionRetentionLike {
  id?: string;
  metadata?: Record<string, unknown>;
  archivedAt?: unknown;
}

function normalizeComparePath(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) return '';
  // #2283：使用统一 workspacePathKey（canonical realpath）比较，识别符号链接/junction 别名
  try {
    return workspacePathKey(trimmed);
  } catch {
    return '';
  }
}

export function isSessionArchived(session: SessionRetentionLike): boolean {
  if (
    (typeof session.archivedAt === 'string' && session.archivedAt.length > 0) ||
    session.archivedAt === true
  ) {
    return true;
  }
  const metaArchived = session.metadata?.archivedAt;
  return (
    (typeof metaArchived === 'string' && metaArchived.length > 0) ||
    metaArchived === true
  );
}

export function sessionReferencesWorktreePath(
  session: SessionRetentionLike,
  worktreePath: string
): boolean {
  const raw = session.metadata?.workspacePath;
  if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  const target = normalizeComparePath(worktreePath);
  if (target.length === 0) return false;
  return normalizeComparePath(raw) === target;
}

export function findActiveWorktreeSessionIds(
  sessions: readonly SessionRetentionLike[],
  worktreePath: string
): string[] {
  return sessions
    .filter(
      (session) =>
        !isSessionArchived(session) &&
        sessionReferencesWorktreePath(session, worktreePath) &&
        typeof session.id === 'string' &&
        session.id.length > 0
    )
    .map((session) => session.id!);
}

/**
 * 在项目真实工作树列表中按规范路径匹配请求路径（#1888）。
 * 同 basename 的伪造路径不命中，调用方必须在会话保留检查与副作用前调用。
 */
export function findProjectWorktreeByPath<T extends { path: string }>(
  worktrees: readonly T[],
  requestedPath: string
): T | undefined {
  const trimmed = requestedPath.trim();
  if (!trimmed) return undefined;
  let targetKey: string;
  try {
    targetKey = workspacePathKey(trimmed);
  } catch {
    // @ignore-catch — 非法路径无法匹配任何工作树
    return undefined;
  }
  return worktrees.find((worktree) => {
    try {
      return workspacePathKey(worktree.path) === targetKey;
    } catch {
      // @ignore-catch — 非法工作树路径跳过
      return false;
    }
  });
}

/** POST /v1/projects/:id/worktrees/handoff —— 把 linked worktree 改动回灌主项目 */
export async function handleHandoffProjectWorktree(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: { path?: unknown };
    try {
      body = JSON.parse(raw || '{}') as typeof body;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    if (typeof body.path !== 'string' || body.path.length === 0) {
      json(res, 400, { error: '缺少工作树 path' });
      return;
    }
    const port = await getCoreAPI().getWorkspaceOpsPort();
    const store = await port.getProjectStore();
    const project = store.get(projectId);
    if (!project) {
      json(res, 404, { error: '项目不存在' });
      return;
    }
    const sandboxPath = project.sandboxPath;
    if (typeof sandboxPath !== 'string' || sandboxPath.length === 0) {
      json(res, 400, { error: '项目缺少 sandboxPath' });
      return;
    }
    if (!isProjectSandboxInScope(sandboxPath)) {
      json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
      return;
    }
    const list = await port.projectWorktrees(sandboxPath);
    const matched = findProjectWorktreeByPath(list.worktrees, body.path);
    if (!matched) {
      json(res, 404, {
        error: '工作树不存在或不属于该项目',
        code: 'worktree_not_found',
      });
      return;
    }
    const result = await port.projectWorktreeHandoff(sandboxPath, matched.path);
    if (!result.ok) {
      json(res, 409, {
        error: result.error ?? result.message,
        message: result.message,
        ...(result.diff ? { diff: result.diff } : {}),
      });
      return;
    }
    broadcastEvent?.('project:worktrees_changed', {
      projectId,
      action: 'handoff',
    });
    json(res, 200, result);
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_worktree_handoff',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: '移交工作树失败' },
      });
    }
  }
}

/** POST /v1/projects/:id/worktrees/remove —— 安全清理干净工作树（脏树拒绝） */
export async function handleRemoveProjectWorktree(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: { path?: unknown; snapshot?: unknown };
    try {
      body = JSON.parse(raw || '{}') as typeof body;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    if (typeof body.path !== 'string' || body.path.length === 0) {
      json(res, 400, { error: '缺少工作树 path' });
      return;
    }
    if (body.snapshot !== undefined && typeof body.snapshot !== 'boolean') {
      json(res, 400, { error: 'snapshot 必须是布尔值' });
      return;
    }
    const port = await getCoreAPI().getWorkspaceOpsPort();
    const store = await port.getProjectStore();
    const project = store.get(projectId);
    if (!project) {
      json(res, 404, { error: '项目不存在' });
      return;
    }
    const sandboxPath = project.sandboxPath;
    if (typeof sandboxPath !== 'string' || sandboxPath.length === 0) {
      json(res, 400, { error: '项目缺少 sandboxPath' });
      return;
    }
    if (!isProjectSandboxInScope(sandboxPath)) {
      json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
      return;
    }
    const list = await port.projectWorktrees(sandboxPath);
    const matched = findProjectWorktreeByPath(list.worktrees, body.path);
    if (!matched) {
      json(res, 404, {
        error: '工作树不存在或不属于该项目',
        code: 'worktree_not_found',
      });
      return;
    }
    const worktreePath = matched.path;
    // Issue #132：未归档会话仍引用该工作树 ⇒ 保留（查询失败 fail-closed）
    let blockingSessionIds: string[];
    try {
      const sessions = await getCoreAPI().listSessions();
      blockingSessionIds = findActiveWorktreeSessionIds(sessions, worktreePath);
    } catch (error) {
      await handleError(error, {
        module: 'infra:http',
        action: 'project_worktree_session_check',
        context: { projectId },
      });
      if (!res.headersSent) {
        try {
          await port.projectWorktreeRemove(sandboxPath, worktreePath, {
            blockedReason: 'session_check_failed',
          });
        } catch {
          // @ignore-catch — 审计记录失败不影响阻塞错误响应
        }
        json(res, 409, {
          error: '无法校验会话引用，已保留工作树',
          code: 'session_check_failed',
        });
      }
      return;
    }
    if (blockingSessionIds.length > 0) {
      try {
        await port.projectWorktreeRemove(sandboxPath, worktreePath, {
          blockedReason: 'retained_by_active_session',
        });
      } catch {
        // @ignore-catch — 审计记录失败不影响阻塞错误响应
      }
      json(res, 409, {
        error: '工作树仍被未归档会话引用，已保留',
        code: 'retained_by_active_session',
        sessionIds: blockingSessionIds,
      });
      return;
    }
    const result = await port.projectWorktreeRemove(sandboxPath, worktreePath, {
      snapshot: body.snapshot === true,
    });
    if (!result.ok) {
      json(res, 409, {
        error: result.error ?? result.message,
        message: result.message,
      });
      return;
    }
    broadcastEvent?.('project:worktrees_changed', {
      projectId,
      action: 'remove',
    });
    json(res, 200, result);
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_worktree_remove',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: '清理工作树失败' },
      });
    }
  }
}

/** POST /v1/projects/:id/worktrees/actions —— 执行工作树环境配置中的命名 action */
export async function handleRunProjectWorktreeAction(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string,
  broadcastEvent?: (event: string, data: unknown) => void
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: { path?: unknown; action?: unknown };
    try {
      body = JSON.parse(raw || '{}') as typeof body;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, { error: '请求体不是合法 JSON' });
      return;
    }
    if (typeof body.path !== 'string' || body.path.length === 0) {
      json(res, 400, { error: '缺少工作树 path' });
      return;
    }
    if (
      typeof body.action !== 'string' ||
      !/^[A-Za-z0-9_-]+$/.test(body.action)
    ) {
      json(res, 400, { error: 'action 名称不合法' });
      return;
    }
    const port = await getCoreAPI().getWorkspaceOpsPort();
    const store = await port.getProjectStore();
    const project = store.get(projectId);
    if (!project) {
      json(res, 404, { error: '项目不存在' });
      return;
    }
    const sandboxPath = project.sandboxPath;
    if (typeof sandboxPath !== 'string' || sandboxPath.length === 0) {
      json(res, 400, { error: '项目缺少 sandboxPath' });
      return;
    }
    if (!isProjectSandboxInScope(sandboxPath)) {
      json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
      return;
    }
    const list = await port.projectWorktrees(sandboxPath);
    const matched = findProjectWorktreeByPath(list.worktrees, body.path);
    if (!matched) {
      json(res, 404, {
        error: '工作树不存在或不属于该项目',
        code: 'worktree_not_found',
      });
      return;
    }
    const result = await port.projectWorktreeAction(
      sandboxPath,
      matched.path,
      body.action
    );
    if (result.ok || result.ran) {
      broadcastEvent?.('project:worktrees_changed', {
        projectId,
        action: 'action',
      });
    }
    if (!result.ok) {
      json(res, 409, {
        ...result,
        error: result.reason ?? 'action_failed',
      });
      return;
    }
    json(res, 200, result);
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_worktree_action',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: '执行工作树环境动作失败' },
      });
    }
  }
}

export async function handleListProjectWorktrees(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  projectId: string
): Promise<void> {
  try {
    const port = await getCoreAPI().getWorkspaceOpsPort();
    const store = await port.getProjectStore();
    const project = store.get(projectId);
    if (!project) {
      json(res, 404, { error: '项目不存在' });
      return;
    }
    const sandboxPath = project.sandboxPath;
    if (typeof sandboxPath !== 'string' || sandboxPath.length === 0) {
      json(res, 400, { error: '项目缺少 sandboxPath' });
      return;
    }
    if (!isProjectSandboxInScope(sandboxPath)) {
      json(res, 403, { error: '项目文件夹超出当前身份的工作区根' });
      return;
    }
    const result = await port.projectWorktrees(sandboxPath);
    json(res, 200, { projectId, ...result });
  } catch (error) {
    await handleError(error, {
      module: 'infra:http',
      action: 'project_worktrees',
      context: { projectId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: '获取项目工作树失败' },
      });
    }
  }
}
