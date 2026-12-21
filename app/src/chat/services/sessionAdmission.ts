/**
 * 会话准入闸门（2026-12-21）：审批等待是**真实的会话级闸门**，不只是 UI 状态。
 *
 * 背景（用户反馈）：审批卡挂在消息流里，但后台仍会自动续跑/唤醒，前后端状态不一致；
 * 审批卡等待期间，任何后台入口（系统续跑、自唤醒、计划续跑、持久化恢复）都不得
 * 开启新回合，也不得把旧挂起轮/审批卡当成"可取代"而作废。
 *
 * 口径：
 * - 用户输入（`user_input`）与审批后续跑（`approval_resume`）始终准入；
 * - 其余后台来源在看到**同会话仍有 pending 审批卡**时拒绝准入（fail-closed：
 *   收件箱查询失败按"仍有待审批"处理，避免后台在未知状态下抢跑）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { TRANSIENT_AWAITING_APPROVAL } from './ToolExecutionService';

const logger = getLogger('chat:sessionAdmission');

export type SessionAdmissionSource =
  | 'user_input'
  | 'approval_resume'
  | 'system_resume'
  | 'self_wake'
  | 'plan_resume'
  | 'background';

export interface SessionAdmissionResult {
  admissible: boolean;
  source: SessionAdmissionSource;
  pendingApprovals: number;
  reason?: typeof TRANSIENT_AWAITING_APPROVAL;
}

const ALWAYS_ADMISSIBLE: ReadonlySet<SessionAdmissionSource> = new Set([
  'user_input',
  'approval_resume',
]);

/** 该来源是否属于"后台自动进入"（需要经过审批等待闸门） */
export function isBackgroundAdmissionSource(
  source: SessionAdmissionSource
): boolean {
  return !ALWAYS_ADMISSIBLE.has(source);
}

/**
 * 从内部入口的 `options.metadata` 归类来源（结构化字段，禁止文案匹配 — CS02）。
 */
export function admissionSourceFromMetadata(
  metadata?: Record<string, unknown>
): SessionAdmissionSource {
  if (!metadata) return 'user_input';
  if (
    metadata['selfWakeKind'] !== undefined ||
    metadata['selfWakeReason'] !== undefined ||
    metadata['yieldReason'] !== undefined
  ) {
    return 'self_wake';
  }
  if (metadata['planResume'] === true) return 'plan_resume';
  if (metadata['systemResume'] === true) return 'system_resume';
  if (metadata['approvalResume'] === true) return 'approval_resume';
  return 'user_input';
}

/** 查询同会话仍处于 pending 的收件箱项数量（查询失败按 fail-closed 返回 1） */
export async function countPendingInboxItems(
  sessionId: string
): Promise<number> {
  try {
    const { inboxManager, INBOX_STATUS_PENDING } =
      await import('@openliri/service/runtime/InboxManager');
    const { total } = await inboxManager.list({
      sessionId,
      status: INBOX_STATUS_PENDING,
      limit: 1,
    });
    return typeof total === 'number' && total > 0 ? total : 0;
  } catch (e) {
    logger.warn('会话准入：查询待审批卡失败（按仍有待审批处理）', {
      sessionId,
      error: e instanceof Error ? e.message : String(e),
    });
    return 1;
  }
}

/** 判定某来源此刻能否进入该会话（只读，不写任何状态） */
export async function inspectSessionAdmission(
  sessionId: string | undefined,
  source: SessionAdmissionSource
): Promise<SessionAdmissionResult> {
  if (!sessionId || !isBackgroundAdmissionSource(source)) {
    return { admissible: true, source, pendingApprovals: 0 };
  }
  const pendingApprovals = await countPendingInboxItems(sessionId);
  if (pendingApprovals > 0) {
    return {
      admissible: false,
      source,
      pendingApprovals,
      reason: TRANSIENT_AWAITING_APPROVAL,
    };
  }
  return { admissible: true, source, pendingApprovals: 0 };
}

/**
 * 准入门禁：后台来源在有待审批卡时抛 `SESSION_AWAITING_APPROVAL` 错误，
 * 由调用方决定是提示、跳过还是透传（用户输入不受影响）。
 */
export async function assertSessionAdmissible(
  sessionId: string | undefined,
  source: SessionAdmissionSource
): Promise<SessionAdmissionResult> {
  const result = await inspectSessionAdmission(sessionId, source);
  if (!result.admissible) {
    const err = new Error(
      `会话正在等待审批（${result.pendingApprovals} 张待审批卡），已跳过本次自动进入`
    ) as Error & { code?: string; pendingApprovals?: number };
    err.code = 'SESSION_AWAITING_APPROVAL';
    err.pendingApprovals = result.pendingApprovals;
    throw err;
  }
  return result;
}
