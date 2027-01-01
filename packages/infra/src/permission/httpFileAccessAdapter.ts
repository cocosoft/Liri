/**
 * HTTP 文件入口边界适配器（PERM-2b，2027-01-02）。
 *
 * 白名单 / 沙箱约束作为前置输入保留，最终执行授权委托统一内核
 * `authorizeToolCall`；非交互 HTTP 入口的 `ask` fail-closed 为拒绝。
 */
import path from 'path';

import { getLogger } from '@openliri/infra/monitoring';
import {
  resolveAttachmentsDir,
  resolveDownloadsDir,
  resolveOutputDir,
  resolvePyappHome,
} from '@openliri/infra/environment';
import { resolveSandbox } from '@openliri/kernel/spi';
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';

const logger = getLogger('permission:httpFileAccess');

/** 文件路径权限判定结果：拒绝时必须携带真实原因（TG05 错误归因） */
export interface FilePathPermissionResult {
  allowed: boolean;
  reason?: string;
}

/**
 * 文件路径权限对应的统一权限内核工具名；非文件类权限不进本入口（fail-closed）。
 */
function resolveFilePathToolName(
  permission: SandboxPermission
): 'file_read' | 'file_write' | null {
  switch (permission) {
    case SandboxPermission.READ_FILE:
      return 'file_read';
    case SandboxPermission.WRITE_FILE:
      return 'file_write';
    default:
      return null;
  }
}

/**
 * 检查文件路径是否允许 HTTP 入口访问。
 *
 * @param filePath - 要检查的文件路径
 * @param permission - 需要的权限类型
 * @returns 结构化判定结果
 */
export async function checkFilePathPermission(
  filePath: string,
  permission: SandboxPermission
): Promise<FilePathPermissionResult> {
  const toolName = resolveFilePathToolName(permission);
  if (!toolName) {
    logger.warn('文件路径权限检查收到非文件类权限，按 fail-closed 拒绝', {
      module: 'LocalHTTPService',
      context: { permission },
    });
    return { allowed: false, reason: 'unsupported file permission' };
  }

  const allowedDirs = [
    resolveOutputDir(),
    resolveDownloadsDir(),
    resolveAttachmentsDir(),
    resolvePyappHome(),
  ];

  const normalizedPath = path.resolve(filePath);
  const { isPathWithin } = require('@openliri/infra/environment');
  const isAllowed = allowedDirs.some((dir) => {
    return isPathWithin(path.resolve(dir), normalizedPath);
  });

  if (!isAllowed) {
    logger.warn(`文件路径不在白名单范围内: ${filePath}`, {
      module: 'LocalHTTPService',
      context: { permission, allowedDirs },
    });
    return { allowed: false, reason: 'file path not in whitelist' };
  }

  // D-200：原直连 `globalWorkspaceManager.get('default')` ⇒ 改经 core SPI 端口。
  // 语义与端口文档一致：默认工作区**存在但缺权** ⇒ 拒绝；**不存在** ⇒ 放行（保持既有行为）。
  if (resolveSandbox().isWorkspacePermissionDenied(permission)) {
    logger.warn(`工作空间缺少必要权限: ${permission}`, {
      module: 'LocalHTTPService',
      context: { workspaceId: 'default' },
    });
    return { allowed: false, reason: 'workspace sandbox permission denied' };
  }

  // PERM-2b：最终授权委托统一内核；白名单/沙箱约束保留为输入。
  const { authorizeToolCall, getEffectivePermissionRoles, PermissionManager } =
    await import('@openliri/infra/permission');
  const { getRequestPrincipal } =
    await import('@openliri/kernel/identity/requestScope.js');
  const outcome = await authorizeToolCall(PermissionManager.getInstance(), {
    toolName,
    args: { file_path: filePath },
    context: {
      userId: getRequestPrincipal().userId,
      userRoles: getEffectivePermissionRoles(),
      suppressInboxApproval: true,
      metadata: { source: 'http:file-path' },
    },
  });

  if (!outcome.allowed) {
    logger.warn('文件路径未通过统一权限判定', {
      module: 'LocalHTTPService',
      context: {
        permission,
        toolName,
        kind: outcome.kind,
        reason: outcome.reason,
      },
    });
    const reasonBase = outcome.reason ?? 'not allowed';
    return {
      allowed: false,
      reason:
        outcome.kind === 'ask'
          ? `requires approval: ${reasonBase}`
          : `permission denied: ${reasonBase}`,
    };
  }

  return { allowed: true };
}
