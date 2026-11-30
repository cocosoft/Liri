/**
 * resumeSuspension —— 续跑侧的「挂起快照」命中判定（INV-EC-C3 / S2-b-1 步骤3，2026-11-30）
 *
 * **口径 B**：有快照 ≠ 命中。命中前提是
 *   ① 开关 `APPROVAL_CALL_SUSPEND` 开启；
 *   ② 快照的 `pendingCallIds` 与本次重放集合**完全一致**；
 *   ③ 快照经同一套 过滤 → 去重 → 排序 后，与现状重建（`session.messages` 投影）
 *      **逐字节（canonical JSON）相等**。
 * 任一不满足 ⇒ miss，调用方走既有重建路径（开关关 ⇒ 与未实现等价）。
 *
 * 为什么必须逐字节：快照是暂停时 loop 的真实输入，而重建路径有自己的形状与清洗
 * （工具结果内容块 JSON、跨轮裁剪、循环注入提示等）。不等却复用 ⇒ 发给模型的上下文变了，
 * 工具应答/顺序可能出现不可预期的偏差 —— 宁可 miss 也不能"看起来差不多就用"。
 */
import { feature } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent, LiriEventData } from '@modules/session/types/events';
import { getSessionSuspensionRegistry } from '../services/SessionSuspensionRegistry';
import { canonicalJson } from '../services/approvalSuspension';
import { normalizeResumeApiMessages } from './resumeMessageOrder';

const logger = getLogger('chat:approvalSuspension');

/** 命中判定的结果（miss 时带原因，供日志/证据定位） */
export type SuspensionResumeProbe =
  | {
      hit: true;
      /** ★ 交给 loop 的输入：**已归一**（剔除本次重放的旧占位、去重、顺序修正） */
      apiMessages: readonly Record<string, unknown>[];
      toolTurnCount: number;
      suspendedAtCallSeq: number;
    }
  | {
      hit: false;
      reason: 'disabled' | 'missing' | 'pending-mismatch' | 'messages-differ';
    };

/**
 * 对象键按字典序重排后 JSON 化（"逐字节相等"的归一实现）。
 *
 * 实现已下沉到写侧模块（`services/approvalSuspension`，与 `apiMessagesHash` 同一口径）；
 * 此处仅重导出，调用方无需关心归属。
 */
export { canonicalJson };

/** 快照的待审批集合与本次重放集合是否完全一致 */
function sameIdSet(
  ids: readonly string[],
  replayIds: ReadonlySet<string>
): boolean {
  if (ids.length !== replayIds.size) return false;
  return ids.every((id) => replayIds.has(id));
}

/** 事件写入（观测面；失败只 warn，不影响命中判定 —— CS03） */
async function emitSuspensionEvent(
  appendEvent: AppendSuspensionEvent | undefined,
  sessionId: string,
  data: LiriEventData<'session/suspension'>
): Promise<void> {
  if (!appendEvent) return;
  try {
    const event: LiriEvent<'session/suspension'> = {
      type: 'session/suspension',
      seq: 0,
      time: Date.now(),
      sessionId,
      data,
    };
    await appendEvent(event);
  } catch (e) {
    logger.warn('resume:suspension_event_failed', {
      sessionId,
      phase: data.phase,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** 事件写入句柄（`seq: 0` ⇒ 由事件日志原子分配） */
export type AppendSuspensionEvent = (
  event: LiriEvent<'session/suspension'>
) => Promise<unknown>;

/**
 * 原子取走并校验快照（单会话只允许一次命中；未命中即消费掉，避免陈旧快照反复参与判定）。
 *
 * 3b（2026-11-30）：命中/未命中各落一条 `session/suspension`（log-only，只含哈希与条数）。
 */
export async function takeSuspensionForResume(params: {
  sessionId: string;
  replayIds: ReadonlySet<string>;
  rebuiltApiMessages: readonly Record<string, unknown>[];
  /** 事件写入句柄（缺省 ⇒ 不落事件，行为与 3b 前一致） */
  appendEvent?: AppendSuspensionEvent;
}): Promise<SuspensionResumeProbe> {
  const { sessionId, replayIds, rebuiltApiMessages, appendEvent } = params;
  if (!feature('APPROVAL_CALL_SUSPEND')) {
    return { hit: false, reason: 'disabled' };
  }
  const ctx = getSessionSuspensionRegistry().take(sessionId);
  if (!ctx) {
    logger.info('resume:suspension_miss', { sessionId, reason: 'missing' });
    await emitSuspensionEvent(appendEvent, sessionId, {
      phase: 'miss',
      missReason: 'missing',
      pendingCallCount: replayIds.size,
    });
    return { hit: false, reason: 'missing' };
  }
  // 续跑轮**不重放** assistant/tool_call 事件 ⇒ loop 的 `toolCallSeqMap` 取不到挂起点；
  // 把快照里的 seq 回填到旁路，保证"批准后再次挂起"时 `turn/end` 仍能带 suspendedAtCallSeq
  // （18 个审批回合实测该字段恒为 0，根因即此）。
  if (ctx.suspendedAtCallSeq > 0) {
    getSessionSuspensionRegistry().recordSuspendSeq(
      sessionId,
      ctx.suspendedAtCallSeq
    );
  }
  if (!sameIdSet(ctx.pendingCallIds, replayIds)) {
    logger.info('resume:suspension_miss', {
      sessionId,
      reason: 'pending-mismatch',
      snapshotPending: ctx.pendingCallIds.length,
      replaying: replayIds.size,
    });
    await emitSuspensionEvent(appendEvent, sessionId, {
      phase: 'miss',
      missReason: 'pending-mismatch',
      suspendedAtCallSeq: ctx.suspendedAtCallSeq,
      pendingCallCount: ctx.pendingCallIds.length,
    });
    return { hit: false, reason: 'pending-mismatch' };
  }
  const fromSnapshot = normalizeResumeApiMessages(
    ctx.apiMessages as unknown as Record<string, unknown>[],
    replayIds
  );
  if (canonicalJson(fromSnapshot) !== canonicalJson(rebuiltApiMessages)) {
    logger.info('resume:suspension_miss', {
      sessionId,
      reason: 'messages-differ',
      snapshotCount: fromSnapshot.length,
      rebuiltCount: rebuiltApiMessages.length,
    });
    await emitSuspensionEvent(appendEvent, sessionId, {
      phase: 'miss',
      missReason: 'messages-differ',
      suspendedAtCallSeq: ctx.suspendedAtCallSeq,
      pendingCallCount: ctx.pendingCallIds.length,
    });
    return { hit: false, reason: 'messages-differ' };
  }
  logger.info('resume:suspension_hit', {
    sessionId,
    suspendedAtCallSeq: ctx.suspendedAtCallSeq,
    messageCount: fromSnapshot.length,
    toolTurnCount: ctx.toolTurnCount,
  });
  await emitSuspensionEvent(appendEvent, sessionId, {
    phase: 'hit',
    suspendedAtCallSeq: ctx.suspendedAtCallSeq,
    messageCount: fromSnapshot.length,
    apiMessagesHash: ctx.apiMessagesHash,
    pendingCallCount: ctx.pendingCallIds.length,
  });
  return {
    hit: true,
    apiMessages: fromSnapshot,
    toolTurnCount: ctx.toolTurnCount,
    suspendedAtCallSeq: ctx.suspendedAtCallSeq,
  };
}
