/**
 * 审批落定/过期的判定辅助（2026-12-21，从 `inboxApproval.ts` 外移以控制单文件行数）。
 *
 * - `emitApprovalExpiryDenyAudit`：超时过期按既有 fail-closed 口径记「拒绝」审计；
 * - `shouldTriggerChatResumeAfterResolution`：落定后是否触发聊天续跑的集中判定。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { APPROVAL_REPLY_TO_DECISION } from '@openliri/infra/permission';
import type { InboxItem } from './InboxManager.js';

const logger = getLogger('runtime:inboxApproval');

const APPROVAL_REPLY_WORDS = new Set(
  Object.keys(APPROVAL_REPLY_TO_DECISION)
);

function isApprovalReply(reply: string, selectedOption?: string): boolean {
  return (
    APPROVAL_REPLY_WORDS.has(reply) ||
    (selectedOption !== undefined && APPROVAL_REPLY_WORDS.has(selectedOption))
  );
}

/** 超时过期：审批四段 ③ decided 记 `deny` / `by: 'timeout'`（失败不影响过期收口） */
export async function emitApprovalExpiryDenyAudit(
  item: InboxItem
): Promise<void> {
  const metadata = item.metadata ?? {};
  const approvalId =
    typeof metadata.approvalId === 'string' ? metadata.approvalId : undefined;
  if (!approvalId || !item.sessionId) return;
  try {
    const { emitApprovalAudit } = await import('@openliri/infra/permission');
    emitApprovalAudit(item.sessionId, {
      stage: 'decided',
      approvalId,
      decision: 'deny',
      by: 'timeout',
    });
  } catch (e) {
    logger.warn('审批超时拒绝审计打点失败（不影响过期收口）', {
      sessionId: item.sessionId,
      approvalId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** 本次审批落定后是否应触发聊天续跑（集中到放行缓存/审计/状态收回之后判定） */
export function shouldTriggerChatResumeAfterResolution(
  current: InboxItem,
  reply: string,
  selectedOption?: string
): boolean {
  if (current.type !== 'approval' || current.source !== 'permission') {
    return false;
  }
  if (!current.sessionId) return false;
  if (typeof current.metadata?.pdcaTaskId === 'string') return false;
  // PTC 子调用审批等待（opt-in）：由 code_run 运行中的子调用轮询放行缓存继续，
  // 不触发会话续跑（避免与原回合在飞互斥/状态收口冲突）。
  if (current.metadata?.ptcSubcall === true) return false;
  if (current.metadata?.kind === 'workspace-scope') {
    return isApprovalReply(reply, selectedOption);
  }
  return (
    isApprovalReply(reply, selectedOption) ||
    reply === 'deny' ||
    selectedOption === 'deny'
  );
}
