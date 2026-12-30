// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * workspacePath — 会话工作区路径解析（issue #19 · Cut H，2026-10-29）
 *
 * 迁出来源：`ChatManager.getSessionWorkspacePath`（原 19 行）。
 *
 * LRO-06 / D4 后半（2026-10-26 真机实测）：项目会话的 metadata 只有 `projectId`、
 * 没有 `workspacePath` ⇒ 此前工具 cwd 回落**代码仓根**。现由 `projectId` 解析
 * `project.json#sandboxPath`（用户项目目录），并**回写** `metadata.workspacePath`，
 * 使客户端 `currentSession.workspacePath` 与服务端同一口径。
 *
 * 行为不变：`projectId` 派生值才回写（已有绝对 `workspacePath` 时不覆盖）；
 * store 缓存仍由宿主持有（实例级），以引用传入。
 *
 * 产品决策（2026-12-05）：**保留"钉住"语义**。项目目录变更后，既有会话的批量迁移
 * 只走 `POST /v1/projects/:id/relocate`（内部 `followSessionsToRelocatedPath`：
 * 仅改写 `metadata.workspacePath === 旧路径` 的会话）。不按"路径缺失"自动猜测迁移，
 * 避免覆盖用户显式设置的工作区。
 */

import type { ChatSession } from '@modules/session/types/session';
// P0-2（2026-11-04）：根列表合并口径下沉 infra（AlwaysOn 入口同用，不再经 chat 转发）
import { mergeWorkspaceRoots } from '@openliri/infra/utils/toolContract/workspaceRoots';
import {
  isPathWithin,
  resolveBareSessionWorkspace,
  resolveScopedWorkspaceRoot,
} from '@openliri/infra/environment';
import {
  getRequestPrincipal,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope';
import { resolveSessionWorkspacePath } from '../services/toolCwdScope';
import {
  resolveSessionWorkspaceInfo,
  type ResolvedSessionWorkspaceInfo,
} from '../services/sessionWorkspaceInfo';
import {
  getProjectSandboxPath,
  type ProjectStoreLike,
} from './projectSandboxPath';

export interface WorkspacePathHost {
  /** 会话缓存读取（宿主 `_chatSessions.get`） */
  getSession: (sessionId: string) => ChatSession | undefined;
  /** `ProjectStore` 实例缓存（延迟 `require`；实例级生命周期归宿主） */
  projectSandboxStoreRef: { current?: ProjectStoreLike };
}

export function getSessionWorkspacePath(
  host: WorkspacePathHost,
  sessionId?: string
): string | undefined {
  if (!sessionId) return undefined;
  const session = host.getSession(sessionId);
  const metadata = session?.metadata as Record<string, unknown> | undefined;
  const resolved = resolveSessionWorkspacePath({
    metadata,
    getProjectSandboxPath: (projectId) =>
      getProjectSandboxPath(
        { cacheRef: host.projectSandboxStoreRef },
        projectId
      ),
  });
  // #2354：已认证身份下会话工作区必须位于租户 scoped 根内，越界视为无效
  if (resolved) {
    const principal = getRequestPrincipal();
    if (
      !isLocalPrincipal() &&
      !isPathWithin(resolveScopedWorkspaceRoot(), resolved)
    ) {
      return undefined;
    }
  }
  // 由 projectId 派生（而非客户端显式传入）时回写元数据：本进程内后续读取与
  // 会话落盘/列表接口都拿到同一值；已有绝对 workspacePath 时不覆盖。
  if (resolved && metadata && !metadata.workspacePath) {
    metadata.workspacePath = resolved;
  }
  return resolved;
}

/**
 * 装配期注册的宿主（`facadeWiring` 单点注册，2026-11-10）。
 *
 * 供**非构造期装配面**（系统提示词组装经 `ChatPromptAssemblyDeps` 的缺省注入）复用同一
 * 解析实现 —— 既不新增第四份内联闭包（CS01），也不让 `ChatManager` 继续增行（R04-001）。
 */
let registeredHost: WorkspacePathHost | undefined;

export function registerWorkspacePathHost(host: WorkspacePathHost): void {
  registeredHost = host;
}

/**
 * 裸会话（无显式工作区、无 projectId）的相对路径基准（2026-11-10）。
 *
 * 与 `resolveToolCwd` 的"无会话工作区"分支**同口径**，但**只算路径、不建目录** ——
 * 提示词组装不应有文件系统副作用。
 *
 * 2026-12-13：判定下沉 `@openliri/infra/environment#resolveBareSessionWorkspace`
 * （HTTP/CoreAPI 直调入口复用同一值，避免两条入口写到两个地方）。
 */

/** 已注册宿主上的会话工作区；未注册 / 会话未加载 ⇒ `undefined`（调用方据此不注入） */
export function resolveRegisteredSessionWorkspace(
  sessionId?: string
): string | undefined {
  if (!registeredHost || !sessionId) return undefined;
  // 会话未加载 ⇒ 不猜（磁盘上可能有显式工作区，等加载后再给）
  if (!registeredHost.getSession(sessionId)) return undefined;
  return (
    getSessionWorkspacePath(registeredHost, sessionId) ??
    resolveBareSessionWorkspace(sessionId)
  );
}

/** 冷会话（未载入内存）解析项目 sandboxPath 时的 store 缓存（实例级） */
const coldProjectSandboxStoreRef: { current?: ProjectStoreLike } = {};

/**
 * 2026-12-05：会话工作目录**生效快照**（来源 + 生效 cwd + 可用性）。
 *
 * 与工具面共用同一解析口径（`resolveSessionWorkspaceInfo` 内部复用
 * `resolveSessionWorkspacePath`）；**不**回写 metadata（来源判定不能被回写污染）。
 * 项目 sandboxPath 走已注册宿主的 store 缓存（冷会话用模块级缓存兜底）。
 */
export function resolveSessionWorkspaceInfoFromMetadata(input: {
  sessionId: string;
  metadata: Record<string, unknown> | undefined;
}): ResolvedSessionWorkspaceInfo {
  const cacheRef =
    registeredHost?.projectSandboxStoreRef ?? coldProjectSandboxStoreRef;
  return resolveSessionWorkspaceInfo({
    sessionId: input.sessionId,
    metadata: input.metadata,
    getProjectSandboxPath: (projectId) =>
      getProjectSandboxPath({ cacheRef }, projectId),
    principal: getRequestPrincipal(),
  });
}

/** 已注册宿主 + 会话已载入时的生效快照；未注册 / 未载入 ⇒ `undefined` */
export function resolveRegisteredSessionWorkspaceInfo(
  sessionId?: string
): ResolvedSessionWorkspaceInfo | undefined {
  if (!registeredHost || !sessionId) return undefined;
  const session = registeredHost.getSession(sessionId);
  if (!session) return undefined;
  return resolveSessionWorkspaceInfoFromMetadata({
    sessionId,
    metadata: session.metadata as Record<string, unknown> | undefined,
  });
}

/**
 * P1（2026-11-04，方案 §3.6）：会话**工作区根列表**（`resolveRoots` 的唯一实现）。
 *
 * - 首根 = {@link getSessionWorkspacePath}（`workspacePath` 或 `projectId → sandboxPath`，
 *   并沿用其回写语义 ⇒ 与工具 cwd 同一事实来源）；
 * - 其余 = `metadata.workspaceRoots`（用户批准越界申请时追加，写入时已父子折叠）。
 *
 * 原实现（`ChatManager.getSessionWorkspaceRoots`）只读 `metadata.workspacePath`，
 * 对"仅有 projectId 的项目会话"会漏掉主根 ⇒ 权限层与执行前判定各自回落单根，口径不一致。
 */
export function getSessionWorkspaceRoots(
  host: WorkspacePathHost,
  sessionId?: string
): string[] {
  if (!sessionId) return [];
  const primary = getSessionWorkspacePath(host, sessionId);
  const metadata = host.getSession(sessionId)?.metadata as
    | Record<string, unknown>
    | undefined;
  const merged = mergeWorkspaceRoots(primary, metadata?.workspaceRoots);
  // #2354：权限 roots 同样按当前身份收敛到租户根内
  if (isLocalPrincipal()) return merged;
  const scopedRoot = resolveScopedWorkspaceRoot();
  return merged.filter((root) => isPathWithin(scopedRoot, root));
}
