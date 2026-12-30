/**
 * Tier3 迭代折叠切批纯函数（从 CompactionOrchestrator 外移，控制单文件行数）。
 */
import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import { estimateMessagesTokens } from '@openliri/token-budget/tokenizer/TokenEstimator';
import { completeTrailingToolPairs } from './toolPairIntegrity';

/**
 * R1（2026-09-16）：从旧→新的待折叠消息流取出**最早的一小批**——累积到接近 budgetTokens 即封批，
 * 单条超大消息不被打散（自成一批，保证折叠批内 tool 配对尽可能完整）。
 * @param pool 待折叠消息（旧→新）
 * @returns 最早一批 batch 与剩余 rest（旧→新）
 */
export function extractEarliestBatch(
  pool: ChatMessage[],
  budgetTokens: number
): { batch: ChatMessage[]; rest: ChatMessage[] } {
  const batch: ChatMessage[] = [];
  let batchTokens = 0;
  for (let i = 0; i < pool.length; i++) {
    const t = estimateMessagesTokens([pool[i]]);
    if (batch.length > 0 && batchTokens + t > budgetTokens) {
      // R6（2026-09-21）：**切点不得落在 tool_call 与其结果之间**。
      // 修复前直接 `return { batch, rest: pool.slice(i) }` ⇒ 批尾可能是带 `tool_calls`
      // 的 assistant 而结果留在 rest ⇒ 折叠请求出现悬空 tool_calls ⇒ 上游 400 ⇒
      // Tier3 全批失败、压缩 `applied:false`（真机连续 13 次）。
      // 此处向前吃齐配对结果（宁可略超预算），保语义完整性。
      const aligned = completeTrailingToolPairs(batch, pool.slice(i));
      return { batch: aligned.batch, rest: aligned.rest };
    }
    batch.push(pool[i]);
    batchTokens += t;
  }
  return { batch, rest: [] };
}
