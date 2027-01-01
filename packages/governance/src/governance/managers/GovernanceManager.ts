/**
 * 治理闭环管理器
 * 统一管理工具治理的各个组件（权限、Hook、沙箱）
 */
import {
  GovernanceConfig,
  GovernanceExecutionResult,
  GovernanceEvent,
  GovernanceState,
  ToolExecutionContext,
  createDefaultGovernanceConfig,
} from '@modules/governance/types/GovernanceTypes';
import { PermissionManager, PermissionMode } from '@openliri/infra/permission';
import { PermissionDecisionType } from '@openliri/infra/permission/types/PermissionDecision';
import type { PermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import { ToolHookManager } from '@openliri/hooks';
import { SandboxManager } from '@modules/sandbox';
import { ToolFilterManager } from '@openliri/tool/ToolFilterManager';
// 2026-10-08（架构治理 P1 · D6 修复）：改用**全局唯一注册表** —— 原 `createToolRegistry()`
// 在此造出一张**空表**并交给 `ToolFilterManager`（其 `getFilteredTools()` 读 `getTools()`），
// 使 `getGovernedTools()` / `executeGovernanceCheck()` 的 feature-flag 过滤恒为空集（静默失效）。
import { ToolRegistry, getToolRegistry } from '@openliri/tool/ToolRegistry';
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import {
  GovernanceConfigManager,
  governanceConfigManager,
} from '@modules/governance/managers/GovernanceConfigManager';
import {
  GovernanceAuditService,
  governanceAuditService,
  type AuditStatistics,
} from '@modules/governance/managers/GovernanceAuditService';
import {
  GovernanceStrategyManager,
  governanceStrategyManager,
} from '@modules/governance/managers/GovernanceStrategyManager';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('governance:managers:GovernanceManager');

/**
 * S7-c（2026-11-29）：治理执行上下文 → 权限层 `PermissionContext` 的**纯投影**。
 *
 * 动机：`canExecute` 原调用 `checkPermission(tool, input)` 不传上下文 ⇒ 权限层回落**进程默认档**
 * （`PERMISSION_MODE`），而不是会话档（`dontAsk` / `bypass` / `plan`），且丢失 `toolCallId` /
 * `sessionId` 的审批与审计关联。投影后治理判定与会话真实档位同源。
 */
export function buildGovernancePermissionContext(
  context: ToolExecutionContext
): PermissionContext {
  return {
    toolName: context.toolName,
    input: context.input,
    toolCallId: context.toolUseId,
    sessionId: context.sessionId,
    permissionMode: context.permissionMode as PermissionMode,
  };
}

/**
 * 治理闭环管理器
 */
export class GovernanceManager {
  private static instance: GovernanceManager;

  private config: GovernanceConfig;
  private state: GovernanceState;
  private permissionManager: PermissionManager;
  private toolHookManager: ToolHookManager;
  private sandboxManager: SandboxManager;
  private toolRegistry: ToolRegistry;
  private toolFilterManager: ToolFilterManager;
  private configManager: GovernanceConfigManager;
  private auditService: GovernanceAuditService;
  private strategyManager: GovernanceStrategyManager;

  private constructor() {
    this.configManager = governanceConfigManager;
    this.auditService = governanceAuditService;
    this.strategyManager = governanceStrategyManager;

    this.config = this.configManager.getConfig();
    this.state = {
      config: this.config,
      activeExecutions: new Map(),
      completedExecutions: new Map(),
      pendingPermissions: new Map(),
    };
    // 2026-11-26：治理判定与规则 API / 执行链共用**进程唯一实例**（同一份规则快照）
    this.permissionManager = PermissionManager.getInstance();
    this.toolHookManager = ToolHookManager.getInstance();
    this.sandboxManager = SandboxManager.getInstance();
    // D6（2026-10-08）：取**全局唯一注册表**（原为 `createToolRegistry()` ⇒ 空表 ⇒ 过滤恒空）
    this.toolRegistry = getToolRegistry();
    this.toolFilterManager = new ToolFilterManager(this.toolRegistry);

    // 监听配置变化
    this.configManager.on('configEvent', (event) => {
      this.config = this.configManager.getConfig();
      this.state.config = this.config;
    });
  }

  /**
   * 获取单例实例
   */
  public static getInstance(): GovernanceManager {
    if (!GovernanceManager.instance) {
      GovernanceManager.instance = new GovernanceManager();
    }
    return GovernanceManager.instance;
  }

  /**
   * 更新治理配置
   */
  public updateConfig(
    config: Partial<GovernanceConfig>,
    reason?: string
  ): void {
    this.configManager.updateConfig(config, reason);
    this.config = this.configManager.getConfig();
    this.state.config = this.config;
  }

  /**
   * 获取当前配置
   */
  public getConfig(): GovernanceConfig {
    return this.configManager.getConfig();
  }

  /**
   * 检查工具是否可执行
   */
  public async canExecute(
    tool: Tool,
    context: ToolExecutionContext
  ): Promise<{ allowed: boolean; reason?: string }> {
    const events: GovernanceEvent[] = [];

    if (!this.config.enabled) {
      return { allowed: true };
    }

    // 应用策略规则
    const strategyAction = this.strategyManager.applyStrategyRules(tool.name, {
      toolName: tool.name,
      input: context.input,
      permissionMode: context.permissionMode,
    });

    if (strategyAction === 'deny') {
      return { allowed: false, reason: 'Denied by governance strategy' };
    }

    if (this.config.enforcePermission) {
      const permissionDecision = await this.permissionManager.checkPermission(
        tool as unknown as Parameters<
          typeof this.permissionManager.checkPermission
        >[0],
        context.input,
        // S7-c（2026-11-29）：补传会话上下文（档位 / 会话 / 调用 id），
        // 原缺省 ⇒ 权限层按进程默认档判定，与会话档位不一致。
        buildGovernancePermissionContext(context)
      );

      const permissionEvent: GovernanceEvent = {
        type: 'permission_check',
        toolName: tool.name,
        toolUseId: context.toolUseId,
        timestamp: new Date(),
        data: { result: permissionDecision },
      };
      events.push(permissionEvent);
      this.auditService.logEvent(permissionEvent);

      if (permissionDecision.type === PermissionDecisionType.DENY) {
        return {
          allowed: false,
          reason: permissionDecision.reason || 'Permission denied',
        };
      }
      if (permissionDecision.type === PermissionDecisionType.ASK) {
        return {
          allowed: false,
          reason: permissionDecision.reason
            ? `Permission requires approval: ${permissionDecision.reason}`
            : 'Permission requires approval',
        };
      }
    }

    // S7-c（2026-11-29）：pre-tool-use hooks 的 deny / stop 由 `ToolExecutor`（hooks 单点 owner）
    // 统一承接；此处不再二次执行同一单例的 hooks（原实现与 ToolExecutor 重复跑一遍）。

    return { allowed: true };
  }

  /**
   * 执行工具（带治理闭环）
   */
  public async executeWithGovernance(
    tool: Tool,
    context: ToolExecutionContext,
    executeFn: (input: Record<string, unknown>) => Promise<unknown>
  ): Promise<GovernanceExecutionResult> {
    const startTime = Date.now();
    const events: GovernanceEvent[] = [];

    this.state.activeExecutions.set(context.toolUseId, 'validating');

    try {
      this.state.activeExecutions.set(
        context.toolUseId,
        'checking_permissions'
      );

      const canExecuteResult = await this.canExecute(tool, context);

      if (!canExecuteResult.allowed) {
        this.state.activeExecutions.set(context.toolUseId, 'failed');
        const result: GovernanceExecutionResult = {
          success: false,
          error: canExecuteResult.reason,
          durationMs: Date.now() - startTime,
          events,
          violations: [],
          governanceCheck: {
            allowed: false,
            reason: canExecuteResult.reason,
            source: 'permission',
          },
        };

        this.auditService.logExecutionResult(result);
        await this.executeGovernanceAudit(tool, context, result);

        this.state.completedExecutions.set(context.toolUseId, result);
        return result;
      }

      // S7-c（2026-11-29）：pre-tool-use hooks（含 updatedInput）由 `ToolExecutor` 单点执行，
      // 本层不再重复跑同一单例 hooks —— 原实现在这里二次执行，导致每次工具调用 hooks 跑两遍。
      const finalInput = context.input;

      this.state.activeExecutions.set(context.toolUseId, 'executing');

      let output: unknown;
      try {
        const sandboxResult = await this.sandboxManager.executeWithConstraints(
          async () => executeFn(finalInput),
          {
            timeoutMs: this.config.maxExecutionTimeMs,
            command: finalInput.command as string,
          }
        );

        if (!sandboxResult.success) {
          throw new AppError(
            sandboxResult.error || 'Sandbox execution failed',
            ErrorCategory.EXECUTION,
            ErrorSeverity.HIGH,
            '1000'
          );
        }

        output = sandboxResult.data;
      } catch (error) {
        throw error;
      }

      // S7-c（2026-11-29）：post hooks 同样由 `ToolExecutor` 单点执行（原此处二次执行）。

      this.state.activeExecutions.set(context.toolUseId, 'completed');

      const result: GovernanceExecutionResult = {
        success: true,
        output,
        durationMs: Date.now() - startTime,
        events,
        violations: this.sandboxManager.getViolations(),
        governanceCheck: {
          allowed: true,
          source: 'permission',
        },
      };

      this.auditService.logExecutionResult(result);
      await this.executeGovernanceAudit(tool, context, result);

      this.state.completedExecutions.set(context.toolUseId, result);

      return result;
    } catch (error) {
      this.state.activeExecutions.set(context.toolUseId, 'failed');

      // S7-c（2026-11-29）：失败态 post hooks 由 `ToolExecutor` 单点执行（原此处二次执行）。

      const result: GovernanceExecutionResult = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
        events,
        violations: this.sandboxManager.getViolations(),
        governanceCheck: {
          allowed: false,
          reason: error instanceof Error ? error.message : String(error),
          source: 'validation',
        },
      };

      this.auditService.logExecutionResult(result);
      await this.executeGovernanceAudit(tool, context, result);

      return result;
    }
  }

  /**
   * 获取执行状态
   */
  public getExecutionStatus(toolUseId: string): string | undefined {
    return this.state.activeExecutions.get(toolUseId);
  }

  /**
   * 获取执行结果
   */
  public getExecutionResult(
    toolUseId: string
  ): GovernanceExecutionResult | undefined {
    return this.state.completedExecutions.get(toolUseId);
  }

  /**
   * 获取治理统计
   */
  public getStats(): {
    activeCount: number;
    completedCount: number;
    violations: Record<string, number>;
    auditStats: AuditStatistics;
  } {
    return {
      activeCount: this.state.activeExecutions.size,
      completedCount: this.state.completedExecutions.size,
      violations: this.sandboxManager.getViolationStats(),
      auditStats: this.auditService.getStatistics(),
    };
  }

  /**
   * 获取子系统管理器
   */
  public getPermissionManager(): PermissionManager {
    return this.permissionManager;
  }

  public getToolHookManager(): ToolHookManager {
    return this.toolHookManager;
  }

  public getSandboxManager(): SandboxManager {
    return this.sandboxManager;
  }

  public getToolFilterManager(): ToolFilterManager {
    return this.toolFilterManager;
  }

  public getToolRegistry(): ToolRegistry {
    return this.toolRegistry;
  }

  public getConfigManager(): GovernanceConfigManager {
    return this.configManager;
  }

  public getAuditService(): GovernanceAuditService {
    return this.auditService;
  }

  public getStrategyManager(): GovernanceStrategyManager {
    return this.strategyManager;
  }

  /**
   * 获取治理过滤后的工具列表
   * @returns 过滤后的工具列表
   */
  public getGovernedTools(): {
    tools: Tool[];
    filteredTools: Array<{ tool: Tool; reason: string; filterType: string }>;
  } {
    return this.toolFilterManager.getFilteredTools();
  }

  /**
   * 执行治理闭环检查
   * @param tool 工具实例
   * @param context 执行上下文
   * @returns 治理检查结果
   */
  public async executeGovernanceCheck(
    tool: Tool,
    context: ToolExecutionContext
  ): Promise<{
    allowed: boolean;
    reason?: string;
    violations: string[];
  }> {
    const violations: string[] = [];

    // 1. 策略检查
    const strategyAction = this.strategyManager.applyStrategyRules(tool.name, {
      toolName: tool.name,
      input: context.input,
      permissionMode: context.permissionMode,
    });

    if (strategyAction === 'deny') {
      violations.push('Denied by governance strategy');
    }

    // 2. 功能开关检查
    if (this.config.enforceFeatureFlags) {
      const filteredResult = this.toolFilterManager.getFilteredTools();
      const isFiltered = filteredResult.filteredTools.some(
        (f) => f.tool.getInfo().name === tool.getInfo().name
      );

      if (isFiltered) {
        violations.push('Tool filtered by feature flag');
      }
    }

    // 3. 权限检查
    if (this.config.enforcePermission) {
      const permissionResult = await this.permissionManager.checkPermission(
        tool as unknown as Parameters<
          typeof this.permissionManager.checkPermission
        >[0],
        context.input,
        // S7-c（2026-11-29）：与 `canExecute` 同源，补传会话上下文。
        buildGovernancePermissionContext(context)
      );
      if (permissionResult.type === PermissionDecisionType.DENY) {
        violations.push(`Permission denied: ${permissionResult.reason}`);
      } else if (permissionResult.type === PermissionDecisionType.ASK) {
        violations.push(
          `Permission requires approval: ${permissionResult.reason}`
        );
      }
    }

    // 4. 沙箱约束检查
    if (this.config.enforceSandbox && context.input.command) {
      const commandCheck = this.sandboxManager.checkCommand(
        context.input.command as string
      );
      if (!commandCheck.allowed) {
        violations.push(`Sandbox constraint violated: ${commandCheck.reason}`);
      }
    }

    return {
      allowed: violations.length === 0,
      reason: violations.length > 0 ? violations.join('; ') : undefined,
      violations,
    };
  }

  /**
   * 执行治理闭环审计
   * @param tool 工具实例
   * @param context 执行上下文
   * @param result 执行结果
   */
  public async executeGovernanceAudit(
    tool: Tool,
    context: ToolExecutionContext,
    result: GovernanceExecutionResult
  ): Promise<void> {
    // 记录审计事件
    const auditEvent: GovernanceEvent = {
      type: 'governance_audit',
      toolName: tool.getInfo().name,
      toolUseId: context.toolUseId,
      timestamp: new Date(),
      data: {
        success: result.success,
        durationMs: result.durationMs,
        violations: result.violations,
        governanceCheck: result.governanceCheck,
      },
    };

    this.auditService.logEvent(auditEvent);
  }

  /**
   * 重置管理器状态
   */
  public reset(): void {
    this.configManager.reset();
    this.auditService.reset();
    this.strategyManager.reset();

    this.config = this.configManager.getConfig();
    this.state = {
      config: this.config,
      activeExecutions: new Map(),
      completedExecutions: new Map(),
      pendingPermissions: new Map(),
    };
    this.sandboxManager.clearViolations();
  }
}
