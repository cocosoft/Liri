/**
 * unifiedMessageProjection —— 聊天消息 → 投影消息（压缩写回用，单一实现）
 *
 * 2026-12-29：自 `orchestratorHost.ts` 外移（原函数逐字迁移），供 orchestratorHost（再导出）、
 * manualCompaction、taorContextWiring 共用；独立成模块以消除 taorContextWiring ↔ orchestratorHost
 * 的运行时循环依赖。
 */
import type { Message } from '@modules/session/types/message';
import {
  MessageRole as SessionMessageRole,
  MessageType as SessionMessageType,
  type UnifiedMessage,
} from '@modules/session/types/UnifiedMessage';
import { asWiringHost } from './wiringHostGuard';

export function toUnifiedMessageForProjection(
  sessionId: string,
  m: Message
): UnifiedMessage {
  const role = String(m.role);
  const timestamp =
    m.createdAt instanceof Date ? m.createdAt.getTime() : Date.now();
  const metadata: Record<string, unknown> = { ...(m.metadata ?? {}) };
  if (m.tool_calls) metadata.tool_calls = m.tool_calls;
  if (m.toolCallId) metadata.toolCallId = m.toolCallId;
  // 合成消息（snip 边界）可能没有 id ⇒ 投影行必须有 id，否则读侧 Map 会互相覆盖
  const id =
    typeof m.id === 'string' && m.id.length > 0
      ? m.id
      : `msg-compact-${timestamp}-${Math.random().toString(36).slice(2, 8)}`;
  const type =
    role === 'user'
      ? SessionMessageType.USER
      : role === 'tool'
        ? SessionMessageType.TOOL_RESULT
        : role === 'system'
          ? SessionMessageType.SYSTEM
          : SessionMessageType.ASSISTANT;
  const msgRole =
    role === 'user'
      ? SessionMessageRole.USER
      : role === 'tool'
        ? SessionMessageRole.TOOL
        : role === 'system'
          ? SessionMessageRole.SYSTEM
          : SessionMessageRole.ASSISTANT;
  return {
    id,
    sessionId,
    type,
    role: msgRole,
    content: typeof m.content === 'string' ? m.content : '',
    timestamp,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(m.blocks
      ? {
          blocks: asWiringHost<NonNullable<UnifiedMessage['blocks']>>(m.blocks),
        }
      : {}),
    ...(m.finishReason ? { finishReason: m.finishReason } : {}),
    ...(typeof m.lastEventSeq === 'number'
      ? { lastEventSeq: m.lastEventSeq }
      : {}),
  };
}
