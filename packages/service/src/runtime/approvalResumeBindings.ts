/**
 * 审批续跑绑定队列（2026-12-21，从 `inboxApproval.ts` 外移以控制单文件行数）。
 *
 * 由「单槽 Map」改为**按会话队列**：同一会话短时间内连续批准多张卡时，后到的绑定
 * 不会覆盖先到的（先到的调用将失去 turn/toolCallId/inboxId 绑定而被 fail-fast）。
 * 消费时合并队列：同回合取首个非空字段，回合冲突时保留最先入队的绑定并留痕。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { InboxItem } from './InboxManager.js';

const logger = getLogger('runtime:inboxApproval');

export type ApprovalResumeBinding = {
  inboxId?: string;
  toolCallId?: string;
  turn?: number;
};

const pendingResumeBindings = new Map<string, ApprovalResumeBinding[]>();

export function bindingFromInboxItem(
  item: Pick<InboxItem, 'id' | 'metadata'>
): ApprovalResumeBinding | undefined {
  const meta = (item.metadata ?? {}) as Record<string, unknown>;
  const toolCallId =
    typeof meta.toolCallId === 'string' && meta.toolCallId
      ? meta.toolCallId
      : undefined;
  const turn =
    typeof meta.turn === 'number' && meta.turn > 0 ? meta.turn : undefined;
  if (!toolCallId && !turn) return undefined;
  return {
    inboxId: item.id,
    ...(toolCallId ? { toolCallId } : {}),
    ...(turn ? { turn } : {}),
  };
}

export function enqueueResumeBinding(
  sessionId: string,
  binding: ApprovalResumeBinding
): void {
  const queue = pendingResumeBindings.get(sessionId) ?? [];
  queue.push(binding);
  pendingResumeBindings.set(sessionId, queue);
}

export function takeResumeBinding(
  sessionId: string
): ApprovalResumeBinding | undefined {
  const queue = pendingResumeBindings.get(sessionId);
  pendingResumeBindings.delete(sessionId);
  if (!queue || queue.length === 0) return undefined;
  if (queue.length === 1) return queue[0];
  const merged: ApprovalResumeBinding = {};
  for (const binding of queue) {
    if (!merged.inboxId && binding.inboxId) merged.inboxId = binding.inboxId;
    if (!merged.toolCallId && binding.toolCallId) {
      merged.toolCallId = binding.toolCallId;
    }
    if (merged.turn === undefined && binding.turn !== undefined) {
      merged.turn = binding.turn;
    }
  }
  const distinctTurns = new Set(
    queue.map((b) => b.turn).filter((t): t is number => typeof t === 'number')
  );
  if (distinctTurns.size > 1) {
    logger.warn('审批续跑绑定队列含多个回合，保留首个绑定', {
      sessionId,
      turns: [...distinctTurns],
    });
  }
  return merged;
}

export function clearResumeBindings(sessionId: string): void {
  pendingResumeBindings.delete(sessionId);
}
