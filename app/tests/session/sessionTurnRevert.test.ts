import { describe, expect, it } from 'bun:test';
import { planSessionTurnRevert } from '../../../packages/service/src/session/kernel/SessionTurnRevert';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return { type, seq, time: seq, sessionId: 's', data } as LiriEvent;
}

const events: LiriEvent[] = [
  ev(1, 'turn/start', { turn: 1 }),
  ev(2, 'user/message', { content: 'q1', messageId: 'u1' }),
  ev(3, 'assistant/text', { content: 'a1', messageId: 'a1' }),
  ev(4, 'turn/end', { turn: 1, finishReason: 'stop' }),
  ev(5, 'user/message', { content: 'q2', messageId: 'u2' }),
  ev(6, 'turn/start', { turn: 2 }),
  ev(7, 'assistant/text', { content: 'a2', messageId: 'a2' }),
  ev(8, 'turn/end', { turn: 2, finishReason: 'stop' }),
];

describe('turn 级就地 revert 规划（Codex thread/revert 对齐）', () => {
  it('按 turnIndex/turnId 截断到目标轮之前，保留旧日志并生成区间替换事件', () => {
    const byIndex = planSessionTurnRevert(events, { beforeTurnIndex: 2 });
    expect(byIndex).toMatchObject({
      ok: true,
      boundary: 4,
      removedFromSeq: 5,
      removedToSeq: 8,
      removedEventCount: 4,
      targetTurn: { turnNo: 2, turnId: '2', startSeq: 6 },
    });
    if (!byIndex.ok) throw new Error('expected ok');
    expect(byIndex.eventData).toMatchObject({
      phase: 'done',
      compactedRange: { startSeq: 5, endSeq: 8 },
      summary: '',
      summaryEmpty: true,
    });
    expect(byIndex.sourceEventSeqs).toEqual([5, 6, 7, 8]);

    const byId = planSessionTurnRevert(events, { beforeTurnId: '2' });
    expect(byId).toMatchObject({ ok: true, boundary: 4 });
  });

  it('首轮回退 boundary=0；非法/缺失/无可回退事件返回明确失败', () => {
    expect(planSessionTurnRevert(events, { beforeTurnIndex: 1 })).toMatchObject(
      {
        ok: true,
        boundary: 0,
        removedFromSeq: 1,
        removedToSeq: 8,
        removedEventCount: 8,
      }
    );
    expect(planSessionTurnRevert([], { beforeTurnIndex: 1 })).toMatchObject({
      ok: false,
      reason: 'no_events',
    });
    expect(planSessionTurnRevert(events, {})).toMatchObject({
      ok: false,
      reason: 'invalid_target',
    });
    expect(planSessionTurnRevert(events, { beforeTurnIndex: 9 })).toMatchObject(
      { ok: false, reason: 'turn_not_found' }
    );
    expect(
      planSessionTurnRevert(events, { beforeTurnId: 'missing' })
    ).toMatchObject({ ok: false, reason: 'turn_not_found' });
  });
});
