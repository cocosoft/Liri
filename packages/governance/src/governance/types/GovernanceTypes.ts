/**
 * 治理闭环类型定义
 * 定义治理闭环的类型、接口和工具执行上下文
 */
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { PermissionDecision } from '@openliri/infra/permission/types/PermissionDecision';
import { ToolHookResult } from '@openliri/hooks/types/ToolHooks';
import { SandboxCheckResult, SandboxViolationEvent } from '@modules/sandbox';

/**
 * 工具执行状态
 */
export type ToolExecutionStatus =
  | 'pending'
  | 'validating'
  | 'checking_permissions'
  | 'executing_hooks'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** 治理工具执行状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const GOVERNANCE_TOOL_EXECUTION_TRANSITIONS: Record<
  ToolExecutionStatus,
  ToolExecutionStatus[]
> = {
  pending: ['validating', 'executing', 'failed', 'cancelled'],
  validating: [
    'checking_permissions',
    'executing_hooks',
    'executing',
    'failed',
    'cancelled',
  ],
  checking_permissions: ['executing_hooks', 'executing', 'failed', 'cancelled'],
  executing_hooks: ['executing', 'failed', 'cancelled'],
  executing: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

/**
 * 工具执行事件类型
 */
export type GovernanceEventType =
  | 'tool_discovered'
  | 'tool_validated'
  | 'permission_check'
  | 'pre_hook_execution'
  | 'tool_execution'
  | 'post_hook_execution'
  | 'tool_completed'
  | 'tool_failed'
  | 'sandbox_violation'
  | 'governance_audit';

/**
 * 治理事件
 */
export interface GovernanceEvent {
  type: GovernanceEventType;
  toolName: string;
  toolUseId: string;
  timestamp: Date;
  data?: Record<string, unknown>;
}

/**
 * 工具执行上下文
 */
export interface ToolExecutionContext {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  permissionMode: string;
  /**
   * S7-c（2026-11-29）：会话 id（可选）。
   * 用于把治理判定投影成权限层 `PermissionContext`（`task 归属 / 审计关联`）。
   */
  sessionId?: string;
  abortSignal?: AbortSignal;
  messages?: unknown[];
}

/**
 * 治理检查结果
 */
export interface GovernanceCheckResult {
  allowed: boolean;
  reason?: string;
  source: 'permission' | 'hook' | 'sandbox' | 'validation';
  details?: {
    permissionResult?: PermissionDecision;
    hookResult?: ToolHookResult;
    sandboxResult?: SandboxCheckResult;
  };
}

/**
 * 治理执行结果
 */
export interface GovernanceExecutionResult {
  success: boolean;
  output?: unknown;
  error?: string;
  exitCode?: number;
  durationMs: number;
  events: GovernanceEvent[];
  violations: SandboxViolationEvent[];
  governanceCheck: GovernanceCheckResult;
  toolName?: string;
  toolUseId?: string;
  executionId?: string;
  executionTime?: number;
}

/**
 * 治理配置
 */
export interface GovernanceConfig {
  enabled: boolean;
  enforcePermission: boolean;
  enforceSandbox: boolean;
  enforceHooks: boolean;
  enforceFeatureFlags: boolean;
  maxExecutionTimeMs: number;
  allowParallelExecution: boolean;
}

/**
 * 创建默认治理配置
 */
export function createDefaultGovernanceConfig(): GovernanceConfig {
  return {
    enabled: true,
    enforcePermission: true,
    enforceSandbox: false,
    enforceHooks: true,
    enforceFeatureFlags: true,
    maxExecutionTimeMs: 300000,
    allowParallelExecution: true,
  };
}

/**
 * 治理状态
 */
export interface GovernanceState {
  config: GovernanceConfig;
  activeExecutions: Map<string, ToolExecutionStatus>;
  completedExecutions: Map<string, GovernanceExecutionResult>;
  pendingPermissions: Map<string, unknown>;
}

/**
 * 治理统计
 */
export interface GovernanceStats {
  totalExecutions: number;
  successfulExecutions: number;
  failedExecutions: number;
  cancelledExecutions: number;
  pendingExecutions: number;
  averageExecutionTimeMs: number;
  violationCount: number;
}
