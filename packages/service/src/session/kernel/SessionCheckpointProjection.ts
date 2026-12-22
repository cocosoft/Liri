/**
 * 阶段 P2（2026-12-22）：从事件流重建会话检查点投影（纯逻辑，可丢弃可重建）。
 *
 * 复用 `deriveSessionSurface` / `projectSessionSummary` / 不变量回放：
 * 消息、标题、工作目录、会话状态、尾部 seq 全部来自事件，不依赖旧 metadata 缓存。
 */
import { DataSessionStatus } from '@openliri/kernel';
import type { LiriEvent } from '../types/events';
import type {
  SessionCheckpoint,
} from '../types/checkpoint';
import type {
  SessionMetadata,
} from '../types/session';
import type { Message } from '../types/message';
import { MessageRole } from '../types/message';
import { deriveSessionSurface } from './SessionSurfaceProjection';
import {
  projectSessionSummary,
  type SessionSummaryProjection,
} from './SessionQueryProjection';

export interface DeriveKernelCheckpointParams {
  checkpointId: string;
  label?: string;
  description?: string;
  createdAt?: number;
  autoCreated?: boolean;
  tokenCount?: number;
  /** 附加 metadata（如 abortRecovery 标记），与事件派生字段合并 */
  metadata?: Record<string, unknown>;
}

function roleOf(role: string): MessageRole {
  if (role === 'user') return MessageRole.USER;
  if (role === 'assistant') return MessageRole.ASSISTANT;
  if (role === 'tool') return MessageRole.TOOL;
  if (role === 'system') return MessageRole.SYSTEM;
  return MessageRole.ASSISTANT;
}

function stateOf(summary: SessionSummaryProjection): DataSessionStatus {
  if (
    summary.suspendedTurnId !== null ||
    summary.sessionStatus === String(DataSessionStatus.REQUIRES_ACTION)
  ) {
    return DataSessionStatus.REQUIRES_ACTION;
  }
  if (
    summary.openTurnId !== null ||
    summary.sessionStatus === String(DataSessionStatus.RUNNING)
  ) {
    return DataSessionStatus.RUNNING;
  }
  return DataSessionStatus.IDLE;
}

export function deriveKernelCheckpointFromEvents(
  events: readonly LiriEvent[],
  params: DeriveKernelCheckpointParams
): SessionCheckpoint {
  const summary = projectSessionSummary(events);
  const surface = deriveSessionSurface(events);
  const sessionId = summary.sessionId;
  const messages: Message[] = surface.messages.map((m) => ({
    id: m.id,
    role: roleOf(m.role),
    content: m.content ?? '',
    createdAt: new Date(m.timestamp),
    updatedAt: new Date(m.timestamp),
    ...(m.startedAt !== undefined
      ? { startedAt: new Date(m.startedAt) }
      : {}),
    ...(m.tool_calls !== undefined ? { tool_calls: m.tool_calls } : {}),
    ...(m.blocks !== undefined
      ? { blocks: m.blocks as Array<Record<string, unknown>> }
      : {}),
    ...(m.metadata !== undefined ? { metadata: m.metadata } : {}),
    ...(m.lastEventSeq !== undefined
      ? { lastEventSeq: m.lastEventSeq }
      : {}),
    sessionId,
  })) as Message[];

  const metadata = {
    title: summary.title ?? '',
    ...(summary.workspacePath !== undefined
      ? { workspacePath: summary.workspacePath }
      : {}),
    kernelLastSeq: summary.lastSeq,
    messageCount: summary.messageCount,
    roundCount: summary.roundCount,
    ...(params.metadata ?? {}),
  } as unknown as SessionMetadata;

  return {
    id: params.checkpointId,
    sessionId,
    ...(params.label !== undefined ? { label: params.label } : {}),
    ...(params.description !== undefined
      ? { description: params.description }
      : {}),
    createdAt: params.createdAt ?? Date.now(),
    messages,
    metadata,
    state: stateOf(summary),
    ...(params.tokenCount !== undefined
      ? { tokenCount: params.tokenCount }
      : {}),
    autoCreated: params.autoCreated ?? false,
  };
}
