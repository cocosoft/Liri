// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 历史孤儿审批调用收割（P0-4 / B14）回归：
 * - 回放本会话 4 条仅剩 awaiting_approval 占位的调用（3 replied + 1 expired）；
 * - 为每条调用补唯一最终 tool/result，按 turn 升序收口未闭合 turn 4/16；
 * - 幂等（二次运行零新增）、pending 卡保留不误收、已有最终结果不重复写。
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery } from '@modules/session';
import { classifyTurnTail } from '@modules/session';
import type { InboxItemStatus } from '@openliri/service/runtime/InboxManager';
import {
  APPROVAL_NOT_RESUMED_REASON,
  reapOrphanApprovalCalls,
  type ApprovalOrphanReaperPorts,
  type OrphanInboxSnapshot,
} from '../../src/chat/manager/approvalOrphanReaper';
import {
  APPROVAL_EXPIRED_REASON,
  SUSPENSION_PHASE_EXPIRED,
} from '../../src/chat/manager/approvalExpiryCloseout';
import {
  __resetTurnEndRegistry,
  hasTurnSuspended,
  markTurnSuspended,
  markSessionResuming,
  clearSessionResuming,
} from '../../src/chat/turnEndRegistry';
import {
  clearApprovalResumePending,
  markApprovalResumePending,
} from '@openliri/service/runtime/approvalResumeGate';

const SESSION_ID = 'sess-orphan-reaper';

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

function placeholderResult(
  seq: number,
  callSeq: number,
  toolCallId: string,
  inboxId: string,
  opts: { prefix?: string; toolName?: string; messageId?: string } = {}
) {
  const payload = JSON.stringify({
    status: 'awaiting_approval',
    message: '等待审批',
    pendingApproval: true,
    inboxId,
  });
  return ev(seq, 'tool/result', {
    callSeq,
    toolCallId,
    ...(opts.toolName ? { toolName: opts.toolName } : {}),
    result: `${opts.prefix ?? ''}${payload}`,
    isError: false,
    ...(opts.messageId ? { messageId: opts.messageId } : {}),
  });
}

function createHarness(
  initialEvents: LiriEvent[],
  inbox: Record<string, InboxItemStatus>
) {
  const events = [...initialEvents];
  const appended: LiriEvent[] = [];
  const ports: ApprovalOrphanReaperPorts = {
    sessionId: SESSION_ID,
    now: () => 90_000,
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
    lookupInbox: async (
      inboxId: string
    ): Promise<OrphanInboxSnapshot | null> => {
      const status = inbox[inboxId];
      if (!status) return null;
      return { status, sessionId: SESSION_ID };
    },
  };
  return { events, appended, ports };
}

/** 本会话 4 条孤儿占位 fixture（turn 4 / 6 / 13 / 16） */
function sessionFixture(): LiriEvent[] {
  return [
    ev(1, 'turn/start', { turn: 4 }),
    ev(2, 'assistant/tool_call', {
      toolCallId: 'tc-491',
      name: 'file_convert',
      args: {},
      messageId: 'msg-1',
    }),
    placeholderResult(3, 2, 'tc-491', 'inbox-a', {
      toolName: 'file_convert',
      messageId: 'msg-1',
    }),
    ev(4, 'session/suspension', {
      phase: 'suspended',
      turn: 4,
      terminationReason: 'awaiting_approval',
      suspendedAtCallSeq: 2,
    }),
    ev(5, 'turn/start', { turn: 6 }),
    ev(6, 'assistant/tool_call', {
      toolCallId: 'tc-1386',
      name: 'powershell',
      args: {},
    }),
    placeholderResult(7, 6, 'tc-1386', 'inbox-b', { toolName: 'powershell' }),
    ev(8, 'turn/end', {
      turn: 6,
      finishReason: 'error',
      terminationReason: 'circuit_breaker',
    }),
    ev(9, 'turn/start', { turn: 13 }),
    ev(10, 'assistant/tool_call', {
      toolCallId: 'tc-3452',
      name: 'powershell',
      args: {},
    }),
    // 历史写法：占位结果被工具输出格式化包了 `[OK]` 前缀
    placeholderResult(11, 10, 'tc-3452', 'inbox-c', {
      prefix: '[OK]\n',
      toolName: 'powershell',
    }),
    ev(12, 'turn/end', {
      turn: 13,
      finishReason: 'stop',
      terminationReason: 'completed',
    }),
    ev(13, 'turn/start', { turn: 16 }),
    ev(14, 'assistant/tool_call', {
      toolCallId: 'tc-4326',
      name: 'powershell',
      args: {},
    }),
    placeholderResult(15, 14, 'tc-4326', 'inbox-d', {
      toolName: 'powershell',
    }),
    ev(16, 'session/suspension', {
      phase: 'suspended',
      turn: 16,
      terminationReason: 'awaiting_approval',
      suspendedAtCallSeq: 14,
    }),
  ];
}

describe('reapOrphanApprovalCalls：P0-4 历史孤儿收割', () => {
  it('回放 4 条占位：3 replied → 未执行归因，1 expired → 过期归因，收口 turn 4/16', async () => {
    markTurnSuspended(SESSION_ID, 4);
    markTurnSuspended(SESSION_ID, 16);
    const { events, appended, ports } = createHarness(sessionFixture(), {
      'inbox-a': 'replied',
      'inbox-b': 'replied',
      'inbox-c': 'replied',
      'inbox-d': 'expired',
    });

    const summary = await reapOrphanApprovalCalls(ports);

    expect(summary).toEqual({
      finalizedCalls: 4,
      expiredCalls: 1,
      notResumedCalls: 3,
      skippedPending: 0,
      closedTurns: [4, 16],
      stateTransitionReason: APPROVAL_EXPIRED_REASON,
    });
    expect(appended.map((e) => e.type)).toEqual([
      'tool/result',
      'session/suspension',
      'turn/end',
      'tool/result',
      'tool/result',
      'tool/result',
      'session/suspension',
      'turn/end',
    ]);

    const results = appended.filter((e) => e.type === 'tool/result');
    expect(results).toHaveLength(4);
    const byCall = new Map(
      results.map((e) => {
        const d = e.data as Record<string, unknown>;
        return [String(d.toolCallId), d];
      })
    );
    for (const id of ['tc-491', 'tc-1386', 'tc-3452', 'tc-4326']) {
      expect(byCall.get(id)).toMatchObject({
        isError: true,
        failureKind: 'permission_denied',
      });
    }
    expect(String(byCall.get('tc-491')?.result)).toContain(
      '审批已通过，但续跑未发生（未执行）'
    );
    expect(String(byCall.get('tc-1386')?.result)).toContain(
      '审批已通过，但续跑未发生（未执行）'
    );
    expect(String(byCall.get('tc-3452')?.result)).toContain(
      '审批已通过，但续跑未发生（未执行）'
    );
    expect(String(byCall.get('tc-4326')?.result)).toContain(
      '审批已过期（未执行）'
    );

    const suspensions = appended.filter((e) => e.type === 'session/suspension');
    expect(suspensions).toHaveLength(2);
    expect(suspensions[0].data).toMatchObject({
      phase: 'abandoned',
      turn: 4,
      reason: APPROVAL_NOT_RESUMED_REASON,
      inboxId: 'inbox-a',
      terminationReason: APPROVAL_NOT_RESUMED_REASON,
    });
    expect(suspensions[1].data).toMatchObject({
      phase: SUSPENSION_PHASE_EXPIRED,
      turn: 16,
      reason: APPROVAL_EXPIRED_REASON,
      inboxId: 'inbox-d',
      terminationReason: APPROVAL_EXPIRED_REASON,
    });

    const ends = appended.filter((e) => e.type === 'turn/end');
    expect(ends.map((e) => e.data)).toEqual([
      {
        turn: 4,
        finishReason: 'canceled',
        terminationReason: APPROVAL_NOT_RESUMED_REASON,
      },
      {
        turn: 16,
        finishReason: 'canceled',
        terminationReason: APPROVAL_EXPIRED_REASON,
      },
    ]);
    expect(classifyTurnTail(events).open).toBe(false);
    expect(hasTurnSuspended(SESSION_ID, 4)).toBe(false);
    expect(hasTurnSuspended(SESSION_ID, 16)).toBe(false);
  });

  it('幂等：二次运行不再追加任何事件', async () => {
    const { appended, ports } = createHarness(sessionFixture(), {
      'inbox-a': 'replied',
      'inbox-b': 'replied',
      'inbox-c': 'replied',
      'inbox-d': 'expired',
    });

    await reapOrphanApprovalCalls(ports);
    expect(appended).toHaveLength(8);

    const again = await reapOrphanApprovalCalls(ports);
    expect(again).toEqual({
      finalizedCalls: 0,
      expiredCalls: 0,
      notResumedCalls: 0,
      skippedPending: 0,
      closedTurns: [],
    });
    expect(appended).toHaveLength(8);
  });

  it('pending 审批不误收：占位保留、挂起轮不结案', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 7 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-pending',
        name: 'powershell',
        args: {},
      }),
      placeholderResult(3, 2, 'tc-pending', 'inbox-pending', {
        toolName: 'powershell',
      }),
      ev(4, 'session/suspension', {
        phase: 'suspended',
        turn: 7,
        terminationReason: 'awaiting_approval',
      }),
    ];
    const { events, appended, ports } = createHarness(initial, {
      'inbox-pending': 'pending',
    });

    const summary = await reapOrphanApprovalCalls(ports);

    expect(summary).toEqual({
      finalizedCalls: 0,
      expiredCalls: 0,
      notResumedCalls: 0,
      skippedPending: 1,
      closedTurns: [],
    });
    expect(appended).toHaveLength(0);
    expect(classifyTurnTail(events)).toMatchObject({
      open: true,
      suspended: true,
      turn: 7,
    });
  });

  it('P0-1：续跑在飞（replied 且正在续跑）⇒ 不误判孤儿、不写假终态/不关轮', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-inflight',
        name: 'powershell',
        args: {},
      }),
      placeholderResult(3, 2, 'tc-inflight', 'inbox-inflight'),
      ev(4, 'session/suspension', {
        phase: 'suspended',
        turn: 4,
        terminationReason: 'awaiting_approval',
      }),
    ];
    const { events, appended, ports } = createHarness(initial, {
      'inbox-inflight': 'replied',
    });

    markSessionResuming(SESSION_ID);
    try {
      const duringResume = await reapOrphanApprovalCalls(ports);
      expect(duringResume).toEqual({
        finalizedCalls: 0,
        expiredCalls: 0,
        notResumedCalls: 0,
        skippedPending: 0,
        closedTurns: [],
      });
      expect(appended).toHaveLength(0);
      expect(classifyTurnTail(events)).toMatchObject({
        open: true,
        suspended: true,
        turn: 4,
      });
    } finally {
      clearSessionResuming(SESSION_ID);
    }

    // 续跑结束标记摘除后，真正的历史孤儿（未续跑）仍应被收割
    const afterResume = await reapOrphanApprovalCalls(ports);
    expect(afterResume.notResumedCalls).toBe(1);
    expect(afterResume.closedTurns).toEqual([4]);
  });

  it('审批已回复但续跑尚未进入 resumeStream（pending 窗口）⇒ 不误判孤儿', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-pending-resume',
        name: 'file_write',
        args: {},
      }),
      placeholderResult(3, 2, 'tc-pending-resume', 'inbox-pending-resume'),
      ev(4, 'session/suspension', {
        phase: 'suspended',
        turn: 4,
        terminationReason: 'awaiting_approval',
      }),
    ];
    const { appended, ports } = createHarness(initial, {
      'inbox-pending-resume': 'replied',
    });

    markApprovalResumePending(SESSION_ID);
    try {
      const duringWindow = await reapOrphanApprovalCalls(ports);
      expect(duringWindow.finalizedCalls).toBe(0);
      expect(duringWindow.closedTurns).toEqual([]);
      expect(appended).toHaveLength(0);
    } finally {
      clearApprovalResumePending(SESSION_ID);
    }

    const afterWindow = await reapOrphanApprovalCalls(ports);
    expect(afterWindow.notResumedCalls).toBe(1);
    expect(afterWindow.closedTurns).toEqual([4]);
  });

  it('同会话并存 pending 与 replied：只结案 replied 所在轮，pending 轮保持挂起', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-done',
        name: 'file_convert',
        args: {},
      }),
      placeholderResult(3, 2, 'tc-done', 'inbox-done'),
      ev(4, 'turn/start', { turn: 8 }),
      ev(5, 'assistant/tool_call', {
        toolCallId: 'tc-wait',
        name: 'powershell',
        args: {},
      }),
      placeholderResult(6, 5, 'tc-wait', 'inbox-wait'),
      ev(7, 'session/suspension', {
        phase: 'suspended',
        turn: 8,
        terminationReason: 'awaiting_approval',
      }),
    ];
    const { appended, ports } = createHarness(initial, {
      'inbox-done': 'replied',
      'inbox-wait': 'pending',
    });

    const summary = await reapOrphanApprovalCalls(ports);

    expect(summary.finalizedCalls).toBe(1);
    expect(summary.notResumedCalls).toBe(1);
    expect(summary.skippedPending).toBe(1);
    expect(summary.closedTurns).toEqual([4]);
    expect(appended.map((e) => e.type)).toEqual([
      'tool/result',
      'session/suspension',
      'turn/end',
    ]);
  });

  it('已有最终 tool/result 的调用不重复补写', async () => {
    const initial = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-1',
        name: 'powershell',
        args: {},
      }),
      placeholderResult(3, 2, 'tc-1', 'inbox-1'),
      ev(4, 'tool/result', {
        callSeq: 2,
        toolCallId: 'tc-1',
        result: '真实结果',
        isError: false,
      }),
      ev(5, 'turn/end', {
        turn: 4,
        finishReason: 'stop',
        terminationReason: 'completed',
      }),
    ];
    const { appended, ports } = createHarness(initial, {
      'inbox-1': 'expired',
    });

    const summary = await reapOrphanApprovalCalls(ports);

    expect(summary.finalizedCalls).toBe(0);
    expect(appended).toHaveLength(0);
  });
});
