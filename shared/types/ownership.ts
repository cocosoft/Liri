/**
 * 消息归属判定契约，2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/execution/ownership.ts`：`packages/channels` 的 Router 需要
 * 判定结果类型（`OwnershipDecision`），而 service 已依赖 channels。纯类型下沉 `shared/` 后
 * channels 不再依赖 service 的类型面；service 侧按原路径再导出。
 *
 * 判定实现与事件发射仍在 service（`resolveMessageOwnership` / `emitOwnershipDecision`）。
 */

/** 会话当前的持有者类别（由宿主 loader 从 `ticket_assignments` 派生） */
export type SessionOwnerKind = 'none' | 'autonomous' | 'manual';

/** 主循环对一条人工消息可采取的动作（当前策略只有两种） */
export type MainLoopAction = 'accept' | 'queue';

/** 判定理由（闭集；禁止自由文本判定，CS02） */
export type OwnershipReason =
  | 'session_free'
  | 'owner_autonomous'
  | 'owner_manual'
  | 'occupied_unknown';

/** 会话持有者（`ticketId` / `assignmentId` 仅在自主持有时有值） */
export interface SessionOwner {
  kind: SessionOwnerKind;
  ticketId?: string;
  /** P34：产出物绑定所需的派工 id（`ticket_assignments.assignment_id`） */
  assignmentId?: string;
}

export interface OwnershipInput {
  /** 会话是否被占用（`ExecutionManager` 领取失败 = 被占） */
  occupied: boolean;
  /** 占用者类别（`occupied=false` 时忽略） */
  ownerKind: SessionOwnerKind;
}

export interface OwnershipDecision {
  action: MainLoopAction;
  reason: OwnershipReason;
}

export interface OwnershipEventInput {
  sessionId: string;
  executionId: string;
  decision: OwnershipDecision;
  ownerKind: SessionOwnerKind;
  ownerTicketId?: string;
  messageId?: string;
}
