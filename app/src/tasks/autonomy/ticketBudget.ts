/**
 * Ticket 用量累计（P34 收尾，2026-11-02）
 *
 * 方案：`dev_docs/20261102/Liri常驻自主执行升级方案-20261102.md` §5 P34/P35。
 *
 * 为什么单独成模块：同一个 Ticket 可能被**多次执行**（重试 / 唤醒 / 新 Assignment），
 * `budgetUsedTokens` / `costTokens` / `budgetUsedUsd` 必须**累加**而不是被最后一轮覆盖 ——
 * 两个写入点（cron `onJobEnd`、`ticketRunConsumer`）共用本函数，避免各写一套口径（CS01）。
 *
 * 口径（2026-11-29 裁定 A）：票据 USD = **执行期实际计费之和** —— 每轮把执行器拿到的
 * 本轮成本（cron = `UsageTracker` 的 `addCost` 结果；消费器 = `onUsage.estimatedCostUsd`）
 * 累加进 `budgetUsedUsd`；价格调整**不回溯重算**历史轮次。
 * 诚实边界：没有成本事实（缺失 / 非有限 / ≤0）⇒ **不写** `budgetUsedUsd`，不臆造。
 */

/** 累计后的字段（无新增用量 ⇒ 空对象，调用方据此决定是否写） */
export interface TicketUsagePatch {
  /** 仅在 token 用量有效时出现（避免只写一半） */
  budgetUsedTokens?: number;
  costTokens?: number;
  /** 仅在本轮有成本事实（有限且 >0）时出现 */
  budgetUsedUsd?: number;
}

function finiteOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 把本轮用量计入 Ticket 的累计用量。
 *
 * @param existing Ticket 当前记录（`data` 视图）
 * @param tokens 本轮 tokens（≤0 / 非有限 ⇒ 不写 token 字段）
 * @param costUsd 本轮实际计费（缺失 / ≤0 / 非有限 ⇒ 不写 `budgetUsedUsd`）
 */
export function accumulateTicketUsage(
  existing: Record<string, unknown>,
  tokens: number,
  costUsd?: number
): TicketUsagePatch | undefined {
  const hasTokens = Number.isFinite(tokens) && tokens > 0;
  const hasCost =
    typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd > 0;
  if (!hasTokens && !hasCost) return undefined;

  const patch: TicketUsagePatch = {};
  if (hasTokens) {
    patch.budgetUsedTokens = finiteOrZero(existing.budgetUsedTokens) + tokens;
    patch.costTokens = finiteOrZero(existing.costTokens) + tokens;
  }
  if (hasCost) {
    patch.budgetUsedUsd = finiteOrZero(existing.budgetUsedUsd) + costUsd;
  }
  return patch;
}
