import type {
  ToolExecutionContext,
  ToolPermission,
} from '@openliri/infra/utils/toolContract/ToolTypes';

/**
 * 工具权限管理器（已退役的兼容门面，fail-closed）
 *
 * 历史问题（2026-10-19 收口记录）：`validatePermission()` 零调用且恒返回 `allowed: true`，
 * 是“假权限门面/放行桩”。按 CD07 暂不删除后，2027-01-01（#2936 / 核心骨架权限 P0）将其改为
 * **fail-closed**：任何未接入真实判定链的调用一律返回 `allowed: false`，绝不静默放行。
 * 真正接线必须委托 `@openliri/infra/permission` 的 `PermissionManager` / `authorizeToolCall`，
 * 不得复用本方法作为权限判定。
 */
export interface PermissionValidationResult {
  allowed: boolean;
  reason?: string;
  requiredPermissions: ToolPermission[];
  grantedPermissions: ToolPermission[];
  deniedPermissions: ToolPermission[];
}

export class ToolPermissionManager {
  /**
   * 已退役兼容入口：**始终 fail-closed**。
   *
   * @deprecated 请使用 `@openliri/infra/permission` 的 `PermissionManager` / `authorizeToolCall`；
   * 本方法不再做任何判定，调用即拒绝，防止旧调用方误用为静默放行。
   */
  async validatePermission(
    _toolName: string,
    _context: ToolExecutionContext,
    requiredPermissions: ToolPermission[]
  ): Promise<PermissionValidationResult> {
    return {
      allowed: false,
      reason:
        'ToolPermissionManager.validatePermission 已退役并 fail-closed；请使用 @openliri/infra/permission 的 PermissionManager / authorizeToolCall',
      requiredPermissions,
      grantedPermissions: [],
      deniedPermissions: [...requiredPermissions],
    };
  }

  getConfig(): Record<string, unknown> {
    return { mode: 'default', delegate: 'PermissionManager' };
  }

  updateConfig(_newConfig: Record<string, unknown>): void {
    // 委托—配置管理统一由 PermissionManager 处理
  }
}

/**
 * 全局工具权限管理器实例（惰性初始化）
 * 避免模块加载时立即实例化触发 TDZ（循环导入，与 logConfigManager 模式一致）
 */
let _globalToolPermissionManager: ToolPermissionManager | undefined;
export function getGlobalToolPermissionManager(): ToolPermissionManager {
  if (!_globalToolPermissionManager) {
    _globalToolPermissionManager = new ToolPermissionManager();
  }
  return _globalToolPermissionManager;
}

export default ToolPermissionManager;
