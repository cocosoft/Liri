/**
 * 内核事件日志 → 消息投影（读路径与只读诊断共用）。
 *
 * 用途：由内核事件派生消息视图（可重建），不是第二事实源/写路径。
 */
import type { LiriEvent } from '../types/events';
import type { UnifiedMessage, MessageMetadata } from '../types/UnifiedMessage';
import { MessageType, MessageRole } from '../types/UnifiedMessage';
import { deriveSessionSurface } from './SessionSurfaceProjection';
import type { SessionProjectionOverlay } from './SessionMessageProjectionOverlay';

function roleToEnum(role: string): MessageRole {
  if (role === 'user') return MessageRole.USER;
  if (role === 'assistant') return MessageRole.ASSISTANT;
  if (role === 'system') return MessageRole.SYSTEM;
  if (role === 'tool') return MessageRole.TOOL;
  return MessageRole.ASSISTANT;
}

function roleToType(role: string): MessageType {
  if (role === 'user') return MessageType.USER;
  if (role === 'assistant') return MessageType.ASSISTANT;
  if (role === 'system') return MessageType.SYSTEM;
  if (role === 'tool') return MessageType.TOOL_RESULT;
  return MessageType.ASSISTANT;
}

export function projectKernelEventsToMessages(
  events: readonly LiriEvent[],
  overlay?: SessionProjectionOverlay | null
): UnifiedMessage[] {
  const projection = deriveSessionSurface(events, overlay);
  const sessionId = events[0]?.sessionId ?? '';
  return projection.messages.map((message) => {
    const metadata = {
      ...((message.metadata ?? {}) as Record<string, unknown>),
      ...(message.finishReason !== undefined
        ? { finishReason: message.finishReason }
        : {}),
      ...(message.tool_calls !== undefined
        ? { tool_calls: message.tool_calls }
        : {}),
    } as MessageMetadata;
    const out: UnifiedMessage = {
      id: message.id,
      sessionId,
      type: roleToType(message.role),
      role: roleToEnum(message.role),
      content: message.content ?? '',
      timestamp: message.timestamp,
      ...(message.startedAt !== undefined
        ? { startedAt: message.startedAt }
        : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(message.blocks !== undefined
        ? {
            blocks: message.blocks as unknown as UnifiedMessage['blocks'],
          }
        : {}),
      ...(message.finishReason !== undefined
        ? { finishReason: message.finishReason }
        : {}),
      ...(message.lastEventSeq !== undefined
        ? { lastEventSeq: message.lastEventSeq }
        : {}),
    };
    return out;
  });
}



