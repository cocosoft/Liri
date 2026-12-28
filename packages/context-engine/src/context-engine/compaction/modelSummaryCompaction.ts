// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * modelSummaryCompaction —— 模型提供交接摘要时的确定性折叠（P0-2，2026-12-28 / issue #1817）
 *
 * 从 `CompactionOrchestrator` 抽出（保持主文件 ≤ 2000 行 R04-001）：
 * 保留头部连续 system 消息；其余历史折叠为一条带 id/metadata 的 user 摘要消息
 * （`deriveCompactionFold` 以「新增且无 lastEventSeq + 有 id」识别摘要产物）。
 * 摘要必须显著缩小上下文（与压缩决策同一估值器），否则 `applied:false`。
 */
import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import { estimateMessagesTokens } from '@openliri/token-budget/tokenizer/TokenEstimator';
import { getLogger } from '@openliri/infra/monitoring';
import type { CompactionOutcome } from './compactionOutcome';
import { ensureTrailingUserMessage } from './toolPairIntegrity';

const logger = getLogger('context:compaction:model-summary');

export function applyModelSummaryCompaction(
  messages: ChatMessage[],
  summary: string
): CompactionOutcome {
  let headIdx = 0;
  while (headIdx < messages.length && messages[headIdx].role === 'system') {
    headIdx++;
  }
  const headMessages = messages.slice(0, headIdx);
  const summaryMessage = {
    id: `compaction-summary-${Date.now()}`,
    metadata: { compactionSummary: true },
    role: 'user',
    content: summary,
  } as ChatMessage;
  const compacted = ensureTrailingUserMessage([
    ...headMessages,
    summaryMessage,
  ]);
  const beforeTokens = estimateMessagesTokens(messages);
  const afterTokens = estimateMessagesTokens(compacted);
  if (afterTokens >= beforeTokens) {
    logger.warn('compaction:model_summary_no_reduction', {
      beforeTokens,
      afterTokens,
      summaryChars: summary.length,
    });
    return { messages, applied: false };
  }
  return { messages: compacted, applied: true };
}
