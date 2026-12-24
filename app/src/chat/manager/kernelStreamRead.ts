/**
 * 阶段 P3（2026-12-22）：新内核会读路径钩子类型与纯函数助手。
 *
 * `readSessionEvents(sessionId)` 返回 null 表示该会话仍由旧链承载（调用方回退旧读取）；
 * 返回事件数组表示内核接管读取（可为空数组）。
 */
import type { LiriEvent } from '@modules/session/types/events';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';
import { exportKernelEventsToLegacyMessages } from '@modules/session/kernel/KernelLegacyExport';
import type { SessionProjectionOverlay } from '@modules/session/kernel/SessionMessageProjectionOverlay';

export interface KernelSessionReadHook {
  readSessionEvents(sessionId: string): Promise<LiriEvent[] | null>;
  readSessionMessages(sessionId: string): Promise<UnifiedMessage[] | null>;
  isKernelSession?(sessionId: string): Promise<boolean>;
  readSessionGeneration?(sessionId: string): Promise<number | null>;
  readSessionSizeBytes?(sessionId: string): Promise<number | null>;
}

export function deriveKernelMessages(
  events: readonly LiriEvent[],
  overlay?: SessionProjectionOverlay | null
): UnifiedMessage[] {
  return exportKernelEventsToLegacyMessages(events, overlay);
}

export function maxTurnFromKernelEvents(events: readonly LiriEvent[]): number {
  let maxTurn = 0;
  for (const event of events) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') continue;
    const turn = (event.data as { turn?: unknown } | undefined)?.turn;
    if (typeof turn === 'number' && Number.isFinite(turn) && turn > maxTurn) {
      maxTurn = turn;
    }
  }
  return maxTurn;
}
