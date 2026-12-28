import type { LiriEvent } from '../types/events';

/**
 * 2026-12-25（对标 Codex thread/revert 的 turn 级历史前缀替换）：
 * 以 append-only `context/compaction` 区间标记隐藏指定 turn 及之后的历史；
 * 旧事件仍完整保留在日志中（不物理删除、不写消息墓碑），后续新事件 seq 大于
 * range.endSeq，派生时自然保留「回退点前缀 + 回退后的新内容」。
 */
export interface SessionTurnRevertTarget {
  beforeTurnId?: string;
  beforeTurnIndex?: number;
}

export interface SessionTurnRevertPlan {
  ok: true;
  boundary: number;
  removedFromSeq: number;
  removedToSeq: number;
  removedEventCount: number;
  targetTurn: { turnNo: number; turnId: string; startSeq: number };
  eventData: Record<string, unknown>;
  sourceEventSeqs: number[];
}

export type SessionTurnRevertFailure = {
  ok: false;
  reason:
    | 'no_events'
    | 'invalid_target'
    | 'turn_not_found'
    | 'nothing_to_revert';
  message: string;
};

interface TurnBoundary {
  turnNo: number;
  turnId: string;
  startSeq: number;
  index: number;
}

function turnIdOf(ev: LiriEvent, fallbackTurnNo: number): string {
  const data = (ev.data ?? {}) as Record<string, unknown>;
  if (typeof data.turnId === 'string' && data.turnId.length > 0) {
    return data.turnId;
  }
  if (typeof data.turn === 'string' && data.turn.length > 0) {
    return data.turn;
  }
  return String(
    typeof data.turn === 'number' && Number.isFinite(data.turn)
      ? data.turn
      : fallbackTurnNo
  );
}

export function planSessionTurnRevert(
  events: readonly LiriEvent[],
  target: SessionTurnRevertTarget
): SessionTurnRevertPlan | SessionTurnRevertFailure {
  if (events.length === 0) {
    return { ok: false, reason: 'no_events', message: 'session has no events' };
  }
  const hasId =
    typeof target.beforeTurnId === 'string' &&
    target.beforeTurnId.trim().length > 0;
  const hasIndex =
    typeof target.beforeTurnIndex === 'number' &&
    Number.isInteger(target.beforeTurnIndex) &&
    target.beforeTurnIndex >= 1;
  if (!hasId && !hasIndex) {
    return {
      ok: false,
      reason: 'invalid_target',
      message: 'beforeTurnId or positive integer beforeTurnIndex is required',
    };
  }
  const turns: TurnBoundary[] = [];
  let turnCounter = 0;
  for (const ev of events) {
    if (ev.type !== 'turn/start') continue;
    turnCounter += 1;
    const data = (ev.data ?? {}) as Record<string, unknown>;
    const turnNo =
      typeof data.turn === 'number' &&
      Number.isInteger(data.turn) &&
      data.turn > 0
        ? data.turn
        : turnCounter;
    turns.push({
      turnNo,
      turnId: turnIdOf(ev, turnNo),
      startSeq: ev.seq,
      index: turnCounter,
    });
  }
  const matched = hasId
    ? turns.find((t) => t.turnId === target.beforeTurnId!.trim())
    : turns[target.beforeTurnIndex! - 1];
  if (!matched) {
    return {
      ok: false,
      reason: 'turn_not_found',
      message: hasId
        ? `turn not found: ${target.beforeTurnId}`
        : `turn index out of range: ${target.beforeTurnIndex}`,
    };
  }
  // boundary = 目标 turn 之前最后一个 turn/end（若目标为第一轮则为 0）
  let boundary = 0;
  for (const ev of events) {
    if (ev.seq >= matched.startSeq) break;
    if (ev.type === 'turn/end') boundary = ev.seq;
  }
  const removedFromSeq = boundary + 1;
  const removedToSeq = events[events.length - 1].seq;
  if (removedToSeq < removedFromSeq) {
    return {
      ok: false,
      reason: 'nothing_to_revert',
      message: 'no events after revert boundary',
    };
  }
  const removedEvents = events.filter(
    (ev) => ev.seq >= removedFromSeq && ev.seq <= removedToSeq
  );
  return {
    ok: true,
    boundary,
    removedFromSeq,
    removedToSeq,
    removedEventCount: removedEvents.length,
    targetTurn: {
      turnNo: matched.turnNo,
      turnId: matched.turnId,
      startSeq: matched.startSeq,
    },
    eventData: {
      phase: 'done',
      compactedRange: {
        startSeq: removedFromSeq,
        endSeq: removedToSeq,
      },
      summary: '',
      summaryEmpty: true,
      message: `turn revert before ${matched.turnId} (removed ${removedEvents.length} events)`,
    },
    sourceEventSeqs: removedEvents.map((ev) => ev.seq),
  };
}
