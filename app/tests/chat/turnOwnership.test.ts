// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-1 / B15 回合所有权回归：
 * - 提取所有未闭合轮（含重叠历史）；
 * - 新回合前按 turn 升序显式收口：挂起轮写 abandoned + turn/end，其余残留轮补 turn/end；
 * - 半收口（已有 abandoned 缺 turn/end）只补 turn/end；收口失败如实返回 failedTurns。
 */
import { describe, expect, it } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery } from '@modules/session';
import {
  TURN_SUPERSEDED_BY_USER_INPUT_REASON,
  closeSupersededTurnsBeforeNewTurn,
  findOpenTurns,
  type TurnOwnershipPorts,
} from '../../src/chat/services/turnOwnership';

const SESSION_ID = 'sess-turn-ownership';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    seq,
    time: 1_000 + seq,
    sessionId: SESSION_ID,
    data,
  } as unknown as LiriEvent;
}

function createHarness(
  initialEvents: LiriEvent[],
  opts: {
    failTurnEnd?: number;
    expireApprovalCard?: (inboxId: string) => Promise<void>;
  } = {}
) {
  const events = [...initialEvents];
  const appended: LiriEvent[] = [];
  const ports: TurnOwnershipPorts = {
    sessionId: SESSION_ID,
    now: () => 50_000,
    ...(opts.expireApprovalCard
      ? { expireApprovalCard: opts.expireApprovalCard }
      : {}),
    readEvents: async (query: EventLogQuery) => {
      const from = query.fromSeq ?? 1;
      const limit = query.limit ?? 10_000;
      const types = query.types ? new Set(query.types) : null;
      return events
        .filter((e) => (e.seq ?? 0) >= from && (!types || types.has(e.type)))
        .slice(0, limit);
    },
    appendEvent: async (event: LiriEvent) => {
      const data = event.data as { turn?: number };
      if (
        event.type === 'turn/end' &&
        opts.failTurnEnd !== undefined &&
        data.turn === opts.failTurnEnd
      ) {
        return { ok: false, reason: 'io_failed', tailSeq: 0 };
      }
      const nextSeq =
        events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0) + 1;
      const stored = { ...event, seq: nextSeq } as LiriEvent;
      events.push(stored);
      appended.push(stored);
      return { ok: true, tailSeq: nextSeq };
    },
  };
  return { events, appended, ports };
}

describe('P0-1 回合所有权：未闭合轮识别', () => {
  it('重叠历史（turn 4 挂起未闭合 / turn 5 已闭合 / turn 16 挂起）⇒ 返回 [4,16]', () => {
    const events = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 4,
        suspendedAtCallSeq: 10,
      }),
      ev(3, 'turn/start', { turn: 5 }),
      ev(4, 'turn/end', {
        turn: 5,
        finishReason: 'stop',
        terminationReason: 'completed',
      }),
      ev(5, 'turn/start', { turn: 16 }),
      ev(6, 'session/suspension', {
        phase: 'suspended',
        turn: 16,
        suspendedAtCallSeq: 20,
      }),
    ];
    const open = findOpenTurns(events);
    expect(open.map((t) => t.turn)).toEqual([4, 16]);
    expect(open[0]).toMatchObject({
      turn: 4,
      suspended: true,
      suspendedAtCallSeq: 10,
    });
    expect(open[1]).toMatchObject({
      turn: 16,
      suspended: true,
      suspendedAtCallSeq: 20,
    });
  });

  it('resumed/expired/abandoned 清除挂起；turn/end 关闭轮次', () => {
    const events = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 }),
      ev(3, 'session/suspension', { phase: 'resumed', turn: 1 }),
      ev(4, 'turn/start', { turn: 2 }),
      ev(5, 'session/suspension', {
        phase: 'abandoned',
        turn: 2,
        reason: 'approval_not_resumed',
      }),
      ev(6, 'turn/start', { turn: 3 }),
      ev(7, 'turn/end', { turn: 3, finishReason: 'stop' }),
    ];
    const open = findOpenTurns(events);
    expect(open.map((t) => t.turn)).toEqual([1, 2]);
    expect(open[0].suspended).toBe(false);
    expect(open[1]).toMatchObject({
      suspended: false,
      hasCloseoutSuspension: true,
      existingCloseoutReason: 'approval_not_resumed',
    });
  });
});

describe('P0-1 回合所有权：新回合前显式收口', () => {
  it('挂起轮 + 残留未闭合轮 ⇒ 按 turn 升序收口（挂起轮写 abandoned + turn/end）', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 4,
        suspendedAtCallSeq: 10,
      }),
      ev(3, 'turn/start', { turn: 5 }),
      ev(4, 'turn/end', {
        turn: 5,
        finishReason: 'stop',
        terminationReason: 'completed',
      }),
      ev(5, 'turn/start', { turn: 16 }),
      ev(6, 'session/suspension', {
        phase: 'suspended',
        turn: 16,
        suspendedAtCallSeq: 20,
      }),
    ];
    const { appended, ports } = createHarness(initial);

    const result = await closeSupersededTurnsBeforeNewTurn(ports);

    expect(result).toEqual({
      closedTurns: [4, 16],
      failedTurns: [],
      closedSuspendedTurns: [4, 16],
    });
    expect(appended.map((e) => e.type)).toEqual([
      'session/suspension',
      'turn/end',
      'session/suspension',
      'turn/end',
    ]);
    expect(appended[0].data).toMatchObject({
      phase: 'abandoned',
      turn: 4,
      reason: TURN_SUPERSEDED_BY_USER_INPUT_REASON,
      terminationReason: TURN_SUPERSEDED_BY_USER_INPUT_REASON,
      suspendedAtCallSeq: 10,
    });
    expect(appended[1].data).toEqual({
      turn: 4,
      finishReason: 'canceled',
      terminationReason: TURN_SUPERSEDED_BY_USER_INPUT_REASON,
    });
    expect(appended[2].data).toMatchObject({
      phase: 'abandoned',
      turn: 16,
    });
    expect(appended[3].data).toEqual({
      turn: 16,
      finishReason: 'canceled',
      terminationReason: TURN_SUPERSEDED_BY_USER_INPUT_REASON,
    });
  });

  it('半收口轮（已有 abandoned 结案 suspension、缺 turn/end）⇒ 只补 turn/end，保留原归因', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'session/suspension', {
        phase: 'abandoned',
        turn: 4,
        reason: 'approval_not_resumed',
        terminationReason: 'approval_not_resumed',
      }),
    ];
    const { appended, ports } = createHarness(initial);

    const result = await closeSupersededTurnsBeforeNewTurn(ports);

    expect(result).toEqual({
      closedTurns: [4],
      failedTurns: [],
      closedSuspendedTurns: [4],
    });
    expect(appended.map((e) => e.type)).toEqual(['turn/end']);
    expect(appended[0].data).toEqual({
      turn: 4,
      finishReason: 'canceled',
      terminationReason: 'approval_not_resumed',
    });
  });

  it('旧挂起轮被取代 ⇒ abandoned 事件带 inboxId/toolCallId 并作废待审批卡', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 6 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 6,
        suspendedAtCallSeq: 1390,
        toolCallId: 'tc-1390',
        inboxId: 'inbox-1390',
      }),
    ];
    const expired: string[] = [];
    const { appended, ports } = createHarness(initial, {
      expireApprovalCard: async (inboxId) => {
        expired.push(inboxId);
      },
    });

    const result = await closeSupersededTurnsBeforeNewTurn(ports);

    expect(result.closedSuspendedTurns).toEqual([6]);
    expect(appended[0].data).toMatchObject({
      phase: 'abandoned',
      turn: 6,
      inboxId: 'inbox-1390',
      toolCallId: 'tc-1390',
    });
    expect(expired).toEqual(['inbox-1390']);
  });

  it('半收口轮仍带 inboxId ⇒ 补 turn/end 时同样作废待审批卡', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 6 }),
      ev(2, 'session/suspension', {
        phase: 'abandoned',
        turn: 6,
        reason: 'superseded_by_user_input',
        inboxId: 'inbox-half',
      }),
    ];
    const expired: string[] = [];
    const { ports } = createHarness(initial, {
      expireApprovalCard: async (inboxId) => {
        expired.push(inboxId);
      },
    });

    const result = await closeSupersededTurnsBeforeNewTurn(ports);

    expect(result.closedTurns).toEqual([6]);
    expect(expired).toEqual(['inbox-half']);
  });

  it('审批卡作废失败不阻断回合收口', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 6 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 6,
        inboxId: 'inbox-fail',
      }),
    ];
    const { appended, ports } = createHarness(initial, {
      expireApprovalCard: async () => {
        throw new Error('db locked');
      },
    });

    const result = await closeSupersededTurnsBeforeNewTurn(ports);

    expect(result).toEqual({
      closedTurns: [6],
      failedTurns: [],
      closedSuspendedTurns: [6],
    });
    expect(appended.map((e) => e.type)).toEqual([
      'session/suspension',
      'turn/end',
    ]);
  });

  it('收口失败 ⇒ 返回 failedTurns（调用方 fail-closed 拒绝开新轮）', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 }),
    ];
    const { ports } = createHarness(initial, { failTurnEnd: 1 });

    const result = await closeSupersededTurnsBeforeNewTurn(ports);

    expect(result).toEqual({
      closedTurns: [],
      failedTurns: [1],
      closedSuspendedTurns: [],
    });
  });

  it('后台来源遇到挂起轮 ⇒ 拒绝取代且不作废审批卡（fail-closed）', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 9 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 9,
        inboxId: 'inbox-bg',
      }),
    ];
    const expired: string[] = [];
    const { appended, ports } = createHarness(initial, {
      expireApprovalCard: async (inboxId) => {
        expired.push(inboxId);
      },
    });

    const result = await closeSupersededTurnsBeforeNewTurn({
      ...ports,
      source: 'background',
    });

    expect(result).toEqual({
      closedTurns: [],
      failedTurns: [9],
      closedSuspendedTurns: [],
    });
    expect(appended).toEqual([]);
    expect(expired).toEqual([]);
  });
});
