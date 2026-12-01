/**
 * 执行生命周期错误类（下沉到 infra，2026-12-01 packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/execution/errors.ts`：`ExecutionAbortedError` 由 service 抛出、
 * 由 `packages/channels` 捕获并做 `instanceof` 判定 —— 两个包都需要**同一个类对象**，
 * 否则会误判。放在 infra（两者共同下界）后，service 侧再导出，类身份不变。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/kernel';
import type { AbortReason } from '@shared/types/abort-reason';

/**
 * 陈旧执行错误：执行已被顶替/取消/释放（fencing 失败）。
 *
 * 由 `ExecutionLease.assertCurrent()` 与 `ExecutionManager` 的完成/失败路径抛出，
 * 防止"晚到完成"（late completion）改写新执行的 session 状态。
 */
export class StaleExecutionError extends AppError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(
      message,
      ErrorCategory.EXECUTION,
      ErrorSeverity.MEDIUM,
      'EXEC_STALE',
      context
    );
    this.name = 'StaleExecutionError';
  }
}

/**
 * 执行中止错误：携带**类型化** `reason`（PR2）。
 *
 * 消费者（如渠道 Router）按 `reason` 判定中止类型，**禁止**再用
 * `error.message.includes('超时…')` 式文案匹配（CS02）。
 */
export class ExecutionAbortedError extends AppError {
  constructor(
    public readonly reason: AbortReason,
    message: string,
    context?: Record<string, unknown>
  ) {
    super(
      message,
      ErrorCategory.EXECUTION,
      ErrorSeverity.MEDIUM,
      'EXEC_ABORTED',
      context
    );
    this.name = 'ExecutionAbortedError';
  }
}

/** 类型守卫：是否为携带原因的 ExecutionAbortedError */
export function isExecutionAbortedError(
  error: unknown
): error is ExecutionAbortedError {
  return error instanceof ExecutionAbortedError;
}
