/**
 * Shell 观测指标（Task 5 / #2713）：按 shellKind / failureKind / code 聚合；
 * aborted 单独计数，不计入 toolErrors。
 */
import type {
  ShellExecutionResult,
  ShellFailureKind,
  ShellKind,
} from './shellContract';
import { SHELL_STATUS_ABORTED } from './shellContract';

export interface ShellDiagnosticEvent {
  toolName?: string;
  shell: ShellKind;
  status: ShellExecutionResult['status'];
  failureKind: ShellFailureKind;
  code?: string;
  durationMs: number;
}

interface ShellBucket {
  total: number;
  success: number;
  error: number;
  aborted: number;
  timeout: number;
  durationMs: number;
}

export interface ShellDiagnosticsSnapshot {
  total: number;
  toolErrors: number;
  aborted: number;
  timeout: number;
  success: number;
  byShell: Record<string, ShellBucket>;
  byFailureKind: Record<string, number>;
  byCode: Record<string, number>;
}

const state = {
  total: 0,
  toolErrors: 0,
  aborted: 0,
  timeout: 0,
  success: 0,
  byShell: {} as Record<string, ShellBucket>,
  byFailureKind: {} as Record<string, number>,
  byCode: {} as Record<string, number>,
};

/** 将工具历史 failureKind 归并到统一 ShellFailureKind（未知扩展归 tool_error） */
export function toShellFailureKind(value: string): ShellFailureKind {
  if (
    value === 'success' ||
    value === 'safety_blocked' ||
    value === 'sandbox_integrity_blocked' ||
    value === 'permission_denied' ||
    value === 'env_unavailable' ||
    value === 'not_found' ||
    value === 'tool_error' ||
    value === 'timeout' ||
    value === SHELL_STATUS_ABORTED ||
    value === 'expected_nonzero_exit'
  ) {
    return value;
  }
  return 'tool_error';
}

export function recordShellExecution(event: ShellDiagnosticEvent): void {
  state.total += 1;
  const shellBucket = (state.byShell[event.shell] ??= {
    total: 0,
    success: 0,
    error: 0,
    aborted: 0,
    timeout: 0,
    durationMs: 0,
  });
  shellBucket.total += 1;
  shellBucket.durationMs += event.durationMs;
  if (event.status === 'success') {
    state.success += 1;
    shellBucket.success += 1;
  } else if (event.status === SHELL_STATUS_ABORTED) {
    state.aborted += 1;
    shellBucket.aborted += 1;
  } else if (event.status === 'timeout') {
    state.timeout += 1;
    shellBucket.timeout += 1;
  } else {
    // auth/安全/环境/工具错误均计入错误；aborted 绝不混入
    state.toolErrors += 1;
    shellBucket.error += 1;
  }
  state.byFailureKind[event.failureKind] =
    (state.byFailureKind[event.failureKind] ?? 0) + 1;
  if (event.code) {
    state.byCode[event.code] = (state.byCode[event.code] ?? 0) + 1;
  }
}

export function recordShellDiagnostic(event: ShellDiagnosticEvent): void {
  recordShellExecution(event);
}

export function getShellDiagnostics(): ShellDiagnosticsSnapshot {
  return {
    total: state.total,
    toolErrors: state.toolErrors,
    aborted: state.aborted,
    timeout: state.timeout,
    success: state.success,
    byShell: Object.fromEntries(
      Object.entries(state.byShell).map(([key, value]) => [key, { ...value }])
    ),
    byFailureKind: { ...state.byFailureKind },
    byCode: { ...state.byCode },
  };
}

export function resetShellDiagnosticsForTest(): void {
  state.total = 0;
  state.toolErrors = 0;
  state.aborted = 0;
  state.timeout = 0;
  state.success = 0;
  state.byShell = {};
  state.byFailureKind = {};
  state.byCode = {};
}

export const resetShellDiagnostics = resetShellDiagnosticsForTest;
