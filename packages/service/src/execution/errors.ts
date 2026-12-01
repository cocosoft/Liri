/**
 * Execution 生命周期 —— 错误类型出口
 *
 * 2026-12-01（packages 独立化 P2）：实现已下沉 `@openliri/infra/errors/executionAborted`，
 * 使 `packages/channels` 能与 service 使用**同一个类对象**（`instanceof` 语义不变）。
 * 本文件保留原出口 `@openliri/service/execution`，消费者零改动。
 */
export {
  ExecutionAbortedError,
  StaleExecutionError,
  isExecutionAbortedError,
} from '@openliri/infra/error/executionAborted';
