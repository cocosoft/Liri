/**
 * 执行中止原因（闭集），2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/execution/types.ts`：`ExecutionAbortedError` 需要它，
 * 而该错误类已下沉 `@openliri/infra`（service / channels 共用同一类对象，`instanceof` 语义不变）。
 * service 侧按原路径再导出，消费者零改动。
 */

export const ABORT_REASONS = [
  /** 活动心跳超时（连续无 chunk 超过阈值） */
  'INACTIVITY_TIMEOUT',
  /** 用户显式取消 */
  'USER_CANCEL',
  /** 被新执行顶替（generation fencing） */
  'SUPERSEDED',
  /** 进程/服务关闭 */
  'SHUTDOWN',
  /**
   * U-05（2026-10-17）：渠道收到交互提问但无回答能力 ⇒ fail-closed 中止。
   * 与"空转超时"区分：这不是故障，而是明确的"当前入口不支持"。
   */
  'CHANNEL_INTERACTION_UNSUPPORTED',
] as const;

export type AbortReason = (typeof ABORT_REASONS)[number];
