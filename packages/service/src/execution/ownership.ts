/**
 * 消息归属判定（P36-b，2026-11-02）
 *
 * 方案：`dev_docs/20261102/消息归属与交还方案-20261102.md` §3/§4。
 *
 * 定位：**不是**新的所有权机制 —— `ExecutionManager.acquire()` 已保证同一 session
 * 最多一个 `RUNNING`（并发者 `QUEUED`）。本模块只回答"人发的消息在会话被持有时如何处置"，
 * 并把判定收敛成一个纯函数 + 闭集理由。
 *
 * 用户裁定（2026-11-02）：自主执行持有会话时，普通消息走 `queue`（不顶替执行器）；
 * "停止"复用既有控制面入口（`abortSessionStream`），**不**给消息加 intent 字段。
 *
 * 归属是**派生视图**：不新增状态词、不写状态位。
 *
 * 分层：本模块在 service 层（纯函数 + 事件发射），**不 import app**；
 * "谁是持有者"由宿主经 `setSessionOwnerLoader` 注入（与 `setExecutionEventSink` 同法）。
 */
import { emitExecutionEvent } from './eventSink';

// 2026-12-01（packages 独立化 P2）：归属词汇表与输入/结果类型下沉
// `shared/types/ownership.ts`（channels 的 Router 需要 `OwnershipDecision`）。
// 本文件保留原出口 `@openliri/service/execution`，消费者零改动。
import type {
  MainLoopAction,
  OwnershipDecision,
  OwnershipEventInput,
  OwnershipInput,
  OwnershipReason,
  SessionOwner,
  SessionOwnerKind,
} from '@shared/types/ownership';

export type {
  MainLoopAction,
  OwnershipDecision,
  OwnershipEventInput,
  OwnershipInput,
  OwnershipReason,
  SessionOwner,
  SessionOwnerKind,
};

/** 宿主注入的持有者读取器（缺省/未注入 ⇒ 一律 `none`，行为等于改造前） */
export type SessionOwnerLoader = (sessionId: string) => Promise<SessionOwner>;

let ownerLoader: SessionOwnerLoader | null = null;

/** 注入持有者读取器（启动期一次；传 `null` 解除，测试用） */
export function setSessionOwnerLoader(loader: SessionOwnerLoader | null): void {
  ownerLoader = loader;
}

/**
 * 读会话持有者（只读投影）。
 *
 * 未注入 / 读取失败 ⇒ `{ kind: 'none' }`（如实"不可归属"，不猜；租约语义仍由
 * `ExecutionManager` 保证，不会出现两个 RUNNING）。
 */
export async function getSessionOwner(
  sessionId: string
): Promise<SessionOwner> {
  if (!sessionId || !ownerLoader) return { kind: 'none' };
  try {
    return await ownerLoader(sessionId);
  } catch {
    return { kind: 'none' };
  }
}

// ─── 判定与有界等待（2026-12-01 下沉 `shared/ownership.ts`；此处保留原出口） ───
export {
  OWNERSHIP_POLL_MS,
  OWNERSHIP_WAIT_MS,
  resolveMessageOwnership,
  waitForOwnership,
} from '@shared/ownership';
export type {
  OwnershipLeaseLike,
  OwnershipWaitOptions,
  OwnershipWaitResult,
} from '@shared/ownership';

/**
 * 落一条 `execution/ownership_decision`（log-only 审计；失败只留痕，不回灌执行）。
 *
 * 与判定同文件 ⇒ 事件字段与判定理由**同源**，不会出现两处各写一套。
 */
export function emitOwnershipDecision(input: OwnershipEventInput): void {
  emitExecutionEvent(input.sessionId, 'execution/ownership_decision', {
    executionId: input.executionId,
    action: input.decision.action,
    reason: input.decision.reason,
    ownerKind: input.ownerKind,
    ...(input.ownerTicketId ? { ownerTicketId: input.ownerTicketId } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
  });
}

// ─── P36-b-4（2026-11-02）：queue 判定的**有界等待** ───
// 2026-12-01：实现已下沉 `shared/ownership.ts`（纯逻辑），本文件只保留原出口（见上）。
