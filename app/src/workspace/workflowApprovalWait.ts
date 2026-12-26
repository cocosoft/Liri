/**
 * 工作流步骤「同 run 审批等待」：步骤命中权限 ask 且审批卡已提交时，轮询卡状态直到
 * 批准/拒绝/过期/取消；批准后由 Provider 重试同一步工具（依赖权限层放行缓存命中）。
 *
 * 卡片由权限层按 stepContext.metadata.ptcSubcall=true 标记为「就地等待」，
 * 审批落定不会触发会话续跑（与 PTC 子调用等待同一抑制口径）。
 */
import { APPROVAL_REPLY_TO_DECISION } from '@openliri/infra/permission';
import {
  inboxManager,
  INBOX_STATUS_DISMISSED,
  INBOX_STATUS_EXPIRED,
  INBOX_STATUS_REPLIED,
  resolveApprovalTtlMs,
} from '@openliri/service/runtime/InboxManager';

export type WorkflowApprovalResolution =
  | 'approved'
  | 'denied'
  | 'expired'
  | 'cancelled';

export interface WorkflowApprovalWaiter {
  waitForResolution(
    inboxId: string,
    signal?: AbortSignal
  ): Promise<WorkflowApprovalResolution>;
}

const approvalPollMs = 100;

async function expireCard(inboxId: string): Promise<void> {
  try {
    await inboxManager.expireByIds([inboxId]);
  } catch {
    // @ignore-catch — 过期清理失败不影响主流程（卡片随后按 TTL 过期）
  }
}

export function createWorkflowApprovalWaiter(): WorkflowApprovalWaiter {
  return {
    async waitForResolution(inboxId, signal) {
      const deadline = Date.now() + resolveApprovalTtlMs();
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          await expireCard(inboxId);
          return 'cancelled';
        }
        const item = await inboxManager.get(inboxId);
        if (!item) return 'expired';
        if (item.status === INBOX_STATUS_REPLIED) {
          return item.reply && item.reply in APPROVAL_REPLY_TO_DECISION
            ? 'approved'
            : 'denied';
        }
        if (
          item.status === INBOX_STATUS_EXPIRED ||
          item.status === INBOX_STATUS_DISMISSED
        ) {
          return 'expired';
        }
        await new Promise<void>((resolve) =>
          setTimeout(resolve, approvalPollMs)
        );
      }
      await expireCard(inboxId);
      return 'expired';
    },
  };
}
