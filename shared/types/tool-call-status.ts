/**
 * 工具调用状态（**唯一事实源**），2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/execution/types.ts`：`ChatStreamChunk.toolCall.status` 需要它，
 * 而流式契约要下沉 `shared/`（channels / service / app 共用），shared 不能反向依赖 service。
 * 转移规则（`TOOL_CALL_TRANSITIONS` / `canTransitionToolCall`）仍留在 service —— 那是行为，
 * 不是数据契约。service 侧按原路径**再导出**，消费者与 `stateMachineCatalog` 锚点零改动。
 */

export const TOOL_CALL_STATUSES = [
  /** 已开始、未结算（`recordToolCall` 落盘；`:404`/`:429`） */
  'running',
  /** 结算：成功 */
  'completed',
  /** 结算：失败（携 `error`） */
  'failed',
  /** 恢复期结算：副作用是否发生**不可知**（P0-4） */
  'unknown',
] as const;

export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[number];
