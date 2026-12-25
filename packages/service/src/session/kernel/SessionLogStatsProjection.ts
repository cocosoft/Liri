import type { LiriEvent } from '../types/events';
import {
  deriveSessionStats,
  type EventSessionStats,
} from '../storage/EventMessageDeriver';

export interface SessionLogStats extends EventSessionStats {
  turns: number;
  toolCalls: number;
  steps: number;
  llmRequests: number;
  llmWallMs: number;
  toolWallMs: number;
  firstTokenMs?: number;
  decodeMs?: number;
  lastSeq: number;
}

/**
 * 全日志会话统计投影（2026-12-25）：口径来自完整 durable log，不受分页/100k 截断影响。
 */
export function deriveSessionLogStats(
  events: readonly LiriEvent[]
): SessionLogStats {
  const base = deriveSessionStats([...events]);
  let steps = 0;
  let llmRequests = 0;
  let llmWallMs = 0;
  let toolWallMs = 0;
  let firstTokenMs: number | undefined;
  let decodeMs = 0;
  for (const ev of events) {
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.type === 'request/start') {
      steps += 1;
      llmRequests += 1;
    } else if (ev.type === 'request/end') {
      if (typeof data.durationMs === 'number' && data.durationMs >= 0) {
        llmWallMs += data.durationMs;
      }
    } else if (ev.type === 'metric/timing') {
      const stage = typeof data.stage === 'string' ? data.stage : '';
      const duration =
        typeof data.duration === 'number' && data.duration >= 0
          ? data.duration
          : 0;
      if (stage === 'tool') toolWallMs += duration;
      if (firstTokenMs === undefined && typeof data.ttft === 'number') {
        firstTokenMs = data.ttft;
      }
      if (typeof data.tokens === 'number' && typeof data.duration === 'number') {
        decodeMs += data.duration;
      }
    }
  }
  const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  return {
    ...base,
    turns: base.turnCount,
    toolCalls: base.toolCallCount,
    steps,
    llmRequests,
    llmWallMs,
    toolWallMs,
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    ...(decodeMs > 0 ? { decodeMs } : {}),
    lastSeq,
  };
}
