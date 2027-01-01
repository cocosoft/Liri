/**
 * 阶段 P3（2026-12-22）：新内核事件日志反向导出为旧 messages.jsonl 投影。
 *
 * 用途：内核事件派生 legacy 消息/事件（读路径与只读诊断用）；导出完全由事件派生（可重建），不作为双轨回退写路径。
 */
import fs from 'fs/promises';
import type { LiriEvent } from '../types/events';
import type { UnifiedMessage, MessageMetadata } from '../types/UnifiedMessage';
import { MessageType, MessageRole } from '../types/UnifiedMessage';
import type { SessionPersistencePort } from '../contracts/sessionPersistenceContract';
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

export function exportKernelEventsToLegacyMessages(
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

export function serializeLegacyMessagesJsonl(
  messages: readonly UnifiedMessage[]
): string {
  if (messages.length === 0) return '';
  return `${messages.map((m) => JSON.stringify(m)).join('\n')}\n`;
}

export interface KernelLegacyExportResult {
  sessionId: string;
  messages: number;
  outputPath: string;
}

export async function exportKernelSessionToLegacyFile(
  port: SessionPersistencePort,
  sessionId: string,
  outputPath: string,
  overlay?: SessionProjectionOverlay | null
): Promise<KernelLegacyExportResult> {
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const event of reader.readAll()) {
      events.push(event);
    }
  } finally {
    await reader.close();
  }
  const messages = exportKernelEventsToLegacyMessages(events, overlay);
  await fs.writeFile(
    outputPath,
    serializeLegacyMessagesJsonl(messages),
    'utf-8'
  );
  return { sessionId, messages: messages.length, outputPath };
}

