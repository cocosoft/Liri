// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 审批过期收口（P0-6 / B13）回归：
 * - 为仍只有 awaiting_approval 占位的调用补最终 tool/result（permission_denied）；
 * - 写 session/suspension{expired} + 非合成 turn/end{terminationReason:'approval_expired'}；
 * - 幂等：已闭合 / 已有最终结果 / 无挂起轮时不重复写。
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery } from '@modules/session';
import {
  APPROVAL_EXPIRED_REASON,
  closeOutApprovalExpiredTurn,
  wireApprovalExpiryCloseout,
  type ApprovalExpiryCloseoutPorts,
} from '../../src/chat/manager/approvalExpiryCloseout';
import { classifyTurnTail } from '@modules/session';
import {
  __resetTurnEndRegistry,
  hasTurnSuspended,
  markTurnSuspended,
  tryReserveTurnEnd,
} from '../../src/chat/turnEndRegistry';

const SESSION_ID = 'sess-expiry-closeout';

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

function awaitingResult(seq: number, callSeq: number, toolCallId: string) {
  return ev(seq, 'tool/result', {
    callSeq,
    toolCallId,
    result: JSON.stringify({
      status: 'awaiting_approval',
      message: '等待审批',
      pendingApproval: true,
    }),
    isError: false,
  });
}

function createHarness(
  initialEvents: LiriEvent[],
  opts: {
    fallbackSuspendedTurn?: number | null;
    emulateTurnEndReservation?: boolean;
  } = {}
) {
  const events = [...initialEvents];
  const appended: LiriEvent[] = [];
  const ports: ApprovalExpiryCloseoutPorts = {
    sessionId: SESSION_ID,
    toolCallId: 'tc-1',
    inboxId: 'inbox-1',
    tailSeq: events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0),
    fallbackSuspendedTurn: opts.fallbackSuspendedTurn ?? null,
    now: () => 50_000,
    readEvents: async (query: EventLogQuery) => {
      const from = query.fromSeq ?? 1;
      const types = query.types ? new Set(query.types) : null;
      return events.filter(
        (e) => (e.seq ?? 0) >= from && (!types || types.has(e.type))
      );
    },
    appendEvent: async (event: LiriEvent, appendOptions) => {
      if (opts.emulateTurnEndReservation && event.type === 'turn/end') {
        const turn = Number(
          (event.data as { turn?: number } | undefined)?.turn ?? 0
        );
        const held = appendOptions?.turnEndReservationHeld === true;
        if (turn > 0 && !held && !tryReserveTurnEnd(SESSION_ID, turn)) {
          return { ok: false, reason: 'duplicate-turn-end', tailSeq: 0 };
        }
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

function suspendedTurnEvents(): LiriEvent[] {
  return [
    ev(1, 'turn/start', { turn: 5 }),
    ev(2, 'session/suspension', {
      phase: 'suspended',
      turn: 5,
      terminationReason: 'awaiting_approval',
      suspendedAtCallSeq: 4,
    }),
    ev(4, 'assistant/tool_call', {
      toolCallId: 'tc-1',
      name: 'powershell',
      args: {},
      messageId: 'msg-1',
    }),
    awaitingResult(5, 4, 'tc-1'),
  ];
}

describe('closeOutApprovalExpiredTurn：审批过期 ⇒ 挂起轮/调用事件收口', () => {
  it('补最终 tool/result + suspension expired + turn/end，轮次闭合', async () => {
    markTurnSuspended(SESSION_ID, 5);
    const { events, appended, ports } = createHarness(suspendedTurnEvents());

    const result = await closeOutApprovalExpiredTurn(ports);

    expect(result).toEqual({ closedTurn: 5, finalizedCalls: 1 });
    expect(appended.map((e) => e.type)).toEqual([
      'tool/result',
      'session/suspension',
      'turn/end',
    ]);

    const toolResult = appended[0].data as Record<string, unknown>;
    expect(toolResult).toMatchObject({
      callSeq: 4,
      toolCallId: 'tc-1',
      toolName: 'powershell',
      isError: true,
      failureKind: 'permission_denied',
      messageId: 'msg-1',
    });
    expect(String(toolResult.result)).toContain('审批已过期（未执行）');

    const suspension = appended[1].data as Record<string, unknown>;
    expect(suspension).toMatchObject({
      phase: 'expired',
      turn: 5,
      reason: APPROVAL_EXPIRED_REASON,
      inboxId: 'inbox-1',
      terminationReason: APPROVAL_EXPIRED_REASON,
      suspendedAtCallSeq: 4,
    });

    const turnEnd = appended[2].data as Record<string, unknown>;
    expect(turnEnd).toEqual({
      turn: 5,
      finishReason: 'canceled',
      terminationReason: APPROVAL_EXPIRED_REASON,
    });

    expect(classifyTurnTail(events).open).toBe(false);
    expect(hasTurnSuspended(SESSION_ID, 5)).toBe(false);
  });

  it('真实 turn/end 占位：调用方已预占时透传 turnEndReservationHeld，不被二次占位拒绝', async () => {
    markTurnSuspended(SESSION_ID, 5);
    const { appended, ports } = createHarness(suspendedTurnEvents(), {
      emulateTurnEndReservation: true,
    });

    const result = await closeOutApprovalExpiredTurn(ports);

    expect(result).toEqual({ closedTurn: 5, finalizedCalls: 1 });
    expect(appended.map((e) => e.type)).toEqual([
      'tool/result',
      'session/suspension',
      'turn/end',
    ]);
  });

  it('幂等：再次调用（轮次已闭合）不再追加任何事件', async () => {
    const { events, appended, ports } = createHarness(suspendedTurnEvents());

    await closeOutApprovalExpiredTurn(ports);
    expect(appended).toHaveLength(3);

    const again = await closeOutApprovalExpiredTurn({
      ...ports,
      tailSeq: events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0),
    });
    expect(again).toEqual({ finalizedCalls: 0 });
    expect(appended).toHaveLength(3);
  });

  it('已有最终 tool/result ⇒ 不重复补结果，但仍结案挂起轮', async () => {
    const initial = suspendedTurnEvents();
    initial.push(
      ev(6, 'tool/result', {
        callSeq: 4,
        toolCallId: 'tc-1',
        result: '真实结果',
        isError: false,
      })
    );
    const { appended, ports } = createHarness(initial);

    const result = await closeOutApprovalExpiredTurn(ports);

    expect(result).toEqual({ closedTurn: 5, finalizedCalls: 0 });
    expect(appended.map((e) => e.type)).toEqual([
      'session/suspension',
      'turn/end',
    ]);
  });

  it('同轮多个未决调用 ⇒ 逐条补最终结果', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 5 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 5,
        terminationReason: 'awaiting_approval',
      }),
      ev(3, 'assistant/tool_call', {
        toolCallId: 'tc-1',
        name: 'powershell',
        args: {},
      }),
      ev(4, 'assistant/tool_call', {
        toolCallId: 'tc-2',
        name: 'bash',
        args: {},
      }),
      awaitingResult(5, 3, 'tc-1'),
      awaitingResult(6, 4, 'tc-2'),
    ];
    const { appended, ports } = createHarness(initial);

    const result = await closeOutApprovalExpiredTurn(ports);

    expect(result).toEqual({ closedTurn: 5, finalizedCalls: 2 });
    const results = appended.filter((e) => e.type === 'tool/result');
    expect(results).toHaveLength(2);
    expect(results.map((e) => (e.data as { callSeq: number }).callSeq)).toEqual(
      [3, 4]
    );
  });

  it('轮次未挂起 ⇒ 安静 no-op（不误收口正常对话轮）', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 5 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-1',
        name: 'powershell',
        args: {},
      }),
    ];
    const { appended, ports } = createHarness(initial);

    const result = await closeOutApprovalExpiredTurn(ports);

    expect(result).toEqual({ finalizedCalls: 0 });
    expect(appended).toHaveLength(0);
  });

  it('wireApprovalExpiryCloseout：挂载到宿主并驱动 sessionState requires_action→idle', async () => {
    const initial = suspendedTurnEvents();
    const events = [...initial];
    const appended: LiriEvent[] = [];
    let machineReason: string | undefined;
    const host = {
      getStreamTailSeq: async () =>
        events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0),
      readSessionEvents: async (_sessionId: string, query: EventLogQuery) => {
        const from = query.fromSeq ?? 1;
        const types = query.types ? new Set(query.types) : null;
        return events.filter(
          (e) => (e.seq ?? 0) >= from && (!types || types.has(e.type))
        );
      },
      appendStreamEvent: async (_sessionId: string, event: LiriEvent) => {
        const nextSeq =
          events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0) + 1;
        const stored = { ...event, seq: nextSeq } as LiriEvent;
        events.push(stored);
        appended.push(stored);
        return { ok: true, tailSeq: nextSeq };
      },
      getSessionMachine: () => ({
        hasPendingAction: () => true,
        complete: (reason?: string) => {
          machineReason = reason;
          return true;
        },
      }),
    };
    wireApprovalExpiryCloseout(host);

    const wired = host as unknown as {
      closeOutApprovalExpiredTurn: (
        sessionId: string,
        opts: { toolCallId?: string; inboxId: string }
      ) => Promise<{
        closedTurn?: number;
        finalizedCalls: number;
        sessionStateTransitioned?: boolean;
      }>;
    };
    const result = await wired.closeOutApprovalExpiredTurn(SESSION_ID, {
      toolCallId: 'tc-1',
      inboxId: 'inbox-1',
    });

    expect(result).toEqual({
      closedTurn: 5,
      finalizedCalls: 1,
      sessionStateTransitioned: true,
    });
    expect(machineReason).toBe(APPROVAL_EXPIRED_REASON);
    expect(appended.map((e) => e.type)).toEqual([
      'tool/result',
      'session/suspension',
      'turn/end',
    ]);
  });

  it('尾部窗口无 suspend 标记但进程内登记存在 ⇒ 兜底按登记 turn 收口', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 5 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-1',
        name: 'bash',
        args: {},
      }),
      awaitingResult(3, 2, 'tc-1'),
    ];
    const { appended, ports } = createHarness(initial, {
      fallbackSuspendedTurn: 5,
    });

    const result = await closeOutApprovalExpiredTurn(ports);

    expect(result).toEqual({ closedTurn: 5, finalizedCalls: 1 });
    expect(appended.map((e) => e.type)).toEqual([
      'tool/result',
      'session/suspension',
      'turn/end',
    ]);
  });
});
