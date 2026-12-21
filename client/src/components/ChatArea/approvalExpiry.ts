/**
 * 审批过期倒计时计算（2026-12-21）：审批停靠栏 / 全局面板共用。
 *
 * `expiresAt` 由后端按 `permission.approvalTtlMs`（工作区申请为 24h）计算，
 * 前端只做展示换算，不自行猜测默认 TTL。
 */
export interface ApprovalExpiryView {
  expired: boolean;
  /** 剩余分钟数（向上取整，最小 0） */
  minutes: number;
}

export function approvalExpiryView(
  expiresAt: number | undefined,
  now: number = Date.now(),
): ApprovalExpiryView | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const remainingMs = expiresAt - now;
  return {
    expired: remainingMs <= 0,
    minutes: Math.max(0, Math.ceil(remainingMs / 60_000)),
  };
}
