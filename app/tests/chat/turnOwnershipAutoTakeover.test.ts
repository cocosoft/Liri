// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #2622：PDCA 自动接管（auto_takeover）收口旧轮的归因回归。
 *
 * 父轮已完整输出正文、仅剩 `turn/end` 未落盘时，自动接管开启新轮不得把父轮写成
 * `canceled / superseded_by_user_input`（前端会显示“回复已中断”）；应使用独立归因
 * `superseded_by_auto_takeover` 并以正常收尾 `stop` 结案。
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery } from '@modules/session';
import {
  TURN_SUPERSEDED_BY_AUTO_TAKEOVER_REASON,
  TURN_SUPERSEDED_BY_USER_INPUT_REASON,
  closeSupersededTurnsBeforeNewTurn,
  type TurnOwnershipPorts,
} from '../../src/chat/services/turnOwnership';
import { beginTurn } from '../../src/chat/services/turnRuntime';
import {
  __resetTurnEndRegistry,
  hasTurnEnded,
} from '../../src/chat/turnEndRegistry';

const SESSION_ID = 'sess-turn-auto-takeover';

beforeEach(() => {
  __resetTurnEndRegistry();
});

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

function createHarness(initialEvents: LiriEvent[]) {
  const events = [...initialEvents];
  const appended: LiriEvent[] = [];
  const ports: TurnOwnershipPorts = {
    sessionId: SESSION_ID,
    now: () => 50_000,
    readEvents: async (query: EventLogQuery) => {
      const from = query.fromSeq ?? 1;
      const limit = query.limit ?? 10_000;
      const types = query.types ? new Set(query.types) : null;
      return events
        .filter((e) => (e.seq ?? 0) >= from && (!types || types.has(e.type)))
        .slice(0, limit);
    },
    appendEvent: async (event: LiriEvent) => {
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

describe('#2622 自动接管收口语义', () => {
  it('父轮未闭合 + auto_takeover ⇒ stop + superseded_by_auto_takeover（不写 canceled）', async () => {
    const { appended, ports } = createHarness([
      ev(1, 'turn/start', { turn: 3 }),
    ]);

    const result = await closeSupersededTurnsBeforeNewTurn({
      ...ports,
      source: 'auto_takeover',
    });

    expect(result).toEqual({
      closedTurns: [3],
      failedTurns: [],
      closedSuspendedTurns: [],
    });
    const turnEnd = appended.find((e) => e.type === 'turn/end');
    expect(turnEnd).toBeDefined();
    const data = turnEnd!.data as {
      turn: number;
      finishReason: string;
      terminationReason: string;
    };
    expect(data.turn).toBe(3);
    expect(data.finishReason).toBe('stop');
    expect(data.terminationReason).toBe(
      TURN_SUPERSEDED_BY_AUTO_TAKEOVER_REASON
    );
    expect(data.terminationReason).not.toBe(
      TURN_SUPERSEDED_BY_USER_INPUT_REASON
    );
    // auto_takeover 收口的父轮必须同步登记已闭合，流式收尾据此跳过重复 turn/end
    expect(hasTurnEnded(SESSION_ID, 3)).toBe(true);
  });

  it('普通用户输入语义保持不变（仍是 canceled + superseded_by_user_input）', async () => {
    const { appended, ports } = createHarness([
      ev(1, 'turn/start', { turn: 3 }),
    ]);

    await closeSupersededTurnsBeforeNewTurn(ports);

    const data = appended.find((e) => e.type === 'turn/end')!.data as {
      finishReason: string;
      terminationReason: string;
    };
    expect(data.finishReason).toBe('canceled');
    expect(data.terminationReason).toBe(TURN_SUPERSEDED_BY_USER_INPUT_REASON);
  });

  it('auto_takeover 遇到挂起轮（等审批）⇒ 拒绝取代，不碰审批轮', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 4,
        inboxId: 'inbox-auto',
      }),
    ];
    const { appended, ports } = createHarness(initial);

    const result = await closeSupersededTurnsBeforeNewTurn({
      ...ports,
      source: 'auto_takeover',
    });

    expect(result.failedTurns).toEqual([4]);
    expect(result.closedTurns).toEqual([]);
    expect(appended).toHaveLength(0);
  });

  it('beginTurn(auto_takeover)：先按 stop 收口父轮，再分配 next turn', async () => {
    const { events, appended } = createHarness([
      ev(1, 'turn/start', { turn: 3 }),
    ]);
    let maxTurn = 3;
    const host = {
      appendStreamEvent: async (_sid: string, event: LiriEvent) => {
        const nextSeq =
          events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0) + 1;
        const stored = { ...event, seq: nextSeq } as LiriEvent;
        events.push(stored);
        appended.push(stored);
        if (event.type === 'turn/start') {
          maxTurn = Math.max(maxTurn, (event.data as { turn: number }).turn);
        }
        return { ok: true, tailSeq: nextSeq };
      },
      getStreamMaxTurn: async () => maxTurn,
      readSessionEvents: async (_sid: string, query: EventLogQuery) => {
        const from = query.fromSeq ?? 1;
        const types = query.types ? new Set(query.types) : null;
        return events.filter(
          (e) => (e.seq ?? 0) >= from && (!types || types.has(e.type))
        );
      },
    };

    const handle = await beginTurn(host, SESSION_ID, 'auto_takeover');

    expect(handle).toEqual({ turn: 4, started: true });
    const turnEnd = appended.find((e) => e.type === 'turn/end');
    expect(turnEnd?.data).toMatchObject({
      turn: 3,
      finishReason: 'stop',
      terminationReason: TURN_SUPERSEDED_BY_AUTO_TAKEOVER_REASON,
    });
    const turnStart = appended.find((e) => e.type === 'turn/start');
    expect(turnStart?.data).toMatchObject({ turn: 4 });
  });
});
