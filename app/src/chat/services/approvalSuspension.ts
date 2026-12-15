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
import { hashContent } from '@openliri/infra/security';
import type { ChatMessage } from '@modules/ai';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import { getSessionSuspensionRegistry } from './SessionSuspensionRegistry';

const logger = getLogger('chat:approvalSuspension');

/**
 * 对象键按字典序重排后 JSON 化（"逐字节相等"的归一实现，S2-b-1 口径 B）。
 *
 * 键的插入顺序由各自构造路径决定，不承载语义 ⇒ 比较前归一；数组顺序**保留**（消息顺序有语义）。
 * 同时也是 `apiMessagesHash` 的输入（与命中判定同一口径，避免"哈希相同但比较不同"）。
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

/** 只读取 `loopState` 的两个字段（避免把整个 loop 实例暴露给本模块） */
interface LoopStateLike {
  messages: readonly Record<string, unknown>[];
  toolTurnCount: number;
}

/**
 * 工具载荷是否表示「已提交审批、等待用户批准」。
 *
 * 形态归一（2026-11-30 真机长程会话实证）：同一字段可能是**对象**
 * （`{pendingApproval:true}`）或 **JSON 字符串**（工具结果序列化后落盘/重放）——
 * 原实现只认对象 ⇒ 字符串形态全部漏判：不保存快照、不记挂起点 seq、
 * `turn/end.suspendedAtCallSeq` 恒 0、`session/suspension{saved}` 不落（22 张卡只写出 0 条 saved）。
 */
export function isPendingApprovalPayload(payload: unknown): boolean {
  if (payload && typeof payload === 'object') {
    return (payload as { pendingApproval?: unknown }).pendingApproval === true;
  }
  if (typeof payload === 'string' && payload.includes('pendingApproval')) {
    try {
      const parsed = JSON.parse(payload) as { pendingApproval?: unknown };
      return parsed.pendingApproval === true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 从待审批占位载荷提取 inboxId（P0-4 / B16：挂起事件绑定键之一） */
function extractPendingInboxId(payload: unknown): string | undefined {
  let value: unknown = payload;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      // @ignore-catch — 非 JSON 占位载荷按无 inboxId 处理（不阻断挂起判定）
      return undefined;
    }
  }
  if (value && typeof value === 'object') {
    const inboxId = (value as { inboxId?: unknown }).inboxId;
    if (typeof inboxId === 'string' && inboxId.length > 0) return inboxId;
  }
  return undefined;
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
  const pending = processedResults.filter((pr) =>
    isPendingApprovalPayload(pr.result.result)
  );
  const pendingCallIds = pending.map((pr) => pr.normalizedToolCall.id);
  if (pendingCallIds.length === 0) return false;
  const pendingInboxIds = pending
    .map((pr) => extractPendingInboxId(pr.result.result))
    .filter((id): id is string => Boolean(id));

  const suspendedAtCallSeq = toolCallSeqMap?.get(pendingCallIds[0]) ?? 0;
  // 事件契约（3b）：`turn/end.suspendedAtCallSeq` 与开关无关 —— 开关关时只记这一个数字，
  // 不保存输入数组（零内存驻留）；`_writeTurnEnd` 取走后即删。
  getSessionSuspensionRegistry().recordSuspendSeq(
    sessionId,
    suspendedAtCallSeq
  );
  // P0-4 / B16：即使快照开关关闭也记绑定（挂起事件写 toolCallId/inboxId 供续跑恢复）
  getSessionSuspensionRegistry().recordSuspendBinding(sessionId, {
    toolCallId: pendingCallIds[0],
    ...(pendingInboxIds[0] ? { inboxId: pendingInboxIds[0] } : {}),
  });

  // 开关关 ⇒ 只回报"在等审批"，不保存（避免长会话内存驻留）
  if (!feature('APPROVAL_CALL_SUSPEND')) return true;

  try {
    // 浅拷贝数组：快照与后续 loop 演化解耦
    const apiMessages = [...loopState.messages] as unknown as ChatMessage[];
    const outcome = getSessionSuspensionRegistry().save({
      sessionId,
      suspendedAtCallSeq,
      pendingCallIds,
      ...(pendingInboxIds.length > 0 ? { pendingInboxIds } : {}),
      apiMessages,
      // 只落哈希（事件可观测），全文不重复落盘（§1.6 由 context/model-input 承担）
      apiMessagesHash: hashContent(canonicalJson(apiMessages)),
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
