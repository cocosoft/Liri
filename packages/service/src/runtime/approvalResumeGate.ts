/**
 * 审批续跑「待启动 / 在飞」登记（2026-12-21）。
 *
 * 审批回复落地后 `inbox` 状态先变为 `replied`，续跑要等原回合空闲（`waitForSessionIdle`）
 * 后才真正进入 `resumeStream`。这段窗口内若前端加载会话触发孤儿审批收割器，收割器会把
 * 刚回复的审批占位判成「批准后未续跑」，抢先写假终态并关闭回合
 * （真机 `session_mxwgk0nxb19b04f959`：replied 后 ~0.5s 内被收割，随后真实续跑才开始）。
 *
 * app 层的 `turnEndRegistry.isSessionResuming` 只覆盖 `resumeStream` 已进入后的阶段；
 * 本登记覆盖从触发续跑（`runResumeOnce` 入口）到续跑结束的完整窗口，供收割器跳过。
 */

const pendingResumeSessions = new Set<string>();

/** 标记该会话即将/正在审批续跑 */
export function markApprovalResumePending(sessionId: string): void {
  if (sessionId) pendingResumeSessions.add(sessionId);
}

/** 续跑结束（任意出口）⇒ 摘除标记 */
export function clearApprovalResumePending(sessionId: string): void {
  pendingResumeSessions.delete(sessionId);
}

/** 该会话是否有即将/正在进行的审批续跑 */
export function isApprovalResumePending(sessionId: string): boolean {
  return pendingResumeSessions.has(sessionId);
}
