/**
 * Inbox 待办 / 审批载荷契约，2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/runtime/InboxManager.ts`：`packages/channels` 读取待办项
 * 与渠道绑定需要这些类型，而 service 已依赖 channels（包级双向依赖）。
 * 下沉 `shared/` 后 channels 不再依赖 service 的类型面；service 侧按原路径再导出。
 */

export type InboxItemType = 'approval' | 'question' | 'authorization';
export type InboxItemStatus =
  | 'pending'
  | 'processing'
  | 'replied'
  | 'expired'
  | 'dismissed';

/**
 * 状态字面量的**唯一事实源**（审批解析在 `runtime/inboxApproval` 里做 CAS 比较，
 * 不得再裸写 `'pending'` / `'processing'` —— 状态字面量棘轮要求登记或引用常量）
 */
export const INBOX_STATUS_PENDING: InboxItemStatus = 'pending';
export const INBOX_STATUS_PROCESSING: InboxItemStatus = 'processing';
/** 2026-11-21：过期态字面量的同一事实源（启动续接闸门按它判「过期未决策」） */
export const INBOX_STATUS_EXPIRED: InboxItemStatus = 'expired';
/** 2026-12-15（P0-4 / B14）：已批准态字面量的同一事实源（孤儿占位收割判定） */
export const INBOX_STATUS_REPLIED: InboxItemStatus = 'replied';
/** 2026-12-15（P0-4 / B14）：已关闭态字面量的同一事实源（孤儿占位收割判定） */
export const INBOX_STATUS_DISMISSED: InboxItemStatus = 'dismissed';

/**
 * 渠道绑定（2026-11-11）：审批项要「回传渠道 / 在 IM 内解析」所需的**最小来源事实**。
 *
 * 为什么需要注入解析器：`inbox_items.channel_id` / `channel_session_id` / `trace_id`
 * 此前在三处生产调用点都没人写（真机库实测 171 条全为空）⇒ `relayReplyToChannel` 无触发源、
 * `TextApprovalParser` 也找不到待办。补齐点收敛在 InboxManager 的提交路径（唯一入口），
 * 由宿主（app 层）注入 resolver 提供会话 → 绑定的映射。
 */
export interface InboxChannelBinding {
  channelId?: string;
  channelSessionId?: string;
  channelConversationId?: string;
  traceId?: string;
}

export interface InboxItem {
  id: string;
  sessionId: string;
  type: InboxItemType;
  title: string;
  message: string;
  status: InboxItemStatus;
  reply?: string;
  options?: string[];
  offlineCapable: boolean;
  source: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  repliedAt?: number;
  /** 来源渠道 ID（如 'qq', 'telegram'） */
  channelId?: string;
  /** 来源渠道会话 ID（ChannelSession.id） */
  channelSessionId?: string;
  /** 来源渠道会话的 conversationId（原始对话标识） */
  channelConversationId?: string;
  /** 全链路追踪 ID */
  traceId?: string;
}

/**
 * 审批落定结果（闭集）。
 *
 * 2026-12-01（packages 独立化 P2）：自 `packages/service/src/runtime/inboxApproval.ts`
 * 下沉 —— `packages/channels` 需要判读 `outcome.kind`；service 侧再导出。
 */
export type InboxApprovalOutcome =
  | { kind: 'ok'; item: InboxItem }
  | { kind: 'not_found' }
  | { kind: 'expired' }
  | { kind: 'already_processed'; previousReply?: string }
  | { kind: 'concurrent_conflict' }
  | { kind: 'update_failed' }
  /**
   * 2026-11-25：回复值**不予受理**（未知词表 / 缺该档位必需的前置数据）。
   *
   * 此结局在 CAS 抢锁**之前**返回 ⇒ 卡片保持 pending，可改选合法档位。
   */
  | { kind: 'invalid_reply'; reason: string };
