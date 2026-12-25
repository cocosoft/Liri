import type { LiriEvent } from '../types/events';
import { REQUEST_END_OUTCOME } from '../types/eventPayloads';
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
  /** 请求级 token 遥测（来自 metric/timing stage=request） */
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  /** request/end outcome=error / aborted 计数 */
  llmErrorCount: number;
  llmAbortedCount: number;
  /** tool/result isError=true 计数 */
  toolErrorCount: number;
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
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let fallbackTotalTokens = 0;
  let llmErrorCount = 0;
  let llmAbortedCount = 0;
  let toolErrorCount = 0;
  for (const ev of events) {
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.type === 'request/start') {
      steps += 1;
      llmRequests += 1;
    } else if (ev.type === 'request/end') {
      if (typeof data.durationMs === 'number' && data.durationMs >= 0) {
        llmWallMs += data.durationMs;
      }
      if (data.outcome === REQUEST_END_OUTCOME.error) llmErrorCount += 1;
      else if (data.outcome === REQUEST_END_OUTCOME.aborted) {
        llmAbortedCount += 1;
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
      const hasRequestUsage =
        typeof data.inputTokens === 'number' ||
        typeof data.outputTokens === 'number';
      if (typeof data.inputTokens === 'number' && data.inputTokens >= 0) {
        promptTokens += data.inputTokens;
      }
      if (typeof data.outputTokens === 'number' && data.outputTokens >= 0) {
        completionTokens += data.outputTokens;
      }
      if (
        typeof data.cacheReadTokens === 'number' &&
        data.cacheReadTokens >= 0
      ) {
        cacheReadTokens += data.cacheReadTokens;
      }
      if (
        typeof data.cacheCreationTokens === 'number' &&
        data.cacheCreationTokens >= 0
      ) {
        cacheCreationTokens += data.cacheCreationTokens;
      }
      if (!hasRequestUsage && typeof data.tokens === 'number' && data.tokens >= 0) {
        fallbackTotalTokens += data.tokens;
      }
    } else if (ev.type === 'tool/result' && data.isError === true) {
      toolErrorCount += 1;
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
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens: promptTokens + completionTokens + fallbackTotalTokens,
    llmErrorCount,
    llmAbortedCount,
    toolErrorCount,
    lastSeq,
  };
}
