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
import { getSessionSuspensionRegistry } from '../services/SessionSuspensionRegistry';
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
 * 键的插入顺序由各自构造路径决定，不承载语义 ⇒ 比较前归一；数组顺序**保留**（消息顺序有语义）。
 */
export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(obj)
          .sort()
          .map((k) => [k, normalize(obj[k])])
      );
    }
    return v;
  };
  return JSON.stringify(normalize(value));
}

/** 快照的待审批集合与本次重放集合是否完全一致 */
function sameIdSet(
  ids: readonly string[],
  replayIds: ReadonlySet<string>
): boolean {
  if (ids.length !== replayIds.size) return false;
  return ids.every((id) => replayIds.has(id));
}

/**
 * 原子取走并校验快照（单会话只允许一次命中；未命中即消费掉，避免陈旧快照反复参与判定）。
 */
export function takeSuspensionForResume(params: {
  sessionId: string;
  replayIds: ReadonlySet<string>;
  rebuiltApiMessages: readonly Record<string, unknown>[];
}): SuspensionResumeProbe {
  const { sessionId, replayIds, rebuiltApiMessages } = params;
  if (!feature('APPROVAL_CALL_SUSPEND')) {
    return { hit: false, reason: 'disabled' };
  }
  const ctx = getSessionSuspensionRegistry().take(sessionId);
  if (!ctx) {
    logger.info('resume:suspension_miss', { sessionId, reason: 'missing' });
    return { hit: false, reason: 'missing' };
  }
  if (!sameIdSet(ctx.pendingCallIds, replayIds)) {
    logger.info('resume:suspension_miss', {
      sessionId,
      reason: 'pending-mismatch',
      snapshotPending: ctx.pendingCallIds.length,
      replaying: replayIds.size,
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
    return { hit: false, reason: 'messages-differ' };
  }
  logger.info('resume:suspension_hit', {
    sessionId,
    suspendedAtCallSeq: ctx.suspendedAtCallSeq,
    messageCount: fromSnapshot.length,
    toolTurnCount: ctx.toolTurnCount,
  });
  return {
    hit: true,
    apiMessages: fromSnapshot,
    toolTurnCount: ctx.toolTurnCount,
    suspendedAtCallSeq: ctx.suspendedAtCallSeq,
  };
}
