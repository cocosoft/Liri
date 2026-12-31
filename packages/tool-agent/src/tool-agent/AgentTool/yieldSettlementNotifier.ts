/**
 * 子代理批次结算通知 — `AgentTool` 的结算发送点（B1/O1-3）
 *
 * 覆盖**所有会把 run 带出工具调用生命周期的路径**：
 * - 并行批次（`Promise.allSettled` 全部收口后）；
 * - 后台任务（`run_in_background`，工具已返回但 run 仍在跑，结算发生在回调中）。
 *
 * 遗漏任一路径 ⇒ 该路径上的 yield 等待永不收敛（结算通知是该等待唯一的恢复触发源）。
 * 无会话上下文（无父会话可恢复）时静默跳过。
 *
 * **M-5（2026-09-22）收敛**：不再由各结算点手工调用 —— 通知的唯一触发点是
 * `AgentTool.settleRun()`（见其注释）。`sessionId` 由 `settleRun` 从台账归属取得，
 * 不再依赖调用方传 `ToolUseContext`。
 *
 * 2026-12-10（S5 期 7 / R04-001）：自 `AgentTool.ts` 抽出（宿主超 2000 行上限）；
 * 行为逐字不变，chat 支撑能力（yield 结算台账 / 投递）经 `ChatSupportPort` 注入。
 */

import { getLogger } from '@openliri/infra/monitoring';
import {
  getChatSupportPort,
  type ChatSettlementOutboxLike,
} from '@openliri/service/ports/chatSupportPort';

const logger = getLogger('tools:agentTool');

export async function notifyYieldSettlement(sessionId?: string): Promise<void> {
  if (!sessionId) return;
  // #2762：普通同步 agent 完成时父会话没有 yield 等待登记 ⇒ 不入 outbox、不投递、不产生 warn
  try {
    const port = getChatSupportPort();
    if (
      typeof port.hasYieldWaiting === 'function' &&
      !port.hasYieldWaiting(sessionId)
    ) {
      logger.debug('yield 结算跳过：会话无 yield 等待登记', { sessionId });
      return;
    }
  } catch {
    // @ignore-catch — 探测失败继续原投递路径（可观测性 < 功能可用性）
  }
  const endedAt = Date.now();

  // O8（B5）：**先落台账再投递** —— 进程若在"已结算 → 已恢复"之间崩溃，
  // 结算信号不会丢（回放路径可据 `pending/attempting` 行续投）。
  // claim 后进入 `attempting`：语义为"已发出、对端可能已收到"⇒ 重放须带 `restored` 标记。
  let deliveryId: number | null = null;
  let outbox: ChatSettlementOutboxLike | null = null;
  let claimed = false;
  try {
    outbox = getChatSupportPort().getSettlementOutbox();
    if (!outbox) throw new Error('结算台账不可用（未初始化）');
    deliveryId = await outbox.enqueue({ sessionId, endedAt });
    await outbox.claim(deliveryId);
    claimed = true;
  } catch (err) {
    // @ignore-catch — 台账不可用不得阻断投递本身（可观测性 < 功能可用性）
    logger.warn('结算信号落台账失败（继续投递）', {
      sessionId,
      error: String(err),
    });
  }

  // O8③：以**监听器的 ack** 作为投递凭证（`handleYieldSettlement` 的 true = 会话确实被恢复）
  const delivered = await getChatSupportPort().notifyYieldSettled({
    sessionId,
    endedAt,
  });

  // #2387：仅对成功 claim 的 delivery 回写状态，claim 失败保持 pending 可回放
  if (outbox && deliveryId !== null && claimed) {
    try {
      if (delivered) {
        await outbox.markDelivered(deliveryId);
      } else {
        // 未获 ack（无等待登记 / 判定不可恢复）⇒ `failed`：留待回放，直至超上限转 `dropped`
        await outbox.markFailed(deliveryId, '未获监听器 ack');
      }
    } catch (err) {
      // @ignore-catch — 台账回写失败不影响投递结果本身
      logger.warn('结算台账回写失败', { sessionId, error: String(err) });
    }
  }
}
