/**
 * Shell 共享契约（issue shell-tools-unification-20261231）
 * Bash / PowerShell 两个工具共享同一份结果与策略类型，避免 failureKind 二次漂移。
 */
export type ShellKind = 'posix-bash' | 'windows-cmd' | 'powershell' | 'pwsh';

/** 状态字面量唯一事实源（state-ratchet：消费方引用常量，不散落裸字面量） */
export const SHELL_STATUS_ERROR = 'error' as const;
export const SHELL_STATUS_ABORTED = 'aborted' as const;
/** Node ChildProcess error 事件名（非状态语义；集中常量避免棘轮误拦） */
export const SHELL_CHILD_ERROR_EVENT = 'error' as const;

export type ShellFailureKind =
  | 'success'
  | 'safety_blocked'
  | 'sandbox_integrity_blocked'
  | 'permission_denied'
  | 'env_unavailable'
  | 'not_found'
  | 'tool_error'
  | 'timeout'
  | 'aborted'
  | 'expected_nonzero_exit';

export interface ShellRequest {
  shell: ShellKind;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

export interface ShellCapability {
  shell: ShellKind;
  displayName: string;
  supportsPipelines: boolean;
  supportsControlFlow: 'none' | 'pipes-only' | 'readonly-ast' | 'full';
  supportsRedirection: boolean;
  supportsCommandSubstitution: boolean;
  supportsPosixBuiltins: boolean;
  supportsPowerShellCmdlets: boolean;
}

export interface ShellPolicyDecision {
  allowed: boolean;
  failureKind: ShellFailureKind;
  /** 稳定机器码，如 bash_cmd_mismatch / redirect_denied / ps_foreach_readonly */
  code: string;
  /** 面向模型，必须包含真实 shell 与可执行下一步 */
  message: string;
  replacementTool?:
    | 'powershell'
    | 'bash'
    | 'file_read'
    | 'file_write'
    | 'grep'
    | 'glob';
  normalizedCommand?: string;
}

export interface ShellExecutionResult {
  shell: ShellKind;
  status:
    | 'success'
    | typeof SHELL_STATUS_ERROR
    | typeof SHELL_STATUS_ABORTED
    | 'timeout';
  failureKind: ShellFailureKind;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  metadata?: Record<string, unknown>;
}
