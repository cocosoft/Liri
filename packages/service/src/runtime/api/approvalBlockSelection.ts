/**
 * 审批块选择（P3-1，2026-11-06）
 *
 * 真机缺陷（`session_mw458fpp3ea32a050e`）：`_attachPendingApprovalBlocks` 只合成
 * `status='pending'` 的审批项 ⇒ 卡片一旦被批准/过期，下次读消息就**整块消失**，
 * 而助手消息里"请在审批卡中批准"的文字仍在 ⇒ 用户看到"有文字没卡片"，
 * 以为卡片从未出现（用户原话：「没看到命令审批卡啊」）。
 *
 * 现口径：`pending` 全量 + **同一回合窗口内已处理/已过期**的项一并合成，
 * 让历史消息能显示「✅ 已处理 / ⏰ 已过期」的状态（前端 `InboxBlock` 已支持三态）。
 *
 * 窗口口径：以最后一条 assistant 消息时间为锚，向前 `lookbackMs`（默认 2h）——
 * 长回合（真机 33 分钟）内的全部卡片都能覆盖，又不会把很久以前的卡片反复挂到最新消息。
 * 纯函数、无 I/O，便于单测。
 */

import { patchInboxBlockStatus, type InboxBlockLike } from '../inboxBlockPatch';

/** 已处理/已过期审批的合成窗口（相对最后一条 assistant 消息） */
export const APPROVAL_BLOCK_LOOKBACK_MS = 2 * 60 * 60 * 1000;
/** 单次最多合成多少个已处理项（防历史噪声） */
export const APPROVAL_BLOCK_MAX_RESOLVED = 20;

/** 选择所需的字段（结构化最小面，避免依赖 InboxItem 的完整实现） */
export interface ApprovalBlockItemShape {
  id: string;
  status: string;
  createdAt: number;
}

/**
 * 选出应合成到消息 blocks 的审批项：pending 全量 + 窗口内 resolved，
 * 按 `createdAt` 升序（与创建顺序一致），并去重。
 */
export function selectApprovalItemsForBlocks<
  T extends ApprovalBlockItemShape,
>(params: {
  pending: readonly T[];
  /** 该会话的审批项（建议按 createdAt 倒序传入；本函数会自行排序） */
  recent: readonly T[];
  /** 锚点时间（通常 = 最后一条 assistant 消息时间） */
  anchorMs: number;
  lookbackMs?: number;
  maxResolved?: number;
}): T[] {
  const lookback = params.lookbackMs ?? APPROVAL_BLOCK_LOOKBACK_MS;
  const maxResolved = params.maxResolved ?? APPROVAL_BLOCK_MAX_RESOLVED;
  const since = params.anchorMs - lookback;

  const byId = new Map<string, T>();
  for (const item of params.pending) byId.set(item.id, item);

  const resolved = params.recent
    .filter(
      (item) =>
        // 只取前端三态里可展示的两种终态（`processing`/`dismissed` 不合成）
        (item.status === 'replied' || item.status === 'expired') &&
        item.createdAt >= since
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, maxResolved);
  for (const item of resolved) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }

  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * 2026-11-17（用户实测：审批已过期却长期显示「等待审批」）：
 * 选出**绑定了 toolCallId** 的已处理/已过期审批项 —— **不受 2h 窗口限制**。
 *
 * 为什么需要：`selectApprovalItemsForBlocks` 只合成「窗口内」的已处理项；窗口外的卡片
 * 下次读消息时不再出现，而工具卡上的 `pendingApproval` 仍残留（审批过期不会写终态结果）
 * ⇒ 前端永远在等一张看不见的卡。把这类卡按 `toolCallId` **精确归位**合成后，前端即可
 * 按 `inboxId` 对账把残留标记清掉（见 `hasPendingApproval`）。
 *
 * 与窗口版的区别只在"是否看时间"：仍然按 `createdAt` 升序、按上限截断，避免历史噪声。
 */
export function selectResolvedApprovalsLinkedToToolCalls<
  T extends ApprovalBlockItemShape & { metadata?: { toolCallId?: unknown } },
>(params: {
  recent: readonly T[];
  /** 单次最多合成多少条（与窗口版同一默认上限） */
  maxResolved?: number;
}): T[] {
  const maxResolved = params.maxResolved ?? APPROVAL_BLOCK_MAX_RESOLVED;
  return params.recent
    .filter((item) => {
      if (item.status !== 'replied' && item.status !== 'expired') return false;
      const toolCallId = item.metadata?.toolCallId;
      return typeof toolCallId === 'string' && toolCallId.length > 0;
    })
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-maxResolved);
}

/** 合并两批审批项（按 id 去重，保持 `createdAt` 升序） */
export function mergeApprovalBlocks<T extends ApprovalBlockItemShape>(
  ...groups: ReadonlyArray<readonly T[]>
): T[] {
  const byId = new Map<string, T>();
  for (const group of groups) {
    for (const item of group) byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/** 参与就地刷新的最小消息形态（只有 `blocks` 会被读到/改写） */
export interface ApprovalBlockMessageLike {
  blocks?: unknown;
}

/** 审批块宿主选择用的最小消息形态 */
export interface ApprovalHostMessageLike {
  role?: string;
  timestamp?: number;
  blocks?: unknown;
}

/**
 * 2026-11-24（真机 `session_mwpj4amge75a67ec4f`：审批已处理/已过期，重启后仍显示「待审批」）：
 * 消息里**落盘态仍是 `pending`** 的审批块 id。
 *
 * 为什么需要：`messages.jsonl` 是追加式投影，历史卡片可能残留提交时的 `pending`；
 * 而 `selectApprovalItemsForBlocks` 只覆盖「窗口内终态 / 绑定了 toolCallId 的终态」——
 * 更早的卡（无 toolCallId、又超窗口）永远不会被刷新 ⇒ 前端 `hasPendingApproval`
 * 一直读到 pending 块，会话就永久"等待审批"。
 * 调用方据此按 id 回查后端真实状态（见 `sessionMessagesRead._attachPendingApprovalBlocks`）。
 */
/**
 * 2026-12-26：消息里是否存在审批相关表面（历史 inbox 块 / awaiting_approval 收尾标记）。
 * 用于读时合成优化：会话无 pending 审批且消息无审批表面时跳过 recent 审批查询。
 */
export function messagesHaveApprovalSurface(
  messages: readonly unknown[]
): boolean {
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const m = message as {
      blocks?: unknown;
      finishReason?: unknown;
      terminationReason?: unknown;
      metadata?: Record<string, unknown>;
    };
    if (
      m.finishReason === 'awaiting_approval' ||
      m.terminationReason === 'awaiting_approval' ||
      m.metadata?.finishReason === 'awaiting_approval' ||
      m.metadata?.terminationReason === 'awaiting_approval'
    ) {
      return true;
    }
    if (Array.isArray(m.blocks)) {
      for (const block of m.blocks) {
        if (
          block &&
          typeof block === 'object' &&
          (block as { type?: unknown }).type === 'inbox'
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function collectPresentPendingInboxIds(
  messages: ReadonlyArray<ApprovalBlockMessageLike>
): string[] {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (!Array.isArray(msg.blocks)) continue;
    for (const raw of msg.blocks as Array<{
      type?: unknown;
      inboxData?: { inboxId?: unknown; status?: unknown };
    }>) {
      if (raw?.type !== 'inbox') continue;
      if (raw.inboxData?.status !== 'pending') continue;
      const id = raw.inboxData?.inboxId;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return [...ids];
}

/** 审批块归属判据 */
export interface ApprovalHostTarget {
  /** 审批项创建时刻（毫秒）—— 无 `toolCallId` 时的兜底判据 */
  createdAt: number;
  /** 该审批项对应的工具调用 id（`inbox_items.metadata.toolCallId`），有则**精确**归位 */
  toolCallId?: string;
}

/**
 * 2026-11-12：缺失审批块应挂到**哪一条 assistant 消息**（返回下标；`-1` = 无宿主）。
 *
 * 真机 `session_mwd9bnoyc7e3051cde`：所有缺失项一律追加到最后一条 assistant ⇒ 第 1 轮的
 * bash 审批卡渲染在第 2 轮末尾（刷新回放错位，「已处理」卡跑到别轮）。
 *
 * 判据优先级：
 *  1. **结构化**：`toolCallId` 命中某条消息里的 `tool_call` 块 ⇒ 就是这条消息（卡片与其调用同处）；
 *  2. **时间锚点**（无 `toolCallId` 的老卡）：取「创建时刻之前最近的 assistant 消息」；
 *     全部晚于该时刻（时钟偏差）⇒ 回退第一条 assistant。
 */
export function resolveApprovalHostIndex<M extends ApprovalHostMessageLike>(
  messages: readonly M[],
  target: ApprovalHostTarget
): number {
  if (target.toolCallId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messageHasToolCall(messages[i], target.toolCallId)) return i;
    }
  }

  let firstAssistant = -1;
  let best = -1;
  let bestTs = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    if (firstAssistant < 0) firstAssistant = i;
    const ts = typeof m.timestamp === 'number' ? m.timestamp : 0;
    if (ts <= target.createdAt && ts >= bestTs) {
      bestTs = ts;
      best = i;
    }
  }
  return best >= 0 ? best : firstAssistant;
}

/** 该消息的 `blocks[]` 里是否有 id 命中 `toolCallId` 的 `tool_call` 块 */
function messageHasToolCall(
  message: ApprovalHostMessageLike,
  toolCallId: string
): boolean {
  const blocks = message.blocks;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((b) => {
    const block = b as {
      type?: unknown;
      toolCallId?: unknown;
      toolCall?: { id?: unknown };
    };
    if (block?.type !== 'tool_call') return false;
    return (block.toolCallId ?? block.toolCall?.id) === toolCallId;
  });
}

/**
 * P3-1（2026-11-06）：审批终态已写回**原位置**的卡片块 ⇒ 读时只就地刷新状态，
 * 不再把卡片重复合成到最后一条消息；只有从未落过块的项才需要调用方补合成。
 *
 * @returns `missing` 尚未落块的审批项 id（调用方据此补合成）；
 *          `updatedMessages` 实际被改写 messages 数（仅内存，不写盘）
 */
export function refreshPresentApprovalBlocks<
  M extends ApprovalBlockMessageLike,
>(
  messages: readonly M[],
  selected: ReadonlyArray<{ id: string; status: string }>
): { missing: string[]; updatedMessages: number } {
  const present = new Set<string>();
  for (const msg of messages) {
    if (!Array.isArray(msg.blocks)) continue;
    for (const block of msg.blocks as InboxBlockLike[]) {
      const inboxId = block?.inboxData?.inboxId;
      if (block?.type === 'inbox' && typeof inboxId === 'string') {
        present.add(inboxId);
      }
    }
  }

  let updatedMessages = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg.blocks)) continue;
    let blocks = msg.blocks as InboxBlockLike[];
    let changed = false;
    for (const item of selected) {
      if (!present.has(item.id)) continue;
      const patched = patchInboxBlockStatus(blocks, item.id, item.status);
      if (!patched.changed) continue;
      blocks = patched.blocks;
      changed = true;
    }
    if (!changed) continue;
    msg.blocks = blocks;
    updatedMessages++;
  }

  return {
    missing: selected.filter((i) => !present.has(i.id)).map((i) => i.id),
    updatedMessages,
  };
}
