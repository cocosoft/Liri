/**
 * O2-3：注意力优先的跨会话「现在需要我做什么」聚合（纯函数、零 IO）。
 *
 * 输入：
 * - 驾驶舱已派生的 `person:*` 分组（待你回答/验收/受阻/失败/投递）；
 * - 宿主传入的待处理 Inbox 项（审批/提问/授权）。
 *
 * 输出统一列表，只保留可行动信息与来源/stage/原因/会话；不复制内部状态码组合。
 */
import type { CockpitGroup } from './cockpitSnapshot';

export interface CockpitAttentionItem {
  /** 聚合列表内的稳定键（`work_item:<id>` / `inbox:<id>`） */
  id: string;
  source: 'work_item' | 'inbox';
  title: string;
  /** work_item 为 stage 键；inbox 为 InboxItemType（approval/question/authorization） */
  stage: string;
  reason?: string;
  sessionId?: string;
  /** 工作项 id（inbox 若带结构化 ticketId 也回填，用于跳转/勾稽） */
  workItemId?: string;
  inboxId?: string;
  createdAt?: number;
  /** 关联 PDCA taskId（存在时前端可调用既有 `/v1/pdca/:taskId/{abort,resume}` 动作） */
  taskId?: string;
}

/** 宿主注入的待处理 Inbox 最小事实（避免 tasks 层依赖 service 的 InboxItem 实现） */
export interface CockpitAttentionInboxInput {
  id: string;
  type: string;
  title: string;
  message?: string;
  sessionId: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export function buildCockpitAttention(input: {
  groups: readonly CockpitGroup[];
  inboxItems?: readonly CockpitAttentionInboxInput[];
  /** workItemId → PDCA taskId（由宿主从 checkpoint 索引提供；缺失不猜） */
  workItemTaskIds?: ReadonlyMap<string, string>;
}): CockpitAttentionItem[] {
  const out: CockpitAttentionItem[] = [];
  for (const group of input.groups) {
    if (!group.key.startsWith('person:')) continue;
    for (const item of group.items) {
      const taskId = input.workItemTaskIds?.get(item.id);
      out.push({
        id: `work_item:${item.id}`,
        source: 'work_item',
        workItemId: item.id,
        title: item.title ?? item.id,
        stage: group.key,
        ...(item.lastAction ? { reason: item.lastAction } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(taskId ? { taskId } : {}),
      });
    }
  }
  for (const item of input.inboxItems ?? []) {
    const question =
      typeof item.metadata?.attentionQuestion === 'string'
        ? item.metadata.attentionQuestion
        : undefined;
    const ticketId =
      typeof item.metadata?.ticketId === 'string'
        ? item.metadata.ticketId
        : undefined;
    const taskId = ticketId
      ? input.workItemTaskIds?.get(ticketId)
      : undefined;
    out.push({
      id: `inbox:${item.id}`,
      source: 'inbox',
      inboxId: item.id,
      title: item.title,
      stage: item.type,
      ...(question ?? item.message
        ? { reason: question ?? item.message }
        : {}),
      sessionId: item.sessionId,
      createdAt: item.createdAt,
      ...(ticketId ? { workItemId: ticketId } : {}),
      ...(taskId ? { taskId } : {}),
    });
  }
  return out;
}
