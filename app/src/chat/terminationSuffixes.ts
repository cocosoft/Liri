// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 终止收尾文案的独立片段（2026-12-10 从 `terminationOutput.ts` 外移，控制宿主文件行数）
 *
 * 行为逐字不变；仅把 `budget_exhausted` 三态文案与 `timeout` 文案搬到独立模块，
 * 让 `terminationOutput.ts` 回到 800 行健康度阈值以内（R04 健康度口径）。
 */

/**
 * `budget_exhausted` 的**按事实区分三态**文案。
 *
 * 2026-10-16（台账 `BUDGET-EXHAUSTED-TERMINATION-COPY`）：此前两种语义完全不同的耗尽共用
 * 一句「已达到本轮 token 预算上限，工具链提前终止」，实测用户据此反复追问"为什么还会提前终止"：
 *   · `loop`  = **上下文窗口**预算：不可放行续跑 ⇒ 文案点明"窗口"并给可执行出路；
 *   · `daily` + 已挂起：如实告诉用户"进度已保存 + 放行后自动续跑"；
 *   · `daily` + 未挂起：给"放行后重发本条消息"的出路。
 * 兜底（无事实记录）保留原句，保证其它入口零回归。
 */
export function budgetExhaustedSuffix(input: {
  lastBudgetExhausted?: { kind: 'loop' | 'daily'; suspended: boolean };
}): string {
  const b = input.lastBudgetExhausted;
  if (b?.kind === 'daily' && b.suspended) {
    return (
      `\n\n⏸ 今日预算已用完 —— **本轮进度已保存**：在「用量中心 → 日限额」放行` +
      `（临时提额 / 今日解除）后，本会话会**自动从这里续跑**，无需重发消息。`
    );
  }
  if (b?.kind === 'daily') {
    return (
      `\n\n⚠️ 今日预算已用完，本轮提前收尾（本次未能保存续跑点）。` +
      `请在「用量中心 → 日限额」放行（临时提额 / 今日解除）后**重发本条消息**继续。`
    );
  }
  if (b?.kind === 'loop') {
    return (
      `\n\n⚠️ 本轮上下文已接近模型窗口上限，为避免超出窗口，工具链提前收尾。` +
      `**发送新消息即可继续**（新一轮会重新计算上下文占用）；` +
      `若经常撞线，建议改用上下文窗口更大的模型。`
    );
  }
  return `\n\n⚠️ 已达到本轮 token 预算上限，工具链提前终止。`;
}

/**
 * `timeout` 的收尾提示：会话级总时长上限 + 如实交代被丢弃的工具调用数
 * （二期 F2-2，2026-09-23 修复计划 §六）。
 */
export function timeoutSuffix(input: {
  droppedToolCallsAtStop: number;
  maxTotalDurationMs: number;
}): string {
  const dropped = input.droppedToolCallsAtStop;
  return (
    `\n\n⚠️ 本轮已达会话总时长上限（${Math.round(input.maxTotalDurationMs / 60000)} 分钟），已停止继续执行。` +
    (dropped > 0 ? `另有 ${dropped} 个已生成但未执行的工具调用随之作废。` : '')
  );
}
