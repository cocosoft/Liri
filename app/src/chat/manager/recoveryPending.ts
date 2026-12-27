/**
 * 启动期挂起提问重建与结算（P2 切片 17 / issue #1570 自 recovery.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events.js';

const logger = getLogger('chat:manager');
const PENDING_SCAN_WINDOW = 2000;

export interface PendingRecoveryHost {
  kernelRecovery?: {
    readRecentSessionEvents?: (
      sessionId: string,
      options: { types?: Array<LiriEvent['type']>; window: number }
    ) => Promise<LiriEvent[]>;
    appendEventChecked?: (
      sessionId: string,
      event: LiriEvent
    ) => Promise<{
      ok: boolean;
      reason?: string;
      tailSeq: number;
      correctedSeq?: number;
    }>;
  };
  getOrCreateEventLog(sessionId: string): EventLogStorage;
  appendEventChecked?: (
    sessionId: string,
    event: LiriEvent
  ) => Promise<{
    ok: boolean;
    reason?: string;
    tailSeq: number;
    correctedSeq?: number;
  }>;
}
import {
  type EventLogStorage,
  type PendingRecoveryStats,
} from '@modules/session';
import { handleError } from '@openliri/infra/error';
import {
  listNegotiationSessionIds,
  loadNegotiationState,
  clearPendingState,
  hasPendingRestoration,
} from '../services/NegotiationState.js';
import {
  projectPendingSuspensions,
  planSuspensionSettlement,
  SUSPENSION_SETTLED_STATUS_TYPE,
  type PendingSuspension,
} from '../services/pendingSuspensions.js';

/**
 * A1 T3/T4（2026-10-05）：**挂起提问重建 + fail-closed 结算**（启动期）。
 *
 * 事实源 = **事件日志投影**（`chat/services/pendingSuspensions.ts`，Q1 裁定①）；
 * `~/.pyapp/data/negotiation/*.json` 仅作**廉价索引**缩小扫描范围（Q2「接线并对齐」）。
 *
 * 启动期**必无 live 恢复通道**（`pendingInteractions` 是纯内存 Map，随进程丢失）⇒
 * 对投影出的每一项做**明确结算**（落盘 `assistant/status` 结算标记 + 清空挂起态），
 * **绝不静默挂起**（spec §4.3 / CS03-002）。幂等：结算标记随事件落盘 ⇒ 二次启动视为已解析。
 */
export async function bootstrapPendingRecoveryImpl(
  host: PendingRecoveryHost
): Promise<PendingRecoveryStats> {
  const stats: PendingRecoveryStats = {
    scanned: 0,
    pendingFound: 0,
    settled: 0,
    failures: 0,
  };
  for (const sessionId of listNegotiationSessionIds()) {
    stats.scanned++;
    try {
      const state = loadNegotiationState(sessionId);
      // 索引粗筛：只处理"曾声称有挂起"的会话（权威判定仍由事件投影给出）
      if (!hasPendingRestoration(state)) continue;
      const pendingTypes: Array<LiriEvent['type']> = [
        'turn/start',
        'turn/end',
        'assistant/question',
        'user/message',
        'assistant/status',
      ];
      let events: LiriEvent[];
      if (host.kernelRecovery?.readRecentSessionEvents) {
        events = await host.kernelRecovery.readRecentSessionEvents(sessionId, {
          types: pendingTypes,
          window: PENDING_SCAN_WINDOW,
        });
      } else {
        const log = host.getOrCreateEventLog(sessionId);
        const tailSeq = await log.getTailSeq();
        // 只读尾部窗口：挂起态必在**未完结轮尾部**（投影按尾轮判定）
        events = await log.read({
          fromSeq: Math.max(1, tailSeq - PENDING_SCAN_WINDOW),
          types: pendingTypes,
        });
      }
      const pending = projectPendingSuspensions(events, {
        sessionId,
        timeoutMs: state.timeoutMs,
      });
      stats.pendingFound += pending.length;
      for (const item of pending) {
        await settleSuspension(host, sessionId, item);
        stats.settled++;
      }
      // 对齐（Q2）：事件投影为事实源；读成功 ⇒ 无残留挂起
      clearPendingState(state);
    } catch (err) {
      stats.failures++;
      await handleError(err, {
        module: 'chat:manager',
        action: 'bootstrapPendingRecovery',
      });
    }
  }
  if (stats.scanned > 0) {
    logger.info('挂起提问重建完成（启动期）', stats);
  }
  return stats;
}

/**
 * fail-closed 结算一条挂起提问：落盘 `assistant/status`（`statusType=suspension_settled`）
 * 作为**结构化结算标记** —— 前端可见（可观测），且投影据此视为已解析（幂等）。
 */
async function settleSuspension(
  host: PendingRecoveryHost,
  sessionId: string,
  item: PendingSuspension
): Promise<void> {
  const plan = planSuspensionSettlement(item, Date.now());
  const event: LiriEvent = {
    type: 'assistant/status',
    schemaVersion: 1,
    seq: 0, // 由 EventLogStorage.append 原子分配
    time: Date.now(),
    sessionId,
    data: {
      content: plan.content,
      statusType: SUSPENSION_SETTLED_STATUS_TYPE,
      questionId: plan.questionId,
    },
  };
  const appendChecked =
    host.kernelRecovery?.appendEventChecked ?? host.appendEventChecked;
  const result = appendChecked
    ? await appendChecked(sessionId, event)
    : await host.getOrCreateEventLog(sessionId).append(event);
  if (!result.ok) {
    throw new Error(
      `挂起结算事件落盘失败（${result.reason}）：sessionId=${sessionId} questionId=${plan.questionId}`
    );
  }
  logger.info('挂起提问已结算（fail-closed）', {
    sessionId,
    questionId: plan.questionId,
    expired: plan.expired,
  });
}
