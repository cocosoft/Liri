/**
 * 活跃子代理信箱纯逻辑（followup_task → 引擎 messageSource 消费）。
 * 抽出以保持 AgentTool.ts 在 R04-001 2000 行上限内。
 */
export type AgentMailbox = Array<{ role: 'user'; content: string }>;

export interface MailboxDelivery {
  delivered: boolean;
  queued: boolean;
  reason?: string;
}

export function deliverToMailbox(
  mailboxes: Map<string, AgentMailbox>,
  activeRuns: ReadonlyArray<{ id: string; name: string }>,
  agentId: string,
  content: string
): MailboxDelivery {
  const text = content.trim();
  if (!text) {
    return { delivered: false, queued: false, reason: '消息内容不能为空' };
  }
  let mailbox = mailboxes.get(agentId);
  if (!mailbox) {
    const match = activeRuns.find(
      (item) => item.name === agentId || item.id === agentId
    );
    if (match) mailbox = mailboxes.get(match.id);
  }
  if (!mailbox) {
    return {
      delivered: false,
      queued: false,
      reason: `未找到活跃子代理信箱: ${agentId}`,
    };
  }
  mailbox.push({ role: 'user', content: text });
  return { delivered: true, queued: true };
}
