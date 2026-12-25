import type { LiriEvent } from '../types/events';
import { makeEventRevision } from './SessionObservation';

export interface SessionTurnOutlineEntry {
  turnIndex: number;
  turnId?: string;
  startSeq: number;
  endSeq: number | null;
  status: 'open' | 'settled';
  userPreview: string;
  assistantPreview: string;
}

export interface SessionTurnOutline {
  turns: SessionTurnOutlineEntry[];
  totalTurns: number;
  lastSeq: number;
  eventRevision: string;
}

const PREVIEW_MAX = 60;

function preview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > PREVIEW_MAX
    ? `${normalized.slice(0, PREVIEW_MAX)}…`
    : normalized;
}

/**
 * 全日志 turn outline（对齐 DSH session-turn-outline）：
 * - 每个已开始 turn 都有精确 startSeq（供按事件 seq 回页加载）；
 * - 预览排除注入上下文/tool 结果；未结算 turn 不提前暴露 assistant 预览。
 */
export function deriveSessionTurnOutline(
  events: readonly LiriEvent[],
  generation = 1
): SessionTurnOutline {
  const entries: SessionTurnOutlineEntry[] = [];
  const byTurn = new Map<number, SessionTurnOutlineEntry>();
  const userTextByTurn = new Map<number, string>();
  const assistantTextByTurn = new Map<number, string>();
  let current: SessionTurnOutlineEntry | null = null;
  let currentTurnKey = 0;
  let seqCounter = 0;
  for (const ev of events) {
    seqCounter += 1;
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.type === 'turn/start') {
      const turnNo =
        typeof data.turn === 'number' && data.turn > 0
          ? data.turn
          : entries.length + 1;
      current = {
        turnIndex: turnNo,
        ...(typeof data.turn === 'string' || typeof data.turn === 'number'
          ? { turnId: String(data.turn) }
          : {}),
        startSeq: ev.seq,
        endSeq: null,
        status: 'open',
        userPreview: '',
        assistantPreview: '',
      };
      entries.push(current);
      byTurn.set(turnNo, current);
      currentTurnKey = turnNo;
      userTextByTurn.set(turnNo, '');
      assistantTextByTurn.set(turnNo, '');
    } else if (ev.type === 'user/message') {
      if (!current) continue;
      const content = typeof data.content === 'string' ? data.content : '';
      userTextByTurn.set(
        currentTurnKey,
        (userTextByTurn.get(currentTurnKey) ?? '') + content
      );
    } else if (ev.type === 'assistant/text') {
      if (!current) continue;
      const content = typeof data.content === 'string' ? data.content : '';
      if (data.replace === true) {
        assistantTextByTurn.set(currentTurnKey, content);
      } else {
        assistantTextByTurn.set(
          currentTurnKey,
          (assistantTextByTurn.get(currentTurnKey) ?? '') + content
        );
      }
    } else if (ev.type === 'assistant/text-batch') {
      if (!current) continue;
      const content = typeof data.content === 'string' ? data.content : '';
      assistantTextByTurn.set(
        currentTurnKey,
        (assistantTextByTurn.get(currentTurnKey) ?? '') + content
      );
    } else if (ev.type === 'turn/end') {
      const turnNo =
        typeof data.turn === 'number' ? data.turn : currentTurnKey;
      const target = byTurn.get(turnNo) ?? current;
      if (!target) continue;
      target.endSeq = ev.seq;
      target.status = 'settled';
      target.userPreview = preview(userTextByTurn.get(turnNo) ?? '');
      target.assistantPreview = preview(assistantTextByTurn.get(turnNo) ?? '');
      if (current && current.turnIndex === turnNo) current = null;
    }
  }
  // 未闭合 turn 不提前展示 assistant 预览（settled 才展示）
  for (const e of entries) {
    if (e.status === 'open') {
      e.userPreview = preview(userTextByTurn.get(e.turnIndex) ?? '');
      e.assistantPreview = '';
    }
  }
  const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  return {
    turns: entries,
    totalTurns: entries.length,
    lastSeq,
    eventRevision: makeEventRevision(generation, lastSeq, seqCounter),
  };
}
