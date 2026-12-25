/** 2026-12-26（DSH recovery card）：恢复候选决策文案 */
export function describeRecoveryDecision(decision: {
  action: "resume" | "ask" | "skip";
  reason: string;
}): string {
  if (decision.action === "resume") return "可自动恢复";
  if (decision.action === "skip") {
    if (decision.reason === "pending-approval") return "等待审批，暂不恢复";
    if (decision.reason === "settled") return "已标记收尾";
    return "跳过自动恢复";
  }
  if (decision.reason === "ask-policy") return "策略要求人工确认";
  if (decision.reason === "crash-loop") return "连续失败，需人工确认";
  return "需人工确认";
}
