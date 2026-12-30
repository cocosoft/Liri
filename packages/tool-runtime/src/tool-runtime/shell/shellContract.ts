/**
 * Shell 共享契约（issue shell-tools-unification-20261231）
 * Bash / PowerShell 两个工具共享同一份结果与策略类型，避免 failureKind 二次漂移。
 */
export type ShellKind = 'posix-bash' | 'windows-cmd' | 'powershell' | 'pwsh';

export type ShellFailureKind =
  | 'success'
  | 'safety_blocked'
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
  status: 'success' | 'error' | 'aborted' | 'timeout';
  failureKind: ShellFailureKind;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  metadata?: Record<string, unknown>;
}
