/**
 * approvalSuspension —— 审批「调用级挂起」的快照写入（INV-EC-C3 / S2-b-1 步骤2，2026-11-30）
 *
 * **职责（单一：判定本轮是否在等审批，并在开关开启时保存快照）**：
 * 从 `ReActToolLoop` 外移（该文件已 1999 行，R04-001 上限 2000 ⇒ 不允许净增）。
 *
 * **形状提醒（续跑侧必须遵守）**：保存时 `loopState.messages` 已被
 * `buildToolRoundMessages` 回填（含待审批调用的**占位结果**）⇒ 命中复用前必须按
 * `pendingCallIds` 校验消息形状，不一致即 miss（否则会重复执行工具）。
 *
 * 开关关（默认）⇒ 只计算布尔、不保存任何数组（零行为、零内存驻留）。
 */
import { feature } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import type { ChatMessage } from '@modules/ai';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import { getSessionSuspensionRegistry } from './SessionSuspensionRegistry';

const logger = getLogger('chat:approvalSuspension');

/** 只读取 `loopState` 的两个字段（避免把整个 loop 实例暴露给本模块） */
interface LoopStateLike {
  messages: readonly Record<string, unknown>[];
  toolTurnCount: number;
}

/**
 * @returns 本轮是否存在「已提交审批、等待用户批准」的调用（= `ActResult.awaitingApproval`）
 */
export function saveApprovalSuspensionSnapshot(
  sessionId: string,
  loopState: LoopStateLike,
  toolCallSeqMap: Map<string, number> | undefined,
  processedResults: Array<{
    normalizedToolCall: ToolCall;
    result: ToolResult;
  }>
): boolean {
  const pendingCallIds = processedResults
    .filter(
      (pr) =>
        (pr.result as { result?: { pendingApproval?: unknown } })?.result
          ?.pendingApproval === true
    )
    .map((pr) => pr.normalizedToolCall.id);
  if (pendingCallIds.length === 0) return false;

  // 开关关 ⇒ 只回报"在等审批"，不保存（避免长会话内存驻留）
  if (!feature('APPROVAL_CALL_SUSPEND')) return true;

  try {
    const outcome = getSessionSuspensionRegistry().save({
      sessionId,
      suspendedAtCallSeq: toolCallSeqMap?.get(pendingCallIds[0]) ?? 0,
      pendingCallIds,
      // 浅拷贝数组：快照与后续 loop 演化解耦
      apiMessages: [...loopState.messages] as unknown as ChatMessage[],
      toolTurnCount: loopState.toolTurnCount,
      createdAt: Date.now(),
    });
    logger.info('chat:approval_suspension_saved', {
      sessionId,
      pendingCallIds,
      replaced: outcome.replaced,
      evicted: outcome.evicted.length,
    });
  } catch (e) {
    // @ignore-catch —— 快照属优化面；失败不得影响审批收尾（CS03）
    logger.warn('chat:approval_suspension_save_failed', {
      sessionId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return true;
}
