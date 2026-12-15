// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-4 / B16 审批—回合—调用绑定解析回归：
 * - 按 (turn, toolCallId, inboxId) 命中唯一未闭合挂起轮；
 * - 多候选/无候选/字段冲突 ⇒ conflict（调用方 fail-fast）；
 * - 无绑定字段 ⇒ unbound（调用方走 findSuspendedTurn 兼容）；
 * - 旧挂起事件缺绑定字段时，可经 assistant/tool_call + 占位 inboxId 反查。
 */
import { describe, expect, it } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import {
  resolveSuspendedTurnForApproval,
  resolveToolCallTurn,
} from '../../src/chat/manager/approvalBinding';
import { buildToolApprovalCard } from '@openliri/infra/permission';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    seq,
    time: 1_000 + seq,
    sessionId: 'sess-binding',
    data,
  } as unknown as LiriEvent;
}

function placeholder(
  seq: number,
  toolCallId: string,
  inboxId: string
): LiriEvent {
  return ev(seq, 'tool/result', {
    callSeq: seq - 1,
    toolCallId,
    result: JSON.stringify({
      status: 'awaiting_approval',
      pendingApproval: true,
      inboxId,
    }),
    isError: false,
  });
}

function twoSuspendedTurns(): LiriEvent[] {
  return [
    ev(1, 'turn/start', { turn: 12 }),
    ev(2, 'assistant/tool_call', {
      toolCallId: 'tc-12',
      name: 'powershell',
      args: {},
    }),
    placeholder(3, 'tc-12', 'inbox-12'),
    ev(4, 'session/suspension', {
      phase: 'suspended',
      turn: 12,
      suspendedAtCallSeq: 2,
      toolCallId: 'tc-12',
      inboxId: 'inbox-12',
    }),
    ev(5, 'turn/start', { turn: 13 }),
    ev(6, 'assistant/tool_call', {
      toolCallId: 'tc-13',
      name: 'powershell',
      args: {},
    }),
    placeholder(7, 'tc-13', 'inbox-13'),
    ev(8, 'session/suspension', {
      phase: 'suspended',
      turn: 13,
      suspendedAtCallSeq: 6,
      toolCallId: 'tc-13',
      inboxId: 'inbox-13',
    }),
  ];
}

describe('P0-4 审批绑定解析：resolveSuspendedTurnForApproval', () => {
  it('按完整三元组命中对应挂起轮（turn 12/13 并存不串线）', () => {
    const events = twoSuspendedTurns();
    expect(
      resolveSuspendedTurnForApproval(events, {
        turn: 12,
        toolCallId: 'tc-12',
        inboxId: 'inbox-12',
      })
    ).toEqual({ kind: 'bound', turn: 12 });
    expect(
      resolveSuspendedTurnForApproval(events, {
        turn: 13,
        toolCallId: 'tc-13',
        inboxId: 'inbox-13',
      })
    ).toEqual({ kind: 'bound', turn: 13 });
  });

  it('仅 toolCallId / 仅 turn 也可唯一定位', () => {
    const events = twoSuspendedTurns();
    expect(
      resolveSuspendedTurnForApproval(events, { toolCallId: 'tc-13' })
    ).toEqual({ kind: 'bound', turn: 13 });
    expect(resolveSuspendedTurnForApproval(events, { turn: 12 })).toEqual({
      kind: 'bound',
      turn: 12,
    });
  });

  it('字段组合指向不同回合 / 回合不存在 ⇒ conflict（禁止接管别的回合）', () => {
    const events = twoSuspendedTurns();
    const cross = resolveSuspendedTurnForApproval(events, {
      turn: 13,
      inboxId: 'inbox-12',
      toolCallId: 'tc-12',
    });
    expect(cross.kind).toBe('conflict');
    if (cross.kind === 'conflict') expect(cross.candidates).toEqual([]);

    const missing = resolveSuspendedTurnForApproval(events, { turn: 99 });
    expect(missing.kind).toBe('conflict');
  });

  it('无绑定字段 ⇒ unbound（由调用方走 findSuspendedTurn 兼容）', () => {
    expect(
      resolveSuspendedTurnForApproval(twoSuspendedTurns(), undefined)
    ).toEqual({ kind: 'unbound' });
    expect(resolveSuspendedTurnForApproval(twoSuspendedTurns(), {})).toEqual({
      kind: 'unbound',
    });
  });

  it('旧挂起事件无绑定字段 ⇒ 经工具调用/占位 inboxId 仍可反查回合', () => {
    const legacy = [
      ev(1, 'turn/start', { turn: 4 }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-491',
        name: 'file_convert',
        args: {},
      }),
      placeholder(3, 'tc-491', 'inbox-a'),
      ev(4, 'session/suspension', {
        phase: 'suspended',
        turn: 4,
        suspendedAtCallSeq: 2,
      }),
    ];
    expect(
      resolveSuspendedTurnForApproval(legacy, {
        toolCallId: 'tc-491',
        inboxId: 'inbox-a',
      })
    ).toEqual({ kind: 'bound', turn: 4 });
    expect(resolveToolCallTurn(legacy, 'tc-491')).toBe(4);
    expect(resolveToolCallTurn(legacy, 'tc-unknown')).toBeNull();
  });
});

describe('P0-4 审批卡 metadata.turn（buildToolApprovalCard）', () => {
  it('传入 turn ⇒ 写入 metadata.turn；缺省 ⇒ 不写该字段', () => {
    const withTurn = buildToolApprovalCard({
      toolOrName: 'powershell',
      input: { command: 'echo ok' },
      sessionId: 's1',
      toolCallId: 'tc-1',
      turn: 7,
    });
    expect(withTurn.metadata.turn).toBe(7);

    const withoutTurn = buildToolApprovalCard({
      toolOrName: 'powershell',
      input: { command: 'echo ok' },
      sessionId: 's1',
      toolCallId: 'tc-1',
    });
    expect(withoutTurn.metadata.turn).toBeUndefined();
  });
});
