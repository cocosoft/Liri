/**
 * 安全模块集成服务
 * 负责协调Security、Sandbox、Permission三个模块的集成
 */

import { BashSecurityAnalyzer } from './BashSecurityAnalyzer';
import type { SecurityDecision } from './types';
import { resolveSandbox } from '@openliri/kernel/spi';
import { SecurityPermissionView } from './SecurityPermissionView';
import { PermissionMode } from '@openliri/infra/common';
import { configManager } from '@openliri/infra/config';
import type { PermissionConfig } from '@openliri/infra/config/types';
import { SecurityAudit } from './SecurityAudit';

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
const logger = getLogger('security:SecurityIntegration');

// P0-3（`security-decision-verdict.md` §3.2）：`SecurityDecision` 的**唯一来源**为 `./types`
// （此前本文件重复定义同一接口 ⇒ R02-002 双源）。此处仅**再导出**，保持既有 import 路径不变。
export type { SecurityDecision } from './types';

/**
 * 安全集成服务
 */
export class SecurityIntegrationService {
  /**
   * 惰性持有：本文件的模块级单例（文件末尾 `new SecurityIntegrationService()`）在模块加载期
   * 即执行构造；而 `security/index` 的桶导出会把 `BashSecurityAnalyzer` 叶子模块拉入同一条
   * 初始化链。若构造期直接 `new BashSecurityAnalyzer()`，当调用方**先**导入该叶子模块时，
   * 类绑定尚在 TDZ（`Cannot access 'BashSecurityAnalyzer' before initialization`）。
   * 首次使用时再建，此时所有模块绑定均已初始化。
   */
  private _securityAnalyzer?: BashSecurityAnalyzer;
  private permissionManager: SecurityPermissionView;
  private permissionMode: PermissionMode;

  constructor() {
    this.permissionManager = SecurityPermissionView.getInstance();
    this.permissionMode = 'default';
  }

  private get securityAnalyzer(): BashSecurityAnalyzer {
    if (!this._securityAnalyzer) {
      this._securityAnalyzer = new BashSecurityAnalyzer();
    }
    return this._securityAnalyzer;
  }

  /**
   * 执行完整的安全检查
   * @param command 命令字符串
   * @param toolName 工具名称（可选）
   * @param input 工具输入（可选）
   * @param cwd 命令工作目录（可选），用于信任工作区检测
   * @returns 安全决策
   */
  async checkSecurity(
    command: string,
    toolName?: string,
    input?: Record<string, unknown>,
    cwd?: string
  ): Promise<SecurityDecision> {
    // 0. 检测工作目录是否在信任工作区内，获取信任级别
    let trustLevel: string | undefined;
    if (cwd) {
      trustLevel = this.getTrustLevelForPath(cwd);
    }

    // 1. 执行安全分析（传入信任级别以调整行为）
    const securityAnalysis = this.securityAnalyzer.analyze(command, trustLevel);

    // 1.1 审计日志：信任工作区放行记录
    if (trustLevel && cwd) {
      try {
        const audit = new SecurityAudit();
        audit.logWorkspaceTrustAllow(
          cwd,
          trustLevel,
          'command_execution',
          command
        );
      } catch (err) {
        // 审计日志非阻塞

        handleError(err, {
          module: 'security:SecurityIntegration',
          action: 'auditLog',
        });
      }
    }

    // 如果安全分析直接拒绝，直接返回
    if (securityAnalysis.behavior === 'deny') {
      return {
        allowed: false,
        reason: securityAnalysis.message || '安全检查拒绝',
        securityAnalysis,
        sandboxRequired: false,
        permissionBehavior: 'deny',
      };
    }

    // 2. 检查沙箱要求
    const sandboxRequired = resolveSandbox().shouldUseSandbox({ command });

    // 3. 执行权限检查
    let permissionBehavior: 'allow' | 'deny' | 'ask' = 'allow';
    let permissionReason: string | undefined;

    if (toolName && input) {
      const allowed = this.permissionManager.checkToolPermission(
        toolName,
        input as Record<string, unknown>
      );
      if (allowed) {
        permissionBehavior = 'allow';
      } else {
        permissionBehavior = 'deny';
        permissionReason = '权限拒绝';
      }
    }

    // 综合决策
    let allowed = true;
    let reason: string[] = [];

    if (permissionBehavior === 'deny') {
      allowed = false;
      reason.push(permissionReason || '权限拒绝');
    }

    if (securityAnalysis.behavior === 'ask') {
      allowed = false;
      if (securityAnalysis.message) {
        reason.push(securityAnalysis.message);
      }
    }

    if (sandboxRequired && !resolveSandbox().isSandboxingEnabled()) {
      allowed = false;
      reason.push('沙箱未启用');
    }

    return {
      allowed,
      reason: reason.length > 0 ? reason.join('; ') : undefined,
      securityAnalysis,
      sandboxRequired,
      permissionBehavior,
    };
  }

  /**
   * 设置权限模式
   * @param mode 权限模式
   */
  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  /**
   * 获取当前权限模式
   * @returns 权限模式
   */
  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  /**
   * 启用/禁用沙箱
   * @param enabled 是否启用
   */
  setSandboxEnabled(enabled: boolean): void {
    resolveSandbox().updateSettings({ enabled });
  }

  /**
   * 检查沙箱是否启用
   * @returns 是否启用
   */
  isSandboxEnabled(): boolean {
    return resolveSandbox().isSandboxingEnabled();
  }

  /**
   * 检查路径是否在信任的工作空间内
   * @param targetPath 待检查的路径
   * @returns 是否在信任工作空间内
   */
  isInTrustedWorkspace(targetPath: string): boolean {
    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const workspaces = permission?.trustedWorkspaces;
      if (!workspaces || workspaces.length === 0) return false;

      const normalizedPath = targetPath.replace(/\\/g, '/');
      return workspaces.some((ws) => {
        if (!ws.enabled) return false;
        const wsPath = ws.path.replace(/\\/g, '/');
        // 前缀匹配必须带路径分隔符或完全相等，防止 /proj 匹配 /proj-other
        return (
          normalizedPath === wsPath || normalizedPath.startsWith(wsPath + '/')
        );
      });
    } catch {
      return false;
    }
  }

  /**
   * 获取路径对应的信任级别
   * @param targetPath 待检查的路径
   * @returns 信任级别（chat/work/development），不在信任工作区内返回默认级别或 undefined
   */
  getTrustLevelForPath(targetPath: string): string | undefined {
    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const workspaces = permission?.trustedWorkspaces;
      if (workspaces && workspaces.length > 0) {
        // Q-32（2026-10-23）：Windows 大小写归一 —— 大小写不同视为**同一目录**。
        // 此前只换分隔符 ⇒ `C:/Work` 配的信任对 `c:/work` 不生效（fail-closed，行为不一致）。
        // POSIX 路径大小写敏感 ⇒ 仅 win32 折叠，避免把两个不同目录并成一个。
        const fold = (p: string): string =>
          process.platform === 'win32'
            ? p.replace(/\\/g, '/').toLowerCase()
            : p.replace(/\\/g, '/');
        const normalizedPath = fold(targetPath);
        for (const ws of workspaces) {
          if (!ws.enabled) continue;
          const wsPath = fold(ws.path);
          if (
            normalizedPath === wsPath ||
            normalizedPath.startsWith(wsPath + '/')
          ) {
            return ws.trustLevel || 'development';
          }
        }
      }

      // 无匹配工作区时，回退到全局默认信任级别（通过 --trust-level CLI 参数设置）
      return this.getDefaultTrustLevel();
    } catch {
      return undefined;
    }
  }

  /**
   * 获取全局默认信任级别
   * 优先级：permission.defaultTrustLevel（--trust-level CLI 参数）> undefined
   * @returns 默认信任级别或 undefined
   */
  getDefaultTrustLevel(): string | undefined {
    try {
      const permission =
        configManager.getConfigValue<PermissionConfig>('permission');
      const defaultTrustLevel = permission?.defaultTrustLevel;
      if (
        defaultTrustLevel &&
        ['chat', 'work', 'development'].includes(defaultTrustLevel)
      ) {
        return defaultTrustLevel;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 获取安全分析器
   * @returns 安全分析器
   */
  getSecurityAnalyzer(): BashSecurityAnalyzer {
    return this.securityAnalyzer;
  }

  /**
   * 获取权限管理器
   * @returns 权限管理器
   */
  getPermissionManager(): SecurityPermissionView {
    return this.permissionManager;
  }

  /**
   * 获取安全状态摘要
   * @returns 状态摘要
   */
  getStatus(): {
    sandboxEnabled: boolean;
    permissionMode: PermissionMode;
    securityAnalyzerReady: boolean;
  } {
    return {
      sandboxEnabled: this.isSandboxEnabled(),
      permissionMode: this.getPermissionMode(),
      securityAnalyzerReady: true,
    };
  }
}

// 导出单例
export const securityIntegrationService = new SecurityIntegrationService();
