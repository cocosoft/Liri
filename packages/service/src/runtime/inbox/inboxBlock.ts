/**
 * Inbox 卡片操作按钮与消息块注入辅助（P2 切片 21 / issue #1662 自 InboxManager.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import { getRuntimeSessionGateway } from '../sessionGatewayProvider.js';
import type { FrontendMessageBlock } from '@modules/session/types/UnifiedMessage.js';
import type { InboxItemType } from '@shared/types/inbox';

const logger = getLogger('runtime:inbox');
// ─── Helper: Inbox Block 注入 ────────────────────────

/** 根据 Inbox 类型 + options 生成操作按钮 */
export function _buildDefaultActions(item: {
  type: InboxItemType;
  options?: string[];
}): Array<{
  label: string;
  reply: string;
  style: 'primary' | 'danger' | 'secondary';
}> {
  if (item.type === 'approval') {
    const actions: Array<{
      label: string;
      reply: string;
      style: 'primary' | 'danger' | 'secondary';
    }> = [{ label: '批准', reply: 'approve', style: 'primary' }];
    // PR-2（2026-10-23）四档：本会话都允许 / 始终允许（粒度为「工具 + 参数指纹」）
    const opts = item.options || [];
    if (opts.includes('approve_session')) {
      actions.push({
        label: '本会话都允许',
        reply: 'approve_session',
        style: 'secondary',
      });
    }
    if (opts.includes('approve_task')) {
      actions.push({
        label: '本任务都允许',
        reply: 'approve_task',
        style: 'secondary',
      });
    }
    if (opts.includes('allowlist_call')) {
      actions.push({
        label: '始终允许',
        reply: 'allowlist_call',
        style: 'secondary',
      });
    }
    // P2-4: 命令类工具的白名单按钮（粒度由用户每次点击自主选择）
    if (opts.includes('allowlist_tool')) {
      actions.push({
        label: '白名单·工具级',
        reply: 'allowlist_tool',
        style: 'secondary',
      });
    }
    if (opts.includes('allowlist_command')) {
      actions.push({
        label: '白名单·仅此命令',
        reply: 'allowlist_command',
        style: 'secondary',
      });
    }
    actions.push({ label: '拒绝', reply: 'reject', style: 'danger' });
    return actions;
  }
  if (item.type === 'question') {
    return [
      { label: '确认', reply: 'confirm', style: 'primary' },
      { label: '取消', reply: 'cancel', style: 'secondary' },
    ];
  }
  return [
    { label: '授权', reply: 'authorize', style: 'primary' },
    { label: '拒绝', reply: 'deny', style: 'danger' },
  ];
}

/** 将 Inbox block 注入到聊天消息中（通过 SessionGateway 持久化管线） */
export async function _injectInboxBlock(
  sessionId: string,
  messageId: string | undefined,
  data: Record<string, unknown>
): Promise<void> {
  const { randomUUID } = await import('crypto');
  const gateway = getRuntimeSessionGateway();
  if (!gateway) {
    logger.warn('会话网关未注册，跳过 Inbox 卡片注入', { sessionId });
    return;
  }

  const allMessages = await gateway.getMessages(sessionId);

  // 如果未指定 messageId，自动查找该会话最新的助手消息
  let targetMessageId = messageId;
  if (!targetMessageId) {
    const lastAssistant = allMessages
      .filter((m) => m.role === 'assistant')
      .pop();
    if (!lastAssistant) return;
    targetMessageId = lastAssistant.id;
  }

  // 读取当前消息并追加 inbox block
  const msg = allMessages.find((m) => m.id === targetMessageId);
  if (!msg) return;

  const existingBlocks = (msg.blocks ?? []) as unknown as Record<
    string,
    unknown
  >[];
  const updatedBlocks = [
    ...existingBlocks,
    {
      id: randomUUID(),
      type: 'inbox' as const,
      content: '',
      inboxData: data,
    },
  ];

  await gateway.updateMessage(sessionId, targetMessageId, {
    ...msg,
    blocks: updatedBlocks as unknown as FrontendMessageBlock[],
  });
}
